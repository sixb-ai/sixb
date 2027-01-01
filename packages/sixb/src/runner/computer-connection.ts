import { stat } from "node:fs/promises"
import { createAgentActivitySocket, getAgentThread, isSixbApiError } from "@sixb/client"
import type { Connection } from "../lib/connection"
import { errorMessage } from "../lib/errors"
import { readAllowedFolders, watchAllowedFolders } from "./allowed-folders"
import { LocalRunner } from "./local-runner"

/** How often the allowed folders are checked for being there still. */
const FOLDER_RECHECK_MS = 20_000
/** Exit status when the person's sign-in ended: whatever restarts this should know. */
export const EXIT_SIGNED_OUT = 3

/** What a connected computer reports, one line each with `sixb connect --json`. */
export type ComputerEvent =
  | { readonly type: "folders"; readonly folders: readonly string[] }
  | {
      readonly type: "turn.started"
      readonly folder: string
      readonly threadId: string
      readonly runId: string
    }
  | {
      readonly type: "turn.ended"
      readonly folder: string
      readonly threadId: string
      readonly runId: string
      /** False when it could not be claimed or failed before it ended on its own. */
      readonly ran: boolean
    }
  | { readonly type: "session.lost"; readonly folder: string; readonly message: string }
  | { readonly type: "session.back"; readonly folder: string }
  | { readonly type: "signed-out" }
  | { readonly type: "error"; readonly message: string }

/**
 * This computer, connected to a project: one session per folder allowed for it, and the turns sent
 * to their conversations run in their folders. The list of folders is read again whenever it changes, so
 * choosing one needs no restart.
 */
export class ComputerConnection {
  private readonly runners = new Map<string, LocalRunner>()
  private socket: { close(): void } | null = null
  private unwatch: (() => void) | null = null
  private recheck: ReturnType<typeof setInterval> | null = null
  private reconciled: Promise<void> = Promise.resolve()
  private shown: readonly string[] | null = null
  private stopped = false
  private signedOut = false

  constructor(
    private readonly connection: Connection,
    private readonly onEvent: (event: ComputerEvent) => void,
    private readonly keepsAwake: boolean,
    /** What the agent's commands also never read, beyond what `sixb` keeps from them. */
    private readonly alsoDenied: readonly string[] = []
  ) {}

  async start(): Promise<void> {
    this.unwatch = await watchAllowedFolders(() => void this.reconcile())
    await this.reconcile()
    // A folder can go or come back with no change to the list: a deleted one, an unmounted volume.
    this.recheck = setInterval(() => void this.reconcile(), FOLDER_RECHECK_MS)
    this.socket = createAgentActivitySocket({
      client: this.connection.client,
      onActivity: (event) => {
        if (event.runsOn !== "computer") return
        if (event.cancelRequested) {
          for (const runner of this.runners.values()) runner.hearStop(event.runId)
          return
        }
        // Queued turns only reach here by this event for speed: each renewal lists them too.
        if (event.status !== "queued") return
        void this.route(event.threadId, event.runId).catch((error: unknown) =>
          this.onEvent({ type: "error", message: errorMessage(error) })
        )
      },
      // What was sent while the feed was down runs now, not at the next renewal.
      onSubscribed: () => {
        for (const runner of this.runners.values()) runner.catchUp()
      },
      // A conversation moved to a folder here with a turn waiting runs at once, not at renewal.
      onThreadMoved: (event) => {
        void this.route(event.threadId).catch((error: unknown) =>
          this.onEvent({ type: "error", message: errorMessage(error) })
        )
      },
    })
  }

  /** Stop every turn running here, each ending interrupted, and close every session. */
  async stop(): Promise<void> {
    this.stopped = true
    this.socket?.close()
    this.unwatch?.()
    if (this.recheck) clearInterval(this.recheck)
    // Not after `reconciled`: a stalled call there mustn't keep a turn from hearing its stop.
    await Promise.allSettled([...this.runners.values()].map((runner) => runner.stop()))
  }

  /** One at a time, so two quick changes can't leave the older read in charge. */
  private reconcile(): Promise<void> {
    this.reconciled = this.reconciled.then(() => this.applyAllowedFolders())
    return this.reconciled
  }

  private async applyAllowedFolders(): Promise<void> {
    if (this.stopped) return
    const allowed = await this.readAllowed()
    const folders = await this.existing(allowed)
    if (this.stopped) return

    for (const folder of folders) this.runnerFor(folder).openSession()
    for (const [folder, runner] of this.runners) {
      if (folders.includes(folder)) continue
      // Not awaited: a stalled call there mustn't keep the next change from being applied. Taken back,
      // nothing more runs there. Only gone for now, a volume coming back mustn't cost a turn.
      void (allowed.includes(folder) ? runner.closeSession() : runner.stop())
    }

    if (folders.join("\n") !== this.shown?.join("\n")) {
      this.shown = folders
      this.onEvent({ type: "folders", folders })
    }
  }

  /** A list that can't be read allows nothing, and says so. */
  private async readAllowed(): Promise<readonly string[]> {
    try {
      return await readAllowedFolders(this.connection)
    } catch (error) {
      this.onEvent({ type: "error", message: errorMessage(error) })
      return []
    }
  }

  /** A folder that's gone reads as offline, rather than as one whose turns all fail. */
  private async existing(folders: readonly string[]): Promise<readonly string[]> {
    const found = await Promise.all(
      folders.map((folder) =>
        stat(folder).then(
          (entry) => entry.isDirectory(),
          () => false
        )
      )
    )
    return folders.filter((_folder, index) => found[index])
  }

  private runnerFor(folder: string): LocalRunner {
    const known = this.runners.get(folder)
    if (known) return known

    const runner = new LocalRunner(
      this.connection,
      folder,
      (error) => this.onEvent({ type: "error", message: errorMessage(error) }),
      {
        onSessionChange: (failure) => this.onSessionChange(folder, failure),
        alsoDenied: this.alsoDenied,
      }
    )
    runner.keepsAwake = this.keepsAwake
    runner.onElsewhere((run, ended) => {
      const turn = { folder, threadId: run.threadId, runId: run.id }
      this.onEvent({ type: "turn.started", ...turn })
      void ended.then((ran) => this.onEvent({ type: "turn.ended", ...turn, ran }))
    })
    this.runners.set(folder, runner)
    return runner
  }

  private onSessionChange(folder: string, failure: unknown | null): void {
    if (failure === null) {
      this.onEvent({ type: "session.back", folder })
    } else if (isSixbApiError(failure) && failure.status === 401) {
      // Every folder's session ends with the sign-in: once is enough to say so.
      if (this.signedOut) return
      this.signedOut = true
      this.onEvent({ type: "signed-out" })
    } else {
      this.onEvent({ type: "session.lost", folder, message: errorMessage(failure) })
    }
  }

  /** Each folder's runner would read the thread to learn it isn't theirs: read it once. */
  private async route(threadId: string, runId?: string): Promise<void> {
    const { data: thread } = await getAgentThread({
      client: this.connection.client,
      path: { threadId },
    })
    const folder = thread?.computer?.folder
    if (thread && folder) await this.runners.get(folder)?.offer(thread, runId)
  }
}
