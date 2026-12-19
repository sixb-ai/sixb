import { setTimeout as delay } from "node:timers/promises"
import { SandboxError, SandboxNotRunningError } from "@sixb/core/sandboxes"
import {
  type AzureGuestClient,
  type AzureSandboxClient,
  AzureSandboxRequestError,
  type AzureSandboxResource,
} from "./azure-client"

export interface AzureLifecycleOptions {
  readonly teardownTimeoutMs: number
  /** Deadline for bringing back a sandbox Azure stopped, including confirmation. */
  readonly resumeTimeoutMs: number
  readonly pollIntervalMs: number
}

export function positiveMilliseconds(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new SandboxError(`[Sandbox] Azure ${name} must be a positive 32-bit integer.`)
  }
  return value
}

/** Bound the whole lifecycle, not just its individual HTTP requests. */
export async function withLifecycleDeadline<T>(
  operation: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
  /** What the work last saw from Azure, for the timeout's message. */
  lastSeen?: () => string | undefined
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const seen = lastSeen?.()
      const detail = seen ? ` (last ${seen})` : ""
      const error = new SandboxError(
        `[Sandbox] Azure ${operation} timed out after ${timeoutMs}ms${detail}.`
      )
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([work(controller.signal), expired])
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    if (error instanceof SandboxError) throw error
    throw new SandboxError(`[Sandbox] Azure ${operation} failed.`)
  } finally {
    clearTimeout(timer)
  }
}

export function hasHttpStatus(error: unknown, status: number): boolean {
  return error instanceof AzureSandboxRequestError && error.statusCode === status
}

/** Azure's answers to a guest request while the sandbox is stopped (409) or deleted (404). */
const NOT_RUNNING = new Set(["GlobalSandboxNotRunning", "GlobalSandboxNotFound"])

/**
 * Azure refused a guest request because the sandbox is not running: its gateway answered, and
 * nothing reached the guest. Only these titles: any other refusal stays uncertain.
 */
export function isNotRunning(error: unknown): boolean {
  return (
    error instanceof AzureSandboxRequestError &&
    error.code !== undefined &&
    NOT_RUNNING.has(error.code)
  )
}

/** Azure deleted the sandbox, as it does one stopped too long: the session is gone, not unsure. */
export class AzureSandboxGoneError extends SandboxNotRunningError {
  constructor(id: string) {
    super(`[Sandbox] Azure deleted sandbox ${id}; its commands and files are gone.`)
  }
}

/** Resend a guest request through `send`. */
type GuestSend = <T>(request: () => Promise<T>) => Promise<T>

/** `client`'s guest requests, each sent through `send`. */
export function guestClient(client: AzureGuestClient, send: GuestSend): AzureGuestClient {
  return {
    execute: (...args) => send(() => client.execute(...args)),
    writeFile: (...args) => send(() => client.writeFile(...args)),
    readFile: (...args) => send(() => client.readFile(...args)),
  }
}

/**
 * Send a guest request; while Azure refuses it as not running, `resume` the sandbox and send it
 * again. A refusal did nothing, so the request still runs once. Azure's gateway can refuse for a
 * while after the sandbox reads Running again, so each resend waits a poll first. It gives up
 * `timeoutMs` after the first refusal, and never resends once `signal` aborts.
 */
export async function sendWhenRunning<T>(
  request: () => Promise<T>,
  options: {
    readonly resume?: () => Promise<void>
    readonly timeoutMs: number
    readonly pollIntervalMs: number
    readonly signal: AbortSignal
  }
): Promise<T> {
  const { signal } = options
  let giveUpAt: number | undefined
  for (;;) {
    try {
      return await request()
    } catch (error) {
      if (!isNotRunning(error) || signal.aborted) throw error
      giveUpAt ??= performance.now() + options.timeoutMs
      if (performance.now() >= giveUpAt) throw error
      await options.resume?.()
      await delay(options.pollIntervalMs, undefined, { signal }).catch(() => {})
      if (signal.aborted) throw error
    }
  }
}

async function readState(
  client: AzureSandboxClient,
  id: string,
  signal: AbortSignal
): Promise<AzureSandboxResource> {
  signal.throwIfAborted()
  const resource = await client.get(id, { signal })
  signal.throwIfAborted()
  if (resource.id !== id) {
    throw new SandboxError("[Sandbox] Azure returned a different sandbox identity during polling.")
  }
  return resource
}

