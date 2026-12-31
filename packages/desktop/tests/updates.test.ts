import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { ShellConfig } from "../src/shell/navigation"
import {
  isNewerVersion,
  keepUpToDate,
  ReadyUpdate,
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
  let ready = 0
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
    options: { updater, version: "1.2.0", fetch, onReady: () => ready++ },
    feeds,
    fetched,
    listeners,
    checks: () => checks,
    ready: () => ready,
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
  test("reads the deployment's feed at launch, then every hour", async () => {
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
    expect(app.ready()).toBe(0)
    app.listeners["update-downloaded"]?.()
    expect(app.ready()).toBe(1)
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

describe("a downloaded update", () => {
  function downloadedUpdate(agent: { working: boolean; restartAnyway?: boolean }) {
    let asked = 0
    let installed = 0
    const update = new ReadyUpdate({
      agentIsWorking: () => agent.working,
      ask: async () => {
        asked++
        return agent.restartAnyway ?? false
      },
      install: () => {
        installed++
      },
    })
    return { update, asked: () => asked, installed: () => installed }
  }

  // Guard check: resolve `ready` from the start, and every page offers an update there isn't.
  test("is offered to every page waiting for it, once it's there", async () => {
    const { update } = downloadedUpdate({ working: false })
    let told = 0
    void update.ready().then(() => told++)
    void update.ready().then(() => told++)
    await settle()
    expect(told).toBe(0)

    update.markReady()
    await settle()
    expect(told).toBe(2)
    // A page loaded later.
    await update.ready()
  })

  // Guard check: drop the `downloaded` check from restart. A page could then quit the app at will.
  test("restarts the app only once there is one", async () => {
    const app = downloadedUpdate({ working: false })

    await app.update.restart()
    expect(app.installed()).toBe(0)

    app.update.markReady()
    await app.update.restart()
    expect(app.installed()).toBe(1)
    expect(app.asked()).toBe(0)
  })

  // Guard check: drop the `agentIsWorking` check from restart, and the turn stops unasked.
  test("asks before it stops the agent, and leaves it to finish", async () => {
    const agent = { working: true, restartAnyway: false }
    const app = downloadedUpdate(agent)
    app.update.markReady()

    await app.update.restart()
    expect(app.asked()).toBe(1)
    expect(app.installed()).toBe(0)

    agent.restartAnyway = true
    await app.update.restart()
    expect(app.installed()).toBe(1)
  })

  // Guard check: drop the `asking` check. The menu and the page each open the question.
  test("asks once at a time", async () => {
    const app = downloadedUpdate({ working: true })
    app.update.markReady()

    await Promise.all([app.update.restart(), app.update.restart()])

    expect(app.asked()).toBe(1)
  })
})
