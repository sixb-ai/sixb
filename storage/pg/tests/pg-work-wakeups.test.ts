import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { WorkTopic, WorkWatch } from "@sixb/core/storage"
import { PgNotifications } from "../src/notifications"
import type { SQL } from "../src/pg-client"
import { PgWorkWakeups } from "../src/work-wakeups"

const SCHEMA = "sixb"

async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

/**
 * What the wake-ups use of the driver. A pooler in transaction mode accepts `LISTEN` on whichever
 * server connection it picks, and nothing notified ever reaches the client: `delivers` is false.
 */
class FakeSql {
  delivers = true
  refusals = 0
  listening = 0
  probes = 0
  private heard: ((payload: string) => void) | undefined

  readonly client = Object.assign(
    async (_strings: TemplateStringsArray, _channel: string, payload: string) => {
      this.probes += 1
      this.notify(payload)
    },
    {
      listen: async (
        _channel: string,
        onNotify: (payload: string) => void,
        onListen: () => void
      ) => {
        await Promise.resolve()
        if (this.refusals > 0) {
          this.refusals -= 1
          throw new Error("too many connections")
        }

        this.listening += 1
        this.heard = onNotify
        onListen()
        return {
          unlisten: async () => {
            this.listening -= 1
          },
        }
      },
      unsafe: async () => [{ ms: null }],
    }
  ) as unknown as SQL

  notify(payload: string): void {
    if (this.delivers) this.heard?.(payload)
  }
}

describe("PgWorkWakeups", () => {
  let sql: FakeSql
  let notifications: PgNotifications
  let wakeups: PgWorkWakeups
  let woken: string[]
  const warn = spyOn(console, "warn")
  const error = spyOn(console, "error")

  beforeEach(() => {
    jest.useFakeTimers()
    warn.mockReset()
    error.mockReset()
    sql = new FakeSql()
    notifications = new PgNotifications(sql.client, SCHEMA)
    wakeups = new PgWorkWakeups(sql.client, notifications)
    woken = []
  })

  afterEach(() => {
    notifications.close()
    jest.useRealTimers()
  })

  const watch = (topic: WorkTopic): WorkWatch =>
    wakeups.watch({ projectId: "inbox", topics: [topic], onReady: () => woken.push(topic) })

  // Reproduce: set `hearing` as soon as `LISTEN` succeeds. Behind PgBouncer in transaction mode,
  // workers would then wait five seconds for wake-ups that never come, and nothing would say so.
  test("a connection that delivers nothing keeps workers looking every second, and says so once", async () => {
    sql.delivers = false
    const watching = watch("sync")
    await flush()

    expect(await watching.nextReadyMs()).toBe(0)
    expect(warn).not.toHaveBeenCalled()

    for (let tries = 0; tries < 3; tries += 1) {
      jest.advanceTimersByTime(10_000)
      await flush()
    }

    expect(await watching.nextReadyMs()).toBe(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain("PgBouncer in transaction mode")

    // The pooler was moved to session mode: the next notification it sends itself comes back.
    sql.delivers = true
    jest.advanceTimersByTime(10_000)
    await flush()
    expect(woken).toEqual(["sync"])
    expect(await watching.nextReadyMs()).toBeNull()
  })

  test("wakes every watcher once it hears, then those of each topic of its own schema", async () => {
    watch("sync")
    watch("pipeline")
    await flush()
    expect(woken).toEqual(["sync", "pipeline"])

    woken = []
    for (const payload of [
      JSON.stringify(["another_schema", "sync"]),
      "not json",
      JSON.stringify([SCHEMA, "pipeline"]),
    ]) {
      sql.notify(payload)
    }
    expect(woken).toEqual(["pipeline"])
  })

  test("a listener that cannot connect tries again, and workers look every second meanwhile", async () => {
    sql.refusals = 1
    const watching = watch("sync")
    await flush()

    expect(await watching.nextReadyMs()).toBe(0)
    expect(error).toHaveBeenCalledTimes(1)

    jest.advanceTimersByTime(5_000)
    await flush()
    expect(await watching.nextReadyMs()).toBeNull()
  })

  test("watchers share one connection, closed with the last of them", async () => {
    const watches = [watch("sync"), watch("pipeline")]
    await flush()
    expect(sql.listening).toBe(1)

    watches[0]?.stop()
    await flush()
    expect(sql.listening).toBe(1)

    watches[1]?.stop()
    await flush()
    expect(sql.listening).toBe(0)
  })
})
