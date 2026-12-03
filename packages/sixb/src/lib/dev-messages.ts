/**
 * What the dev process tells the supervisor over IPC. The supervisor outlives every restart: it
 * opens the desktop window once the app is served, and knows whether the app reloads itself.
 */

/** Why a dev process did not start, for those who show it elsewhere than its terminal. */
export interface DevStartupFailure {
  readonly message: string
  readonly remediation?: string
  /** The project file the error points at, relative to the project. */
  readonly file?: string
}

export type DevChildMessage =
  | {
      readonly type: "ready"
      readonly watchesApp: boolean
      readonly app: { readonly url: string; readonly apiOrigin: string } | null
    }
  | { readonly type: "startup-error"; readonly error?: DevStartupFailure }
