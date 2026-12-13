import { describe, expect, test } from "bun:test"
import {
  configureWorkerProcessEnv,
  parseDurationMs,
  resolveUnifiedWorkerOptions,
} from "../src/lib/worker-options"

describe("unified worker CLI options", () => {
  test("defaults to --class all with realtime=8 and compute=1", () => {
    expect(resolveUnifiedWorkerOptions({})).toEqual({
      workerClass: "all",
      kinds: undefined,
      sizes: undefined,
      realtimeConcurrency: 8,
      computeConcurrency: 1,
      idleTimeoutMs: undefined,
      maxJobs: undefined,
    })
  })

  test("accepts scalar --concurrency only when one class is active", () => {
    expect(() => resolveUnifiedWorkerOptions({ concurrency: "4" })).toThrow("ambiguous")
    expect(() => resolveUnifiedWorkerOptions({ kinds: "agent,sync", concurrency: "4" })).toThrow(
      "ambiguous"
    )

    expect(resolveUnifiedWorkerOptions({ workerClass: "compute", concurrency: "3" })).toMatchObject(
      { computeConcurrency: 3 }
    )
    expect(resolveUnifiedWorkerOptions({ kinds: "sync,pipeline", concurrency: "2" })).toMatchObject(
      { computeConcurrency: 2 }
    )
    expect(
      resolveUnifiedWorkerOptions({ workerClass: "realtime", concurrency: "12" })
    ).toMatchObject({ realtimeConcurrency: 12 })
  })

  test("rejects --kinds outside the requested --class", () => {
    expect(() => resolveUnifiedWorkerOptions({ workerClass: "realtime", kinds: "sync" })).toThrow(
      "do not belong to --class realtime"
    )
  })

  test("parses durations cleanly", () => {
    expect(parseDurationMs("500ms", "--idle-timeout")).toBe(500)
    expect(parseDurationMs("60s", "--idle-timeout")).toBe(60_000)
    expect(parseDurationMs("5m", "--idle-timeout")).toBe(300_000)
    expect(parseDurationMs("1h", "--idle-timeout")).toBe(3_600_000)
    expect(() => parseDurationMs("0s", "--idle-timeout")).toThrow("greater than zero")
    expect(() => parseDurationMs("soon", "--idle-timeout")).toThrow("Invalid --idle-timeout")
  })

  test("sets default DuckDB and PG pool env vars without overriding explicit values", () => {
    const computeEnv: Record<string, string | undefined> = {}
    configureWorkerProcessEnv(
      resolveUnifiedWorkerOptions({ workerClass: "compute", size: "large", concurrency: "1" }),
      computeEnv
    )
    expect(computeEnv).toEqual({
      SIXB_WORKER_SIZE: "large",
      SIXB_WORKER_DUCKDB_DEDICATED: "1",
      SIXB_PG_POOL_MAX: "4",
    })

    const allEnv: Record<string, string | undefined> = { SIXB_PG_POOL_MAX: "9" }
    configureWorkerProcessEnv(resolveUnifiedWorkerOptions({ size: "small,medium" }), allEnv)
    expect(allEnv).toEqual({ SIXB_PG_POOL_MAX: "9" })
  })
})
