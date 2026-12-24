import {
  type BranchesApi,
  CopyClosedError,
  type CopyOpened,
  type CopySummary,
  ProductionUnansweredError,
} from "./branch-api"
import { plainMessage, SixbCliError } from "./errors"

// This computer's hold on its copy of production: opened once production made it, kept open while
// `sixb dev --branch` runs, closed when it stops. The copy is the developer's own: nobody else's
// run of the branch, its preview's included, is on it. `sixb deploy --preview` waits for the
// preview's the same way, and holds nothing.

/** How long closing may take: past it, production takes this run for gone within a minute. */
const CLOSE_TIMEOUT_MS = 5_000

/** How long a word that this run goes on may take: one is said every 20 s. */
const KEEP_OPEN_TIMEOUT_MS = 15_000

/** How long one ask may take to answer; past it, this asks again. */
const ASK_TIMEOUT_MS = 30_000

/** How long to wait before asking again a production that did not answer. */
const UNANSWERED_RETRY_MS = 3_000

/** How long production may go without an answer before the command gives up, saying why. */
export const UNANSWERED_LIMIT_MS = 2 * 60_000

/** What a command says while production makes the copy. */
export interface CopyProgress {
  readonly copy: CopySummary
  /** How long this computer has waited. */
  readonly elapsedMs: number
}

/** What production answers an open: progress while it makes the copy, then what runs on it. */
type CopyAnswer<Opened> =
  | { readonly status: "open"; readonly opened: Opened }
  | { readonly status: "waiting"; readonly copy: CopySummary; readonly retryAfterMs: number }

interface CopyWait {
  readonly signal: AbortSignal
  readonly onProgress: (progress: CopyProgress) => void
  /** Told when production did not answer: this asks again. */
  readonly onUnanswered?: (error: Error) => void
}

/** Asks production for this person's copy, and opens it for this computer once it is made. */
export function openCopyWhenMade(
  input: CopyWait & {
    readonly api: BranchesApi
    readonly name: string
    readonly machine: string
    /** Takes a new copy, in place of the one there is. */
    readonly refresh: boolean
  }
): Promise<CopyOpened> {
  const { api, name, machine, refresh, ...wait } = input
  return openWhenMade({
    ...wait,
    ask: (signal) => api.create(name, { refresh }, signal),
    open: (signal) => api.open(name, { machine }, signal),
  })
}

/**
 * Asks for a copy, and opens it once it is made: until then production answers with the copy, and
 * this asks again after the delay it names. A copy that failed says why and stops; running the
 * command again asks for it once more.
 */
export async function openWhenMade<Opened>(
  input: CopyWait & {
    readonly ask: (signal: AbortSignal) => Promise<unknown>
    readonly open: (signal: AbortSignal) => Promise<CopyAnswer<Opened>>
  }
): Promise<Opened> {
  const { ask, open, signal } = input
  const started = Date.now()
  const timed = () => AbortSignal.any([signal, AbortSignal.timeout(ASK_TIMEOUT_MS)])

  // A copy takes minutes: a blip in the meantime is asked again, not the end of it. An address that
  // never answers ends it: a deploy from CI has nobody to stop it.
  const asked = async <T>(request: () => Promise<T>): Promise<T> => {
    const since = Date.now()
    for (;;) {
      signal.throwIfAborted()
      try {
        return await request()
      } catch (error) {
        signal.throwIfAborted()
        if (!(error instanceof ProductionUnansweredError)) throw error
        if (Date.now() - since >= UNANSWERED_LIMIT_MS) throw error

        input.onUnanswered?.(error)
        await delay(UNANSWERED_RETRY_MS, signal)
      }
    }
  }

  // Running the command asks for a failed copy once more; waiting for the copy never does.
  await asked(() => ask(timed()))

  for (;;) {
    const answer = await asked(() => open(timed()))
    if (answer.status === "open") return answer.opened

    const stuck = stuckReason(answer.copy)
    if (stuck) throw stuck

    input.onProgress({ copy: answer.copy, elapsedMs: Date.now() - started })
    await delay(answer.retryAfterMs, signal)
  }
}

/** A copy no branch worker started on by then: none may run. */
const WORKER_WAIT_MS = 60_000

/** What production does while a command waits for a copy, in words, with how long it waited. */
export function waitingText({ copy, elapsedMs }: CopyProgress): string {
  const waited = elapsedMs >= 5_000 ? ` ${Math.round(elapsedMs / 1000)} s` : ""
  const { doing, hint } = waitingFor({ copy, elapsedMs })
  return `${doing}…${waited}${hint ? ` ${hint}` : ""}`
}