export async function waitForRunning(
  client: AzureSandboxClient,
  initial: AzureSandboxResource,
  pollIntervalMs: number,
  signal: AbortSignal
): Promise<void> {
  let resource = initial
  for (;;) {
    signal.throwIfAborted()
    if (resource.state === "Running") return
    if (resource.state !== "Creating") {
      throw new SandboxError("[Sandbox] Azure sandbox entered an unexpected state during creation.")
    }
    await delay(pollIntervalMs, undefined, { signal })
    try {
      resource = await readState(client, initial.id, signal)
    } catch (error) {
      // A just-created resource can be temporarily absent from the read endpoint.
      if (!hasHttpStatus(error, 404)) throw error
    }
  }
}

function isStopped(state: string): boolean {
  return state === "Stopped" || state === "Suspended" || state === "Idle"
}

/**
 * A resume Azure refused because the sandbox is no longer stopped (InvalidSandboxState) or another
 * resume holds it (ResourceLocked): read it again.
 */
const RESUME_CONFLICTS = new Set(["ResourceLocked", "InvalidSandboxState"])

/** A read or resume that may have failed on the way. Both are safe to send again. */
function isTransient(error: unknown): boolean {
  if (!(error instanceof AzureSandboxRequestError)) return false
  if (error.kind === "timeout" || error.kind === "transport") return true
  const status = error.statusCode ?? 0
  return error.kind === "http" && (status >= 500 || status === 429)
}

/**
 * Bring back a sandbox Azure stopped, from its memory snapshot: the same processes and files.
 * Resolves `true` once it resumed it, `false` when the sandbox was already running again. It reads
 * before it resumes, so concurrent callers and a resume already done cost one read. A resume Azure
 * refused as a conflict, a failure on the way and any state but Failed are read again a poll later,
 * so a resume Azure accepted but has not applied yet is not sent again at once.
 */
export function resumeAzureSandbox(
  client: AzureSandboxClient,
  id: string,
  options: AzureLifecycleOptions
): Promise<boolean> {
  let last: string | undefined
  return withLifecycleDeadline(
    "resume",
    options.resumeTimeoutMs,
    async (signal) => {
      let resumed = false
      for (;;) {
        try {
          const { state } = await readState(client, id, signal)
          if (state === "Running") return resumed
          last = /^[A-Za-z]{1,32}$/.test(state) ? state : "unknown state"
          if (state === "Failed") {
            throw new SandboxError("[Sandbox] Azure sandbox failed during resume.")
          }
          if (isStopped(state)) {
            await client.resume(id, { signal })
            resumed = true
          }
        } catch (error) {
          if (hasHttpStatus(error, 404)) throw new AzureSandboxGoneError(id)
          if (!(error instanceof AzureSandboxRequestError)) throw error
          const conflict = hasHttpStatus(error, 409) && RESUME_CONFLICTS.has(error.code ?? "")
          if (!conflict && !isTransient(error)) throw error
          last = [error.kind, error.statusCode, error.code].filter(Boolean).join(" ")
        }
        await delay(options.pollIntervalMs, undefined, { signal })
      }
    },
    () => last
  )
}

export function stopAzureSandbox(
  client: AzureSandboxClient,
  id: string,
  options: AzureLifecycleOptions
): Promise<void> {
  return withLifecycleDeadline("stop", options.teardownTimeoutMs, async (signal) => {
    let resource: AzureSandboxResource
    try {
      resource = await readState(client, id, signal)
    } catch (error) {
      if (hasHttpStatus(error, 404)) return
      throw error
    }
    if (isStopped(resource.state)) return
    if (resource.state === "Running") {
      try {
        await client.stop(id, { signal })
      } catch (error) {
        // Another actor may have stopped/deleted it. Confirm state; never replay stop.
        if (!hasHttpStatus(error, 409) && !hasHttpStatus(error, 404)) throw error
      }
    } else if (resource.state !== "Stopping") {
      throw new SandboxError(
        "[Sandbox] Azure cannot confirm stop from the sandbox's current state."
      )
    }
    for (;;) {
      try {
        resource = await readState(client, id, signal)
      } catch (error) {
        if (hasHttpStatus(error, 404)) return
        throw error
      }
      if (isStopped(resource.state)) return
      if (resource.state !== "Running" && resource.state !== "Stopping") {
        throw new SandboxError("[Sandbox] Azure sandbox entered an unexpected state during stop.")
      }
      await delay(options.pollIntervalMs, undefined, { signal })
    }
  })
}

export function deleteAzureSandbox(
  client: AzureSandboxClient,
  id: string,
  options: AzureLifecycleOptions
): Promise<void> {
  return withLifecycleDeadline("delete", options.teardownTimeoutMs, async (signal) => {
    await client.delete(id, { signal })
    for (;;) {
      try {
        await readState(client, id, signal)
      } catch (error) {
        if (hasHttpStatus(error, 404)) return
        throw error
      }
      await delay(options.pollIntervalMs, undefined, { signal })
    }
  })
}
