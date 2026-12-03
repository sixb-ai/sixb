import {
  AttachmentEndedError,
  type BranchAttachment,
  type BranchesApi,
  type BranchSummary,
  type LeaseRenewal,
  ProductionUnansweredError,
} from "./branch-api"
import { plainMessage, SixbCliError } from "./errors"

// This computer's hold on a branch: attached once production copied the branch's data, kept by
// renewing the lease, handed back when `sixb dev --branch` stops. One runtime at a time: the
// branch's sandbox, when it runs it, pauses meanwhile.

/** How long the hand-back may take: past it, the lease lapses on its own within a minute. */
const RELEASE_TIMEOUT_MS = 5_000

/** How long one attach may take to answer; past it, this asks again. */
const ATTACH_TIMEOUT_MS = 30_000

/** How long to wait before asking again a production that did not answer. */
const UNANSWERED_RETRY_MS = 3_000

/** What `sixb dev --branch` says while production prepares the branch. */
export interface AttachProgress {
  readonly branch: BranchSummary
  /** How long this computer has waited. */
  readonly elapsedMs: number
}

/**
 * Creates the branch when production has none, then attaches this computer to it: while production
 * copies its data, it answers with the branch, and this asks again after the delay it names. A
 * copy that failed says why and stops; running this again asks for it once more. The branch's
 * sandbox, and whatever it lacks, is none of this computer's business.
 */
export async function attachWhenLoaded(input: {
  readonly api: BranchesApi
  readonly name: string
  readonly machine: string
  readonly takeOver: boolean
  readonly signal: AbortSignal
  readonly onProgress: (progress: AttachProgress) => void
  /** Told when production did not answer: this asks again. */
  readonly onUnanswered?: (error: Error) => void
}): Promise<BranchAttachment> {
  const started = Date.now()
  const timed = () => AbortSignal.any([input.signal, AbortSignal.timeout(ATTACH_TIMEOUT_MS)])

  // A copy takes minutes: a blip in the meantime is asked again, not the end of it.
  const asked = async <T>(request: () => Promise<T>): Promise<T> => {
    for (;;) {
      input.signal.throwIfAborted()
      try {
        return await request()
      } catch (error) {
        input.signal.throwIfAborted()
        if (!(error instanceof ProductionUnansweredError)) throw error

        input.onUnanswered?.(error)
        await delay(UNANSWERED_RETRY_MS, input.signal)
      }
    }
  }

  // Running `sixb dev --branch` asks for a failed copy once more; waiting for the copy never does.
  await asked(() => input.api.create(input.name, timed()))

  for (;;) {
    const answer = await asked(() =>
      input.api.attach(input.name, { machine: input.machine, takeOver: input.takeOver }, timed())
    )
    if (answer.status === "attached") return answer.attachment

    const { branch } = answer
    const stuck = stuckReason(branch)
    if (stuck) throw stuck

    input.onProgress({ branch, elapsedMs: Date.now() - started })
    await delay(answer.retryAfterMs, input.signal)
  }
}

/** Why a branch waiting for its copy will not get it without the developer, or null. */
function stuckReason(branch: BranchSummary): SixbCliError | null {
  if (branch.data.state !== "failed") return null

  const reason = plainMessage(branch.data.error).replace(/[\s.]+$/, "")
  return new SixbCliError(
    `[SixbCLI] Production could not branch its data for '${branch.name}': ${reason}.`,
    { remediation: "Run this again to try once more." }
  )
}

/** The lease, kept alive until `stop`, or until production says it ended. */
export interface HeldLease {
  /** Settles, never rejects, once the lease ended under this computer: why, in words. */
  readonly ended: Promise<AttachmentEndedError>
  /**
   * Whether this computer still holds the branch, production asked after this call rather than at
   * the next turn: the dev process started failing, which may be the branch going to another
   * computer. One ask per {@link CONFIRM_GAP_MS} at most: a call
   * sooner waits for the next one. False once the lease ended.
   */
  confirm(): Promise<boolean>
  /** Stops renewing. */
  stop(): void
}

