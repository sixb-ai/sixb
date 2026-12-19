import {
  type CommandResult,
  guestCredentialedUrl,
  MAX_TIMER_DELAY_MS,
  type RunCommandOptions,
  type Sandbox,
  SandboxError,
  type SandboxFileRecord,
  SandboxNotRunningError,
  type SandboxRequestCredential,
  type SandboxSessionOptions,
  type SandboxStatus,
} from "@sixb/core/sandboxes"
import type { AzureGuestClient, AzureSandboxClient } from "./azure-client"
import { AzureCommandExecution, resolveCommand } from "./command-execution"
import { AzureFilePolicyError, materializeFiles, prepareFiles } from "./file-materialization"
import { MAX_COMMAND_OUTPUT_BYTES } from "./guest/limits"
import {
  type AzureLifecycleOptions,
  AzureSandboxGoneError,
  deleteAzureSandbox,
  guestClient,
  isNotRunning,
  resumeAzureSandbox,
  sendWhenRunning,
  stopAzureSandbox,
} from "./lifecycle"
import { installAzureCredentials } from "./request-credentials"

/**
 * Internal session handle. A closed handle can never attach to a later session.
 *
 * Azure stops a sandbox nothing used for a while, such as during a long model call, keeping its
 * memory. The handle's next guest request is refused as not running, which proves it did nothing:
 * the handle resumes the sandbox, the same session with the same processes and files, and sends
 * the request again. It resumes only its own sandbox, only after such a refusal, and never once
 * stop() or destroy() has begun.
 */
export class AzureSandbox implements Sandbox {
  readonly provider = "azure"
  /** The guest supervisor takes a 32-bit timeout. */
  readonly maxCommandTimeout = MAX_TIMER_DELAY_MS
  readonly maxCommandOutput = MAX_COMMAND_OUTPUT_BYTES
  readonly workingDirectory: string
  private currentStatus: SandboxStatus = "running"
  private stopPromise: Promise<void> | undefined
  private readonly closing = new AbortController()
  private readonly inFlight = new Set<Promise<unknown>>()
  private filesTail: Promise<void> = Promise.resolve()
  private reclamationPromise: Promise<void> | undefined
  private destroyPromise: Promise<void> | undefined
  private resuming: Promise<void> | undefined
  /** The client for guest requests: each resumes a sandbox Azure stopped while it was idle. */
  private readonly guest: AzureGuestClient

  constructor(
    readonly id: string,
    private readonly client: AzureSandboxClient,
    /** Current execution defaults; never recovered from the guest or sent as VM environment. */
    readonly executionDefaults: SandboxSessionOptions & { readonly workingDirectory: string },
    private readonly lifecycle: AzureLifecycleOptions,
    private readonly supervisorRoot?: string
  ) {
    this.workingDirectory = executionDefaults.workingDirectory
    this.guest = guestClient(client, (request) => this.whenRunning(request))
  }

  /** Last confirmed/session-local status. Closing a handle rejects work immediately. */
  get status(): SandboxStatus {
    return this.currentStatus
  }

  /** Replace the credentials the guest's forwarder adds; see {@link credentialedUrl}. */
  readonly setRequestCredentials = async (
    credentials: readonly SandboxRequestCredential[]
  ): Promise<void> => {
    this.assertRunning("update request credentials")
    const pending = installAzureCredentials(
      this.guest,
      this.id,
      credentials,
      this.closing.signal
    ).catch((error: unknown) => {
      if (error instanceof AzureSandboxGoneError) return this.failAndReclaim("credentials", error)
      throw error
    })
    this.inFlight.add(pending)
    try {
      await pending
    } finally {
      this.inFlight.delete(pending)
    }
  }

  /**
   * A socket in the guest that forwards to `url` with the matching credential. A root forwarder
   * holds the credentials; the supervisor runs commands as uid 65534, which cannot read them.
   */
  readonly credentialedUrl = (url: string): string => guestCredentialedUrl(url)

