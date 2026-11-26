/**
 * What the dev process tells the supervisor over IPC. The supervisor outlives every restart: it
 * opens the desktop window once the app is served, and knows whether the app reloads itself.
 */

export type DevChildMessage =
  /**
   * A branch's copy of production starts loading (`done: false`) or is loaded: it takes as long
   * as the copy is big, so the startup deadline waits for it.
   */
  | { readonly type: "loading"; readonly done: boolean }
  | {
      readonly type: "ready"
      readonly watchesApp: boolean
      readonly app: { readonly url: string; readonly apiOrigin: string } | null
    }
  | { readonly type: "startup-error" }

/** What `sixb dev` says while a branch's copy of production loads, and once it has. */
export function loadingLine(done: boolean): string {
  return done
    ? "Loaded this branch's copy of production's data."
    : "Loading this branch's copy of production's data. A large copy takes minutes: startup waits for it."
}