/** What that wait is on, and what to look at when it may never end. */
export function waitingFor({ copy, elapsedMs }: CopyProgress): {
  readonly doing: string
  readonly hint?: string
} {
  const unclaimed = copy.data.state === "copying" && copy.data.startedAt === null
  if (!unclaimed || elapsedMs < WORKER_WAIT_MS) return { doing: "Copying production's data" }

  return {
    doing: "Waiting for production's branch worker",
    hint: "Check that 'sixb serve worker branches' runs next to production.",
  }
}

/** Why a copy will not be made without asking again, or null. */
function stuckReason(copy: CopySummary): SixbCliError | null {
  if (copy.data.state === "deleting") {
    return new SixbCliError(`[SixbCLI] The copy for '${copy.branch}' was deleted as it was made.`, {
      remediation: "Run this again to get another.",
    })
  }
  if (copy.data.state !== "failed") return null

  const reason = plainMessage(copy.data.error).replace(/[\s.]+$/, "")
  return new SixbCliError(
    `[SixbCLI] Production could not copy its data for '${copy.branch}': ${reason}.`,
    { remediation: "Run this again to try once more." }
  )
}

/** The copy, kept open until `stop`, or until production says it closed. */
export interface KeptCopy {
  /** Settles, never rejects, once production closed the copy under this computer: why, in words. */
  readonly closed: Promise<CopyClosedError>
  /**
   * Whether this computer still has the copy, production asked after this call rather than at the
   * next turn: the dev process started failing, which may be the copy going away. One ask per
   * {@link CONFIRM_GAP_MS} at most: a call sooner waits for the next one. False once it closed.
   */
  confirm(): Promise<boolean>
  /** Says nothing more to production. */
  stop(): void
}

/** How often something other than the clock may ask production. */
const CONFIRM_GAP_MS = 1_000

/**
 * Tells production every `keepOpenEveryMs` that this run goes on. Only its refusal ends the run: an
 * ask it does not answer is made again at the next turn, for as long as that takes. A computer that
 * slept, or lost its network, goes on with the copy unless another run opened it meanwhile.
 */
export function keepCopyOpen(input: {
  readonly api: BranchesApi
  readonly opened: CopyOpened
  /** Told of each word on the clock production did not answer. */
  readonly onRetry?: (error: unknown) => void
}): KeptCopy {
  const { api, opened } = input
  const { copy, runtime, branch } = opened
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let over = false
  let asking: Promise<void> | null = null
  // A confirmation whose ask has not left yet: whoever asks meanwhile shares it.
  let unsent: Promise<void> | null = null
  let confirmedAt = Number.NEGATIVE_INFINITY

  let end!: (error: CopyClosedError) => void
  const closed = new Promise<CopyClosedError>((resolve) => {
    end = resolve
  })

  // A confirmation's failure is the clock's to say: it comes once every 20 s, not at every error.
  const ask = async (onClock: boolean) => {
    clearTimeout(timer)

    try {
      await api.keepOpen({ copy, runtime, branch }, AbortSignal.timeout(KEEP_OPEN_TIMEOUT_MS))
    } catch (error) {
      if (stopped) return
      if (error instanceof CopyClosedError) {
        stopped = true
        over = true
        end(error)
        return
      }
      if (onClock) input.onRetry?.(error)
    }
    if (!stopped) timer = setTimeout(() => say(true), opened.keepOpenEveryMs)
  }

  // One ask at a time: whoever asks meanwhile waits for the one under way.
  const say = (onClock: boolean): Promise<void> => {
    if (stopped) return Promise.resolve()

    asking ??= ask(onClock).finally(() => {
      asking = null
    })
    return asking
  }

  // An ask sent after the call: one under way may have left before the copy closed.
  const askAgain = async () => {
    await asking

    const wait = confirmedAt + CONFIRM_GAP_MS - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))

    // Leaving now: a call from here on needs an ask of its own.
    unsent = null
    confirmedAt = Date.now()
    await say(false)
  }

  timer = setTimeout(() => say(true), opened.keepOpenEveryMs)

  return {
    closed,
    async confirm() {
      unsent ??= askAgain()
      await unsent

      return !over
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}

/**
 * Tells production this run left its copy, within {@link CLOSE_TIMEOUT_MS}. A failure is said,
 * never thrown: production takes the run for gone within a minute.
 */
export async function closeCopy(
  api: BranchesApi,
  opened: CopyOpened,
  onFailure: (message: string) => void
): Promise<void> {
  const { copy, runtime, branch } = opened
  try {
    await api.close({ copy, runtime, branch }, AbortSignal.timeout(CLOSE_TIMEOUT_MS))
  } catch (error) {
    onFailure(
      `Couldn't tell production this run of '${branch}' ended (${plainMessage(error)}): it notices within a minute.`
    )
  }
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)

    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
