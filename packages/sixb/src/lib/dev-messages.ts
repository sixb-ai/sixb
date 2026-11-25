/**
 * What the dev process tells the supervisor over IPC. The supervisor outlives every restart: it
 * opens the desktop window once the app is served, and knows whether the app reloads itself.
 */

/** How far a branch's copy has loaded: bytes of its spooled copy read so far. */
export interface DevLoadProgress {
  readonly bytesRead: number
  readonly bytes: number
  readonly elapsedMs: number
}

/** Why a dev process did not start, for those who show it elsewhere than its terminal. */
export interface DevStartupFailure {
  readonly message: string
  readonly remediation?: string
  /** The project file the error points at, relative to the project. */
  readonly file?: string
}

export type DevChildMessage =
  /**
   * A branch's copy of production loading: when it starts, every few seconds while it loads, and
   * once it is loaded (`done`). It takes as long as the copy is big, so the startup deadline waits
   * for it while it makes progress.
   */
  | { readonly type: "loading"; readonly done: boolean; readonly progress: DevLoadProgress }
  | {
      readonly type: "ready"
      readonly watchesApp: boolean
      readonly app: { readonly url: string; readonly apiOrigin: string } | null
    }
  | { readonly type: "startup-error"; readonly error?: DevStartupFailure }

/** What `sixb dev` says when a branch's copy starts loading, as it loads, and once it has. */
export function loadingLine(message: {
  readonly done: boolean
  readonly progress: DevLoadProgress
}): string {
  const { bytesRead, bytes, elapsedMs } = message.progress
  if (message.done)
    return `Loaded this branch's copy of production's data in ${seconds(elapsedMs)}.`
  if (bytesRead === 0) {
    return `Loading this branch's copy of production's data (${size(bytes)}). A large copy takes minutes: startup waits while it makes progress.`
  }

  const percent = bytes > 0 ? Math.min(100, Math.floor((bytesRead / bytes) * 100)) : 100
  return `Loading this branch's copy: ${size(bytesRead)} of ${size(bytes)} (${percent}%), ${seconds(elapsedMs)}.`
}

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function seconds(ms: number): string {
  const total = Math.round(ms / 1000)
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} min ${total % 60} s`
}
