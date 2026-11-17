import { MAC_FEED, releaseUrl } from "../release"
import type { ShellConfig } from "./navigation"

/** How often a running app asks for a new version, besides once at launch. */
export const UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000

/** The part of Electron's `autoUpdater` the shell uses. */
export interface Updater {
  setFeedURL(options: { readonly url: string; readonly serverType: "json" }): void
  checkForUpdates(): void
  on(event: "update-downloaded", listener: () => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
}

export interface UpdateOptions {
  readonly updater: Updater
  /** The version running now. */
  readonly version: string
  readonly fetch: (url: string) => Promise<Response>
}

/**
 * Keeps an installed app current from the deployment that serves it: a new version downloads in the
 * background and takes over the next time the app starts. Nothing shows on screen.
 *
 * macOS installs an update only when it's signed by the developer of the running app, so a build
 * without Apple credentials doesn't try: it would download every update and install none.
 */
export function keepUpToDate(config: ShellConfig, options: UpdateOptions): void {
  if (!config.updates) return
  const { updater } = options
  const feed = releaseUrl(config.appUrl, "darwin", MAC_FEED)
  const report = (error: unknown) => {
    // Such as offline: the next check tries again.
    console.error(`[SixbDesktop] Could not check for an update: ${messageOf(error)}`)
  }

  const check = async () => {
    try {
      // The updater downloads any version but this one. It refuses an older one only after that.
      const latest = await readLatest(feed, options.fetch)
      if (latest && isNewerVersion(latest, options.version)) updater.checkForUpdates()
    } catch (error) {
      report(error)
    }
  }
  try {
    updater.setFeedURL({ url: feed, serverType: "json" })
  } catch (error) {
    report(error)
    return
  }
  updater.on("error", report)
  const interval = setInterval(() => void check(), UPDATE_INTERVAL_MS)
  // Checking again would download the same version again.
  updater.on("update-downloaded", () => clearInterval(interval))
  void check()
}

/** The version the deployment serves, or null when it serves none. */
async function readLatest(
  feed: string,
  fetch: (url: string) => Promise<Response>
): Promise<string | null> {
  const response = await fetch(feed)
  if (response.status === 204) return null
  if (!response.ok) throw new Error(`${feed} answered ${response.status}.`)
  const { currentRelease } = (await response.json()) as { readonly currentRelease?: unknown }
  return typeof currentRelease === "string" ? currentRelease : null
}

/** Compares versions such as `1.10.0`, the only kind a release has. */
export function isNewerVersion(version: string, than: string): boolean {
  const left = version.split(".").map(Number)
  const right = than.split(".").map(Number)
  for (const index of [0, 1, 2]) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return false
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
