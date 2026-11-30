/**
 * What the dev process tells the supervisor over IPC. The supervisor outlives every restart: it
 * opens the desktop window once the app is served, and knows whether the app reloads itself.
 */

/** What a dev process serves once it is ready. */
export interface DevReadyView {
  readonly name: string
  readonly apiUrl: string
  readonly apiDocsUrl: string
  readonly wsUrl: string
  /** `null` when the app could not start; a warning says why. */
  readonly appUrl: string | null
  readonly workers: readonly { readonly type: string; readonly concurrency: number }[]
  readonly warnings: readonly string[]
}

export type DevChildMessage =
  | {
      readonly type: "ready"
      readonly watchesApp: boolean
      readonly app: { readonly url: string; readonly apiOrigin: string } | null
    }
  | { readonly type: "startup-error" }
