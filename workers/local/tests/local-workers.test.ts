import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWorkerProviderContractSuite } from "@sixb/core/testing"
import type { WorkerRequest } from "@sixb/core/workers"
import { LocalWorkers, type LocalWorkersOptions } from "../src"

const SIXB = [process.execPath, join(import.meta.dir, "fixtures", "sixb.ts")]

// Every LocalWorkers on a machine counts the workers the others recorded: this file's go apart.
process.env.TMPDIR = mkdtempSync(join(tmpdir(), "local-workers-"))

/** The stand-in's arguments for a worker that ends `how`. */
function args(
  how: "run" | "exit" | "crash" | "oom" | "memory" | "grow" | "leave-output-open"
): readonly string[] {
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

  // Count only this provider's own workers to watch two orchestrators take the machine twice.
  test("workers another LocalWorkers on this machine started count against its budget", async () => {
    const first = workers({ maxCpu: 2, maxMemoryGb: 8 })
    const second = new LocalWorkers({ sixb: SIXB, maxCpu: 2, maxMemoryGb: 8 })

    try {
      const running = await first.start(request())
      expect(running).not.toBeNull()
      expect(await second.start(request())).not.toBeNull()
      expect(await second.start(request())).toBeNull()

      await first.close()
      await running?.exited
      expect(await second.start(request())).not.toBeNull()
    } finally {
      await second.close()
    }
  })

  // Spawn before recording, and let a failed record throw, to watch a worker run uncounted and
  // unstopped; remove stale records unguarded to watch one it may not remove stop every start.
  test("records it cannot write or remove keep no worker from starting, or from being counted", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {})
    const tmp = process.env.TMPDIR
    const isolated = mkdtempSync(join(tmpdir(), "local-workers-records-"))

    try {
      // A records folder it may not write in, holding a stale record it may not remove.
      const records = join(isolated, "sixb-workers")
      mkdirSync(records)
      writeFileSync(join(records, "999999.json"), JSON.stringify({ size: "small" }))
      chmodSync(records, 0o555)
      process.env.TMPDIR = isolated

      const local = workers({ maxCpu: 1, maxMemoryGb: 2 })
      const worker = await local.start(request())
      expect(worker).not.toBeNull()
      expect(await local.start(request())).toBeNull()
      expect(warned).toHaveBeenCalledTimes(1)

      await local.close()
      expect(await local.running()).toEqual([])
    } finally {
      chmodSync(join(isolated, "sixb-workers"), 0o755)
      process.env.TMPDIR = tmp
      warned.mockRestore()
    }
  })

  // Pass no cap to watch a worker on a small machine hold itself to more than the machine spares.
  test("tells each worker the memory it may use at most", async () => {
    const out = spyOn(process.stdout, "write").mockImplementation(() => true)

    try {
      const local = workers({ maxCpu: 2, maxMemoryGb: 3 })
      await (await local.start(request({ id: "sync-m", args: args("memory") })))?.exited
      expect(out.mock.calls.flat().join("")).toContain("[sync-m] memory 3072\n")
    } finally {
      out.mockRestore()
    }
  })

  // Removal proof: return early from LocalWorkers.watchMemory; the worker holds its 2.5 GB, the
  // kill is never logged, and the test times out. Linux only, as the watch is.
  test.if(process.platform === "linux")(
    "kills a worker grown a tenth past its memory, though its thread is busy",
    async () => {
      const out = spyOn(process.stdout, "write").mockImplementation(() => true)
      const logged = spyOn(console, "error").mockImplementation(() => {})

      try {
        const local = workers({ maxCpu: 2, maxMemoryGb: 4 })
        const worker = await local.start(request({ id: "sync-g", args: args("grow") }))

        expect(await worker?.exited).toBeNull()
        expect(String(logged.mock.calls[0]?.[0])).toMatch(
          /^\[SixbLocalWorkers\] sync-g: used \d+ MB of its 2048 MB; killing it before the system has to\.$/
        )
        expect(logged.mock.calls).toHaveLength(1)
      } finally {
        out.mockRestore()
        logged.mockRestore()
      }
    }
  )

  // Wait for the worker's output to end before letting it go to watch a process it left behind
  // keep it counted.
  test("a worker leaves the count when it exits, though a process of its own holds its output", async () => {
    const out = spyOn(process.stdout, "write").mockImplementation(() => true)
    const err = spyOn(process.stderr, "write").mockImplementation(() => true)

    try {
      const local = workers()
      const worker = await local.start(request({ args: args("leave-output-open") }))
      const startedAt = Date.now()
      expect(await worker?.exited).toBe(0)
      expect(Date.now() - startedAt).toBeLessThan(2_500)
      expect(await local.running()).toEqual([])
    } finally {
      out.mockRestore()
      err.mockRestore()
    }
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
