import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { ShellConfig } from "../src/shell/navigation"
import {
  isNewerVersion,
  keepUpToDate,
  UPDATE_INTERVAL_MS,
  type Updater,
} from "../src/shell/updates"

const config: ShellConfig = {
  name: "Acme Orders",
  appUrl: "https://app.acme.test/orders",
  apiOrigin: "https://api.acme.test",
  updates: true,
}

const FEED = "https://app.acme.test/__sixb/desktop/darwin/releases.json"

/** An app on 1.2.0, and Electron's updater as far as the shell uses it, recording what it's asked. */
function runningApp(latest: string | null) {
  const feeds: unknown[] = []
  const fetched: string[] = []
  const listeners: Record<string, (error?: Error) => void> = {}
  let checks = 0
  const updater: Updater = {
    setFeedURL: (feed) => {
      feeds.push(feed)
    },
    checkForUpdates: () => {
      checks++
    },
    on: (event: string, listener: (error: Error) => void) => {
      listeners[event] = listener as (error?: Error) => void
    },
  }
  const fetch = async (url: string) => {
    fetched.push(url)
    return latest === null
      ? new Response(null, { status: 204 })
      : Response.json({ currentRelease: latest, releases: [] })
  }
  return {
    options: { updater, version: "1.2.0", fetch },
    feeds,
    fetched,
    listeners,
    checks: () => checks,
  }
}

/** Lets a check read its feed: every promise it waits on is settled already. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}

afterEach(() => {
  jest.useRealTimers()
})

describe("updates", () => {
  test("reads the deployment's feed at launch, then every few hours", async () => {
    jest.useFakeTimers()
    const app = runningApp("1.3.0")

    keepUpToDate(config, app.options)
    await settle()

    expect(app.feeds).toEqual([{ url: FEED, serverType: "json" }])
    expect(app.checks()).toBe(1)
    jest.advanceTimersByTime(UPDATE_INTERVAL_MS)
    await settle()
    expect(app.checks()).toBe(2)
  })

  // Guard check: drop the `update-downloaded` listener, and the next interval checks again.
  test("stops checking once a new version is downloaded, which would fetch it again", async () => {
    jest.useFakeTimers()
    const app = runningApp("1.3.0")

    keepUpToDate(config, app.options)
    await settle()
    app.listeners["update-downloaded"]?.()
    jest.advanceTimersByTime(UPDATE_INTERVAL_MS * 3)
    await settle()

    expect(app.checks()).toBe(1)
  })

  // Guard check: call the updater without `isNewerVersion`, and it downloads each of these.
  test("downloads nothing when the deployment serves an older version, this one, or none", async () => {
    for (const latest of ["1.1.9", "1.2.0", null]) {
      jest.useFakeTimers()
      const app = runningApp(latest)

      keepUpToDate(config, app.options)
      await settle()

      expect(app.fetched).toEqual([FEED])
      expect(app.checks(), String(latest)).toBe(0)
    }
  })

  test("compares versions by number", () => {
    expect(isNewerVersion("1.10.0", "1.9.9")).toBe(true)
    expect(isNewerVersion("2.0.0", "1.9.9")).toBe(true)
    expect(isNewerVersion("1.9.9", "1.10.0")).toBe(false)
  })

  // Guard check: drop the `config.updates` check. Electron doesn't refuse an app signed ad hoc, as
  // a build without Apple credentials is, until it has downloaded the update.
  test("leaves an app macOS won't let update as it is", async () => {
    jest.useFakeTimers()
    const app = runningApp("1.3.0")

    keepUpToDate({ ...config, updates: false }, app.options)
    jest.advanceTimersByTime(UPDATE_INTERVAL_MS)
    await settle()

    expect(app.feeds).toEqual([])
    expect(app.fetched).toEqual([])
  })

  test("reports a check that failed, and tries again", async () => {
    jest.useFakeTimers()
    const app = runningApp("1.3.0")
    const error = spyOn(console, "error").mockImplementation(() => {})
    let offline = true
    const fetch = async (url: string) => {
      if (offline) throw new Error("offline")
      return app.options.fetch(url)
    }

    try {
      keepUpToDate(config, { ...app.options, fetch })
      await settle()
      expect(error).toHaveBeenCalledTimes(1)
      offline = false
      jest.advanceTimersByTime(UPDATE_INTERVAL_MS)
      await settle()
    } finally {
      error.mockRestore()
    }

    expect(app.checks()).toBe(1)
  })
})
