import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { HandBackRunInput, RenewRunInput, TakenRun } from "../src/storage"
import { type HeldRun, type RunClaimStorage, RunClaimWorker } from "../src/workers"

const projectId = "project-1"

interface TestRun {
  readonly id: string
  readonly executionId: string
  readonly attempt: number
  readonly execution?: { readonly token: string; readonly leaseExpiresAt: Date }
}

/** Runs ready one by one, and a record of what the worker asked of its store. */
class TestRuns implements RunClaimStorage<TestRun> {
  readonly handBacks: HandBackRunInput[] = []
  readonly ready: TestRun[]
  renewals = 0
  renew: (input: RenewRunInput) => Promise<boolean> = async () => {
    this.renewals += 1
    return true
  }

  constructor(attempt = 1) {
    this.ready = [testRun("run-1", attempt)]
  }

  async claimNext(): Promise<TakenRun<TestRun> | null> {
    const run = this.ready.shift()
    return run ? { outcome: "started", run } : null
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    this.handBacks.push(input)
    return true
  }
}

function testRun(id: string, attempt = 1): TestRun {
  return {
    id,
    executionId: `exec:${id}`,
    attempt,
    execution: { token: "token-1", leaseExpiresAt: new Date(Date.now() + 60_000) },
  }
}

/** Runs each run until the test settles it, or its signal aborts. */
class TestWorker extends RunClaimWorker<TestRun> {
  held: HeldRun<TestRun> | undefined
  signal: AbortSignal | undefined
  private ending: { resolve(): void; reject(error: Error): void } | undefined

  constructor(
    readonly store: TestRuns,
    concurrency?: number
  ) {
    super({ projectId, runs: store, executions: { getById: async () => null }, concurrency })
  }

  protected executeRun(held: HeldRun<TestRun>, signal: AbortSignal): Promise<void> {
    this.held = held
    this.signal = signal

    return new Promise((resolve, reject) => {
      this.ending = { resolve, reject }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
  }

  finish(): void {
    this.ending?.resolve()
  }

  fail(error: Error): void {
    this.ending?.reject(error)
  }
}

async function waitForTurns(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function startHolding(runs = new TestRuns(), concurrency?: number): Promise<TestWorker> {
  const worker = new TestWorker(runs, concurrency)
  await worker.start()
  await waitForTurns()
  if (!worker.signal) throw new Error("[Test] The worker did not take its run.")
  return worker
}

afterEach(() => {
  jest.useRealTimers()
})

describe("RunClaimWorker", () => {
  // Return early from the renewal loop on `false` without calling `lose` to watch this run on
  // beside the claim that took its run.
  test("aborts a run whose renewal finds another claim holds it, and hands nothing back", async () => {
    jest.useFakeTimers()
    const runs = new TestRuns()
    runs.renew = async () => false
    const worker = await startHolding(runs)

    jest.advanceTimersByTime(20_000)
    await waitForTurns()

    expect(worker.signal?.aborted).toBe(true)
    await worker.stop()
    expect(runs.handBacks).toEqual([])
  })

  // Drop the expiry timer from `keepLease` to watch the run go on, unrenewed, past its lease.
  test("aborts a run it could not renew, before its lease ends", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const runs = new TestRuns()
    runs.renew = () => Promise.reject(new Error("storage unavailable"))

    try {
      const worker = await startHolding(runs)

      jest.advanceTimersByTime(49_999)
      await waitForTurns()
      expect(worker.signal?.aborted).toBe(false)

      jest.advanceTimersByTime(1)
      await waitForTurns()
      expect(worker.signal?.aborted).toBe(true)

      await worker.stop()
      expect(runs.handBacks).toEqual([])
    } finally {
      logged.mockRestore()
    }
  })

  // Measure the expiry from the claim alone, not from each renewal, to watch this abort at 50 s.
  test("keeps a run whose renewals land, long past its first lease", async () => {
    jest.useFakeTimers()
    const runs = new TestRuns()
    const worker = await startHolding(runs)

    for (let renewal = 1; renewal <= 6; renewal += 1) {
      jest.advanceTimersByTime(20_000)
      await waitForTurns()
    }

    expect(runs.renewals).toBe(6)
    expect(worker.signal?.aborted).toBe(false)

    worker.finish()
    await waitForTurns()
    await worker.stop()
    expect(runs.handBacks).toEqual([])
  })

  // Pass `spentAttempt: true` on a stop to watch every deploy use up an attempt of each run.
  test("hands back a run it was stopped in, at no cost and with no delay", async () => {
    const worker = await startHolding()

    await worker.stop()

    expect(worker.store.handBacks).toEqual([
      { projectId, id: "run-1", executionToken: "token-1", spentAttempt: false },
    ])
  })

  // Hand back with no `retryAfterMs` to watch a failing run be taken again at once.
  test.each([
    [1, 1_000],
    [3, 4_000],
    [5, 16_000],
  ])("hands back attempt %i of a run that failed, to wait %i ms", async (attempt, retryAfterMs) => {
    const logged = spyOn(console, "error").mockImplementation(() => {})

    try {
      const worker = await startHolding(new TestRuns(attempt))
      worker.fail(new Error("source unavailable"))
      await waitForTurns()
      await worker.stop()

      expect(worker.store.handBacks).toEqual([
        { projectId, id: "run-1", executionToken: "token-1", spentAttempt: true, retryAfterMs },
      ])
    } finally {
      logged.mockRestore()
    }
  })

  // Drop `wakeUp` from the end of a held run to watch the next run wait out the idle look.
  test("claims again as soon as a run it held ends, without waiting out its idle look", async () => {
    jest.useFakeTimers()
    // A free slot found nothing, and idles.
    const worker = await startHolding(new TestRuns(), 2)

    // The next run becomes ready as the first ends, as the next run of a Sync does.
    worker.store.ready.push(testRun("run-2"))
    worker.finish()
    await waitForTurns()

    expect(worker.held?.run.id).toBe("run-2")

    worker.finish()
    await waitForTurns()
    await worker.stop()
  })

  // Reproduce: await `input.handBack()` in `holdClaim` without `withinLease`; the hand-back left
  // pending keeps its slot, and the worker claims nothing more, nor ever stops.
  test("frees the slot of a run whose hand-back never answers, once its lease has run out", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})

    try {
      const runs = new TestRuns()
      runs.handBack = () => new Promise<boolean>(() => {})
      const worker = await startHolding(runs)
      runs.ready.push(testRun("run-2"))

      worker.fail(new Error("database restarting"))
      for (let second = 0; second < 61; second += 1) {
        jest.advanceTimersByTime(1_000)
        await waitForTurns()
      }
      expect(worker.held?.run.id).toBe("run-2")

      const stopping = worker.stop()
      for (let second = 0; second < 61; second += 1) {
        jest.advanceTimersByTime(1_000)
        await waitForTurns()
      }
      await stopping
    } finally {
      logged.mockRestore()
    }
  })

  // Compare against `maxAttempts + 1` to watch a run get one execution more than it should.
  test.each([
    [5, false],
    [6, true],
  ])("at attempt %i, says the run was given up: %p", async (attempt, givenUp) => {
    const worker = await startHolding(new TestRuns(attempt))

    expect(worker.held?.givenUp !== undefined).toBe(givenUp)

    worker.finish()
    await waitForTurns()
    await worker.stop()
  })
})
