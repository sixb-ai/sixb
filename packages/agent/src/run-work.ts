import {
  AgentExecutionLostError,
  type AgentRunSession,
  joinRunWork,
} from "@sixb/core/internal/agents"
import type { AgentRunStepWork, AppendAgentMessageInput } from "@sixb/core/storage"

/**
 * What a run did so far, step by step. It ends with these messages, and its session keeps each step
 * as it goes, for whoever ends the run should this runner disappear.
 *
 * Saving is never waited for: one request at a time, each with the steps kept since the last. Those
 * of one that failed go with the next.
 */
export class RunWork {
  readonly #steps: AgentRunStepWork[] = []
  #unsaved = new Map<number, AgentRunStepWork>()
  #saving = false

  constructor(private readonly session: AgentRunSession) {}

  /** As one conversation reads it, for the run to end with. */
  get messages(): readonly AppendAgentMessageInput[] {
    return joinRunWork(this.#steps)
  }

  /** Keep a step, in place of what was kept of it before. */
  keep(step: number, messages: readonly AppendAgentMessageInput[]): void {
    const kept = { step, messages }
    this.#steps[step] = kept
    this.#unsaved.set(step, kept)
    if (!this.#saving) void this.#save()
  }

  async #save(): Promise<void> {
    this.#saving = true
    while (this.#unsaved.size > 0) {
      const steps = this.#unsaved
      this.#unsaved = new Map()
      try {
        await this.session.saveWork([...steps.values()])
      } catch (error) {
        const more = this.#unsaved.size > 0
        this.#unsaved = new Map([...steps, ...this.#unsaved])
        // It ended, stopped or went to another runner: its work is no longer this one's to keep.
        if (!(error instanceof AgentExecutionLostError || this.session.cancelled.aborted)) {
          console.warn(
            `[SixbAgent] Agent run '${this.session.run.id}' could not save its work.`,
            error
          )
        }
        if (!more) break
      }
    }
    this.#saving = false
  }
}
