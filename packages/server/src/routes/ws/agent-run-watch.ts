import type { serializeAgentRun } from "../agents"

type AgentRunSnapshot = ReturnType<typeof serializeAgentRun>

/** How long a followed run stays silent before its row is read. */
const SILENCE_MS = 2_000

export interface AgentRunWatchInput {
  /** The run as its reader is allowed to see it, or null once they no longer are. */
  readonly read: () => Promise<AgentRunSnapshot | null>
  readonly onChange: (run: AgentRunSnapshot) => void
}

/**
 * Follows a run in storage while its live stream says nothing: a tool that takes long, a broker that
 * is down, or one that only the worker's process can reach. Whoever reads the run then still learns
 * that it started, waits or ended, and reads the answer.
 */
export class AgentRunWatch {
  private timer: ReturnType<typeof setTimeout> | undefined
  private heardStream = false
  private stopped = false
  private known: string | undefined

  constructor(private readonly input: AgentRunWatchInput) {}

  /** Starts from the run its reader was just sent. */
  start(run: AgentRunSnapshot): void {
    this.known = JSON.stringify(run)
    if (!isEnded(run)) this.schedule()
  }

  /** The live stream said something: the row can wait. */
  heard(): void {
    this.heardStream = true
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  private schedule(): void {
    if (this.stopped) return
    this.heardStream = false
    this.timer = setTimeout(() => void this.look(), SILENCE_MS)
    this.timer.unref?.()
  }

  private async look(): Promise<void> {
    if (this.heardStream) return this.schedule()

    try {
      const run = await this.input.read()
      if (this.stopped || !run) return

      const found = JSON.stringify(run)
      if (found !== this.known) this.input.onChange(run)
      this.known = found
      if (isEnded(run)) return
    } catch (error) {
      console.error("[SixbServer] Could not read a followed agent run:", error)
    }
    this.schedule()
  }
}

function isEnded({ status }: AgentRunSnapshot): boolean {
  return status !== "queued" && status !== "running"
}