  async runCommand(
    command: string,
    args: readonly string[] = [],
    options: RunCommandOptions = {}
  ): Promise<CommandResult> {
    this.assertRunning("run commands")
    const input = resolveCommand(this.executionDefaults, command, args, options)
    if (!this.supervisorRoot) throw new SandboxError("[Sandbox] Azure supervisor is not installed.")
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.closing.signal])
      : this.closing.signal
    const execution = new AzureCommandExecution(
      this.guest,
      this.id,
      this.supervisorRoot,
      this.lifecycle.teardownTimeoutMs
    )
    const pending = execution
      .run(input, signal)
      .catch((error: unknown) => this.failAndReclaim("command", error))
    this.inFlight.add(pending)
    try {
      return await pending
    } finally {
      this.inFlight.delete(pending)
    }
  }

  async writeFiles(files: readonly SandboxFileRecord[]): Promise<void> {
    this.assertRunning("write files")
    const prepared = prepareFiles(this.workingDirectory, files)
    if (prepared.length === 0) return
    const root = this.supervisorRoot
    if (!root) throw new SandboxError("[Sandbox] Azure supervisor is not installed.")
    const pending = this.filesTail.then(async () => {
      this.assertRunning("write files")
      try {
        await materializeFiles(this.guest, this.id, root, prepared, this.closing.signal)
      } catch (error) {
        if (error instanceof AzureFilePolicyError) throw error
        return this.failAndReclaim("file materialization", error)
      }
    })
    // Serialize publication across callers. A rejected path must not poison the queue.
    this.filesTail = pending.catch(() => {})
    this.inFlight.add(pending)
    try {
      await pending
    } finally {
      this.inFlight.delete(pending)
    }
  }

  /**
   * Send a guest request, resuming the sandbox while Azure refuses it as not running, for up to
   * resumeTimeoutMs. Once stop() or destroy() began, or another request found the sandbox gone,
   * a refusal ends the request as not running instead.
   */
  private async whenRunning<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await sendWhenRunning(request, {
        resume: () => this.resume(),
        timeoutMs: this.lifecycle.resumeTimeoutMs,
        pollIntervalMs: this.lifecycle.pollIntervalMs,
        signal: this.closing.signal,
      })
    } catch (error) {
      if (!isNotRunning(error) || !this.closing.signal.aborted) throw error
      throw new SandboxNotRunningError(
        `[Sandbox] Azure sandbox ${this.id} is ${this.currentStatus}; Azure refused its request.`
      )
    }
  }

  /** One resume at a time, shared by every request that met the stopped sandbox. */
  private resume(): Promise<void> {
    if (this.resuming) return this.resuming
    const started = performance.now()
    this.resuming = resumeAzureSandbox(this.client, this.id, this.lifecycle)
      .then((resumed) => {
        if (!resumed) return
        const ms = Math.round(performance.now() - started)
        console.warn(
          `[Sandbox] Azure stopped sandbox ${this.id} while it was idle; resumed it in ${ms} ms.`
        )
      })
      .finally(() => {
        this.resuming = undefined
      })
    return this.resuming
  }

  private async failAndReclaim(operation: string, error: unknown): Promise<never> {
    // The session ended: Azure deleted the sandbox, or stop(), destroy() or a reclaim owns its
    // teardown. Nothing about it is uncertain, and a failed session stays failed.
    const ended = error instanceof SandboxNotRunningError
    // An uncertain remote operation cannot leave a reusable session behind.
    if (!ended) this.currentStatus = "failed"
    else if (this.currentStatus === "running") this.currentStatus = "stopped"
    this.closing.abort()
    // Only a sandbox Azure answered as deleted is deleted again: a 404 that was not its last word
    // must not leave one running. Delete and its confirmation take a 404 as done.
    if (ended && !(error instanceof AzureSandboxGoneError)) throw error
    try {
      await this.reclaim()
    } catch {
      throw new SandboxError(
        `[Sandbox] Azure ${operation} failed and sandbox ${this.id} deletion could not be confirmed; inspect and reclaim it.`
      )
    }
    if (ended) throw error
    const detail =
      error instanceof SandboxError ? error.message : `[Sandbox] Azure ${operation} failed.`
    throw new SandboxError(`${detail} The sandbox was reclaimed.`)
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    if (this.destroyPromise) return this.destroyPromise
    this.currentStatus = "stopped"
    this.closing.abort()
    this.stopPromise = this.stopRemote().catch((error) => {
      this.currentStatus = "failed"
      throw error
    })
    return this.stopPromise
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise
    this.currentStatus = "stopped"
    this.closing.abort()
    this.destroyPromise = this.destroyRemote()
    return this.destroyPromise
  }

  private async stopRemote(): Promise<void> {
    await Promise.allSettled([...this.inFlight])
    if (this.reclamationPromise) await this.reclamationPromise
    else await stopAzureSandbox(this.client, this.id, this.lifecycle)
    this.currentStatus = "stopped"
  }

  private reclaim(): Promise<void> {
    // A delete during a resume finds the sandbox locked: let the resume settle first.
    this.reclamationPromise ??= Promise.resolve(this.resuming)
      .catch(() => {})
      .then(() => deleteAzureSandbox(this.client, this.id, this.lifecycle))
    return this.reclamationPromise
  }

  private async destroyRemote(): Promise<void> {
    if (this.stopPromise) {
      try {
        await this.stopPromise
      } catch {
        // Stop failure must not prevent reclamation. Delete has its own confirmation/deadline.
      }
    }
    try {
      await Promise.allSettled([...this.inFlight])
      await this.reclaim()
      this.currentStatus = "stopped"
    } catch (error) {
      this.currentStatus = "failed"
      throw error
    }
  }

  private assertRunning(action: string): void {
    if (this.currentStatus !== "running") {
      throw new SandboxNotRunningError(
        `[Sandbox] Azure sandbox ${this.id} is ${this.currentStatus}; cannot ${action}.`
      )
    }
  }
}
