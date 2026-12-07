import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { runWorkerProviderContractSuite } from "@sixb/core/testing"
import type { WorkerRequest } from "@sixb/core/workers"
import { LocalWorkers, type LocalWorkersOptions } from "../src"

const SIXB = [process.execPath, join(import.meta.dir, "fixtures", "sixb.ts")]

/** The stand-in's arguments for a worker that ends `how`. */
function args(how: "run" | "exit" | "crash" | "oom"): readonly string[] {
  return ["worker", "sync", "--size", "small", how]
}

runWorkerProviderContractSuite("LocalWorkers", {
  createProvider: () => new LocalWorkers({ maxCpu: 2, maxMemoryGb: 4, sixb: SIXB }),
  untilStopped: args("run"),
  exitsAtOnce: args("exit"),
  failsAtOnce: args("crash"),
  room: 2,
  tooLarge: "medium",
})

describe("LocalWorkers", () => {
  let provider: LocalWorkers | null = null

  afterEach(async () => {
    await provider?.close()
    provider = null
  })

  function workers(options: LocalWorkersOptions = {}): LocalWorkers {
    provider = new LocalWorkers({ sixb: SIXB, ...options })
    return provider
  }

  let requests = 0
  function request(overrides: Partial<WorkerRequest> = {}): WorkerRequest {
    requests += 1
    return { id: `sync-${requests}`, kind: "sync", size: "small", args: args("run"), ...overrides }
  }

  async function exited(id: string): Promise<void> {
    while ((await provider?.running())?.some((worker) => worker.id === id)) await Bun.sleep(20)
  }

  // Count only the memory, or only the CPUs, to watch a worker start past the other.
  test("starts a worker while its size's CPU and memory fit beside the running ones", async () => {
    const local = workers({ maxCpu: 3, maxMemoryGb: 9 })

    expect(await local.start(request())).not.toBeNull()
    // A medium needs 2 CPU and 8 GB: the CPUs fit, the memory does not.
    expect(await local.start(request({ size: "medium" }))).toBeNull()
    expect(await local.start(request())).not.toBeNull()
    expect(await local.start(request())).not.toBeNull()
    // Three CPUs are taken.
    expect(await local.start(request())).toBeNull()
  })

  test("cannotRun names what a size needs and what it has", () => {
    const local = workers({ maxCpu: 2, maxMemoryGb: 8 })

    expect(local.cannotRun("medium")).toBeNull()
    expect(local.cannotRun("large")).toBe(
      "a large worker needs 4 CPU and 16 GB, and LocalWorkers has 2 CPU and 8 GB in all. Raise " +
        "maxCpu and maxMemoryGb, or ask for a smaller size."
    )
  })

  test("refuses a budget that is not a positive number", () => {
    expect(() => new LocalWorkers({ maxCpu: 0 })).toThrow(
      "[SixbLocalWorkers] maxCpu is 0. Use a positive number."
    )
  })

  // Write the output through unprefixed to watch two workers' lines become impossible to tell apart.
  test("a worker's output joins the orchestrator's, each line behind its id", async () => {
    const out = spyOn(process.stdout, "write").mockImplementation(() => true)
    const err = spyOn(process.stderr, "write").mockImplementation(() => true)

    try {
      const local = workers()
      await local.start(request({ id: "sync-8f2a" }))
      // Asked to stop once it listens for the ask, as a worker does once it runs.
      while (!err.mock.calls.flat().join("").includes("stderr")) await Bun.sleep(20)
      await local.close()

      expect(out.mock.calls.flat().join("")).toBe(
        "[sync-8f2a] started worker sync --size small run\n[sync-8f2a] draining\n"
      )
      expect(err.mock.calls.flat().join("")).toBe("[sync-8f2a] a line on stderr\n")
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
  })

  // Report every exit alike to watch an out-of-memory kill read as a crash.
  test.each([
    ["exit", null],
    ["crash", "[SixbLocalWorkers] sync-x: exited with code 3."],
    ["oom", "[SixbLocalWorkers] sync-x: killed, likely out of memory."],
  ] as const)("a worker that ends with %s is reported as %p", async (how, report) => {
    const out = spyOn(process.stdout, "write").mockImplementation(() => true)
    const err = spyOn(process.stderr, "write").mockImplementation(() => true)
    const logged = spyOn(console, "error").mockImplementation(() => {})

    try {
      const local = workers()
      await local.start(request({ id: "sync-x", args: args(how) }))
      await exited("sync-x")

      expect(logged.mock.calls.map(([message]) => message)).toEqual(report ? [report] : [])
    } finally {
      out.mockRestore()
      err.mockRestore()
      logged.mockRestore()
    }
  })
})
