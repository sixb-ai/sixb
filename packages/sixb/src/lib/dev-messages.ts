/**
 * What the dev process tells the supervisor over IPC. The supervisor outlives every restart: it
 * opens the desktop window once the app is served, and knows whether the app reloads itself.
 */

export type DevChildMessage =
  | {
      readonly type: "ready"
      readonly watchesApp: boolean
      readonly app: { readonly url: string; readonly apiOrigin: string } | null
    }
  | { readonly type: "startup-error" }
