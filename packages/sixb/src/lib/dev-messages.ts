import { age } from "@sixb/cli"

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

/** The branch `sixb dev --branch` runs on, as the screen shows it once this computer holds it. */
export interface DevBranchView {
  readonly name: string
  /** When production's data was copied: the branch's data is production's as of then. */
  readonly takenAt: string
  /** Where people open the branch's preview; null until it has one. */
  readonly previewUrl: string | null
  /** Whether its sandbox runs it once this computer lets go: its preview is paused meanwhile. */
  readonly sandboxRuns: boolean
}

/** What the supervisor of `sixb dev --branch` tells the screen of its hold on the branch. */
export type DevBranchEvent =
  /** Production prepares the branch: what it does now, in words. */
  | { readonly kind: "waiting"; readonly text: string }
  | { readonly kind: "attached"; readonly view: DevBranchView }
  /** The git branch got a new commit on the remote, which its sandbox runs once handed back. */
  | { readonly kind: "pushed"; readonly commit: string }
  /** The branch went to someone else, or production ended this computer's run: why. */
  | { readonly kind: "ended"; readonly message: string; readonly remediation?: string }
  | { readonly kind: "released"; readonly name: string; readonly sandboxRuns: boolean }

/** The header of `sixb dev --branch`: `feature/churn · production's data from 2 h ago`. */
export function branchTitle(view: DevBranchView, now = Date.now()): string {
  return `${view.name} · production's data from ${age(Date.parse(view.takenAt), now)}`
}

/** Where the branch's preview stands while this computer runs it, or null when its sandbox doesn't. */
export function previewLine(view: DevBranchView): string | null {
  if (!view.sandboxRuns) return null
  if (!view.previewUrl) return "paused while you run here"
  return `${view.previewUrl} · paused while you run here`
}

/** What `sixb dev --branch` says of a push while it holds the branch: `Pushed abc1234 · …`. */
export function pushedLine(commit: string): string {
  return `Pushed ${commit.slice(0, 7)} · the preview runs it when you stop.`
}

/** What becomes of the branch once this computer hands it back. */
export function handedBackLine(sandboxRuns: boolean): string {
  return sandboxRuns ? "its preview runs your last push again" : "its data stays next to production"
}
