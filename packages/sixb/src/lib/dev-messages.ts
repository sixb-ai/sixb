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

/** The branch `sixb dev --branch` runs on, as the screen shows it once this computer has its copy. */
export interface DevBranchView {
  readonly name: string
  /** When production took the copy: its data is production's as of then. */
  readonly takenAt: string
}

/** What the supervisor of `sixb dev --branch` tells the screen of its copy. */
export type DevBranchEvent =
  /** Production makes the copy: what it does now, in words. */
  | { readonly kind: "waiting"; readonly text: string }
  | { readonly kind: "opened"; readonly view: DevBranchView }
  /** Production closed the copy under this computer: why. */
  | { readonly kind: "ended"; readonly message: string; readonly remediation?: string }
  | { readonly kind: "closed"; readonly name: string }

/** The header of `sixb dev --branch`: `feature/churn · production's data from 2 h ago`. */
export function branchTitle(view: DevBranchView, now = Date.now()): string {
  return `${view.name} · production's data from ${age(Date.parse(view.takenAt), now)}`
}

/** What becomes of the copy once `sixb dev --branch` stops. */
export function closedLine(name: string): string {
  return `Your copy of ${name} stays next to production: run \`sixb dev --branch ${name}\` to go on with it.`
}