/** How often something other than the clock may renew the lease. */
const CONFIRM_GAP_MS = 1_000

/**
 * Renews the lease every `renewEveryMs`. Production refusing it ends it at once; a renewal that
 * fails for want of an answer is tried again at the next turn, until the lease's own expiry has
 * passed with no renewal: production lets the branch go then, and so does this computer.
 */
export function holdLease(input: {
  readonly api: BranchesApi
  readonly attachment: BranchAttachment
  /** Told of each renewal production answered: where the branch's remote stands. */
  readonly onRenewed?: (renewal: LeaseRenewal) => void
  /** Told of each renewal on the clock that failed without ending the lease. */
  readonly onRetry?: (error: unknown) => void
}): HeldLease {
  const { api, attachment } = input
  const lease = { id: attachment.id, secret: attachment.secret }
  let expiresAt = Date.parse(attachment.expiresAt)
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let over = false
  let asking: Promise<void> | null = null
  // A confirmation whose renewal has not left yet: whoever asks meanwhile shares it.
  let unsent: Promise<void> | null = null
  let confirmedAt = Number.NEGATIVE_INFINITY

  let end!: (error: AttachmentEndedError) => void
  const ended = new Promise<AttachmentEndedError>((resolve) => {
    end = resolve
  })
  const finish = (error: AttachmentEndedError) => {
    stopped = true
    over = true
    clearTimeout(timer)
    end(error)
  }

  // A confirmation's failure is the clock's to say: it comes once every 20 s, not at every error.
  const ask = async (onClock: boolean) => {
    clearTimeout(timer)

    let renewal: LeaseRenewal | null = null
    try {
      renewal = await api.renew(attachment.branch, lease)
      expiresAt = Date.parse(renewal.expiresAt)
    } catch (error) {
      if (stopped) return
      if (error instanceof AttachmentEndedError) return finish(error)

      if (Date.now() >= expiresAt) {
        return finish(
          new AttachmentEndedError(
            `This computer couldn't reach production to keep branch '${attachment.branch}', and its lease ran out. (${plainMessage(error)})`,
            { name: attachment.branch }
          )
        )
      }
      if (onClock) input.onRetry?.(error)
    }

    if (renewal && !stopped) input.onRenewed?.(renewal)
    if (!stopped) timer = setTimeout(() => renew(true), attachment.renewEveryMs)
  }

  // One renewal at a time: whoever asks meanwhile waits for the one under way.
  const renew = (onClock: boolean): Promise<void> => {
    if (stopped) return Promise.resolve()

    asking ??= ask(onClock).finally(() => {
      asking = null
    })
    return asking
  }

  // A renewal sent after the call: one under way may have left before the lease ended.
  const askAgain = async () => {
    await asking

    const wait = confirmedAt + CONFIRM_GAP_MS - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))

    // Leaving now: a call from here on needs a renewal of its own.
    unsent = null
    confirmedAt = Date.now()
    await renew(false)
  }

  timer = setTimeout(() => renew(true), attachment.renewEveryMs)

  return {
    ended,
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
 * Hands the branch back to production, within {@link RELEASE_TIMEOUT_MS}. A release that fails is
 * said, never thrown: the lease lapses on its own within a minute.
 */
export async function releaseLease(
  api: BranchesApi,
  attachment: BranchAttachment,
  onFailure: (message: string) => void
): Promise<void> {
  try {
    await api.release(
      attachment.branch,
      { id: attachment.id, secret: attachment.secret },
      AbortSignal.timeout(RELEASE_TIMEOUT_MS)
    )
  } catch (error) {
    onFailure(
      `Couldn't hand branch '${attachment.branch}' back to production (${plainMessage(error)}): its lease lapses on its own within a minute.`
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
