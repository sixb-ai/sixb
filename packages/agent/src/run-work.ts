import {
  AgentExecutionLostError,
  type AgentRunSession,
  joinRunWork,
} from "@sixb/core/internal/agents"
import { backoffDelay, type BackoffPolicy, waitUnlessAborted } from "@sixb/core/internal/workers"
import type { AppendAgentMessageInput, SaveAgentRunStepWork } from "@sixb/core/storage"

/** How long a save that failed waits before it is made again. */
const SAVE_RETRY: BackoffPolicy = { initialMs: 500, maxMs: 5_000 }

/**
 * What a run did so far, step by step. It ends with these messages, and its session keeps each step
 * as it goes, for whoever ends the run should this runner disappear.
 *
 * Saving is never waited for: one request at a time, each with the steps kept since the last. One
 * that failed is made again, until the run is over (`close`).
 */
export class RunWork {
  readonly #steps: SaveAgentRunStepWork[] = []
  readonly #over = new AbortController()
  #unsaved = new Map<number, SaveAgentRunStepWork>()
  #saving = false

  constructor(private readonly session: AgentRunSession) {}

  /** As one conversation reads it, for the run to end with. */
  get messages(): readonly AppendAgentMessageInput[] {
    return joinRunWork(this.#steps)
  }

  /** Keep a step, in place of what was kept of it before. */
  keep(work: SaveAgentRunStepWork): void {
    this.#steps[work.step] = work
    this.#unsaved.set(work.step, work)
    if (!this.#saving) void this.#save()
  }

  /** The run is over: nothing more is saved. */
  close(): void {
    this.#over.abort()
  }

  async #save(): Promise<void> {
    this.#saving = true
    for (let failures = 0; this.#unsaved.size > 0 && !this.#over.signal.aborted;) {
      const steps = this.#unsaved
      this.#unsaved = new Map()
      try {
        await this.session.saveWork([...steps.values()])
        failures = 0
      } catch (error) {
        this.#unsaved = new Map([...steps, ...this.#unsaved])
        // It ended, stopped or went to another runner: its work is no longer this one's to keep.
        if (error instanceof AgentExecutionLostError || this.session.cancelled.aborted) {
          this.close()
          break
        }
        console.warn(
          `[SixbAgent] Agent run '${this.session.run.id}' could not save its work.`,
          error
        )
        await waitUnlessAborted(backoffDelay(failures, SAVE_RETRY), this.#over.signal)
        failures += 1
      }
    }
    this.#saving = false
  }
}
