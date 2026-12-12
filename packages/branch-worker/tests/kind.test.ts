import { afterEach, expect, jest, test } from "bun:test"
import type { SixbHostView } from "@sixb/core"
import {
  OnDemandWorkers,
  type RunningWorker,
  type StartedWorker,
  type WorkerProvider,
  type WorkerRequest,
} from "@sixb/core/internal/workers"
import type { HostedBranchRecord } from "@sixb/core/storage"
import { branchWorkerKind } from "../src/kind"

afterEach(() => {
  jest.useRealTimers()
})

/** `setImmediate` stays real under Bun's fake timers, so this drains every pending microtask. */
async function flush(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** One look's wait at a time: a look reads the clock only once the timers have run. */
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    jest.advanceTimersByTime(Math.min(left, 1_000))
    await flush()
  }
}

/** Runs every worker it is asked for, until the test exits them. */
class FakeProvider implements WorkerProvider {
  readonly requests: WorkerRequest[] = []
  private readonly workers = new Map<string, RunningWorker>()
  private readonly exits = new Map<string, (code: number | null) => void>()

  cannotRun(): string | null {
    return null
  }

  async start(request: WorkerRequest): Promise<StartedWorker> {
    this.requests.push(request)
    const worker = { id: request.id, kind: request.kind, size: request.size, startedAt: new Date() }
    this.workers.set(worker.id, worker)
    const exited = new Promise<number | null>((resolve) => this.exits.set(worker.id, resolve))
    return { ...worker, exited }
  }

  async running(): Promise<readonly RunningWorker[]> {
    return [...this.workers.values()]
  }

  async retire(): Promise<void> {}

  async close(): Promise<void> {}

  exitAll(code: number | null): void {
    for (const [id] of this.workers) {
      this.workers.delete(id)
      this.exits.get(id)?.(code)
    }
  }
}

// Reproduce: ask for a worker with no branch (drop the `branches.length === 0` case from
// `branchWorkerKind.ready`), and every project that can branch holds one idle; count the running
// worker as work it left (`waited: 1`), and another starts at each look.
test("the orchestrator runs one branch worker while the project has a branch", async () => {
  jest.useFakeTimers()
  const branches: Pick<HostedBranchRecord, "createdAt">[] = []
  const host = {
    id: "shop",
    storage: { hostedBranches: { list: async () => branches } },
  } as unknown as SixbHostView
  const provider = new FakeProvider()
  const pass = new OnDemandWorkers({
    host,
    kinds: [branchWorkerKind],
    provider,
    args: (kind, size) => ["worker", kind, "--size", size],
  })
  void pass.start()

  await flush()
  expect(provider.requests).toEqual([])

  branches.push({ createdAt: new Date() })
  await advance(2_000)
  expect(provider.requests.map((request) => request.args)).toEqual([
    ["worker", "branches", "--size", "small"],
  ])

  // Starting, then running past its start: one holds every branch.
  await advance(14_000)
  expect(provider.requests).toHaveLength(1)

  provider.exitAll(0)
  await advance(2_000)
  expect(provider.requests).toHaveLength(2)

  await pass.stop()
})
