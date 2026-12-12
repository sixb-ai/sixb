import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { ClaimedJob, ClaimNextJobInput, JobLeaseInput, RetryJobInput } from "../src/storage"
import { type JobHandler, JobWorker, type JobWorkerConfig, RetryLater } from "../src/workers"

const projectId = "project-1"

type WorkerJobs = JobWorkerConfig["jobs"]

/** Jobs ready one by one, and a record of what the worker asked of its store. */
class TestJobs implements WorkerJobs {
  readonly ready: ClaimedJob[] = []
  readonly claims: ClaimNextJobInput[] = []
  readonly completed: JobLeaseInput[] = []
  readonly retried: RetryJobInput[] = []
  readonly handedBack: JobLeaseInput[] = []
  renew: (input: JobLeaseInput) => Promise<boolean> = async () => true
  complete: (input: JobLeaseInput) => Promise<boolean> = async (input) => {
    this.completed.push(input)
    return true
  }

  constructor(...jobs: ClaimedJob[]) {
    this.ready.push(...jobs)
  }

  async claimNext(input: ClaimNextJobInput): Promise<ClaimedJob | null> {
    this.claims.push(input)
    return this.ready.shift() ?? null
  }

  async retry(input: RetryJobInput): Promise<boolean> {
    this.retried.push(input)
    return true
  }

  async handBack(input: JobLeaseInput): Promise<boolean> {
    this.handedBack.push(input)
    return true
  }
}

function testJob(key: string, attempt = 1, kind = "test.index"): ClaimedJob {
  return {
    projectId,
    kind,
    key,
    payload: { key },
    attempt,
    execution: { token: `token-${key}`, leaseExpiresAt: new Date(Date.now() + 60_000) },
  }
}

function lease(job: ClaimedJob): JobLeaseInput {
  return { projectId, kind: job.kind, key: job.key, executionToken: job.execution.token }
}

/** A handler each test settles by hand, which aborts with its signal. */
class TestHandler {
  readonly running = new Map<
    string,
    { signal: AbortSignal; resolve(): void; reject(e: Error): void }
  >()

  readonly handle: JobHandler["run"] = (job, signal) =>
    new Promise<void>((resolve, reject) => {
      this.running.set(job.key, { signal, resolve, reject })
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })

  get(key: string) {
    const running = this.running.get(key)
    if (!running) throw new Error(`[Test] Job '${key}' is not running.`)
    return running
  }
}

async function waitForTurns(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function startWorker(jobs: TestJobs, handler: TestHandler, slots?: number) {
  const worker = new JobWorker({
    projectId,
    jobs,
    kinds: { "test.index": { run: handler.handle } },
    slots,
  })
  await worker.start()
  await waitForTurns()
  return worker
}

afterEach(() => {
  jest.useRealTimers()
})

describe("JobWorker", () => {
  // Claim with every kind the store knows to watch this worker take a job it has no handler for.
  test("claims only its kinds, and completes a job its handler finished", async () => {
    const job = testJob("a")
    const jobs = new TestJobs(job)
    const handler = new TestHandler()
    const worker = await startWorker(jobs, handler)

    expect(jobs.claims[0]).toEqual({ projectId, kinds: ["test.index"] })
    handler.get("a").resolve()
    await waitForTurns()
    await worker.stop()

    expect(jobs.completed).toEqual([lease(job)])
    expect(jobs.retried).toEqual([])
    expect(jobs.handedBack).toEqual([])
  })

  // Retry from the catch around `complete` too to watch a finished job run a second time.
  test("leaves a job it could not complete to its lease, and retries nothing", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const jobs = new TestJobs(testJob("a"))
    jobs.complete = () => Promise.reject(new Error("storage unavailable"))
    const handler = new TestHandler()

    try {
      const worker = await startWorker(jobs, handler)
      handler.get("a").resolve()
      await waitForTurns()
      await worker.stop()

      expect(jobs.retried).toEqual([])
      expect(jobs.handedBack).toEqual([])
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      logged.mockRestore()
    }
  })

  // Hand back a failed attempt instead of retrying it to watch a failing job run forever.
  test("retries a job its handler failed, with the handler's error", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const job = testJob("a")
    const jobs = new TestJobs(job)
    const handler = new TestHandler()

    try {
      const worker = await startWorker(jobs, handler)
      handler.get("a").reject(new Error("source unavailable"))
      await waitForTurns()
      await worker.stop()

      expect(jobs.retried).toEqual([{ ...lease(job), error: "source unavailable" }])
      expect(jobs.completed).toEqual([])
      expect(jobs.handedBack).toEqual([])
    } finally {
      logged.mockRestore()
    }
  })

  // Drop `delayMs` from the retry to watch a render that failed try again a second later.
  test("retries a job whose handler asked to retry later, after its delay, and logs nothing", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const job = testJob("a")
    const jobs = new TestJobs(job)
    const handler = new TestHandler()

    try {
      const worker = await startWorker(jobs, handler)
      const cause = new Error("sandbox unavailable")
      handler.get("a").reject(new RetryLater(15_000, { cause }))
      await waitForTurns()
      await worker.stop()

      expect(jobs.retried).toEqual([
        { ...lease(job), error: "sandbox unavailable", delayMs: 15_000 },
      ])
      expect(logged).not.toHaveBeenCalled()
    } finally {
      logged.mockRestore()
    }
  })

  // Run the handler for a given-up job, or skip `giveUp`, to watch a job its workers kept losing
  // run a sixth time, or end with no word of why where its kind keeps a status.
  test("gives up a job past its attempts: its kind keeps why, and the job fails", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const job = {
      ...testJob("a", 6),
      givenUp: "Its worker stopped 5 times before it could finish.",
    }
    const jobs = new TestJobs(job)
    const handler = new TestHandler()
    const givenUp: [string, string][] = []
    const worker = new JobWorker({
      projectId,
      jobs,
      kinds: {
        "test.index": {
          run: handler.handle,
          giveUp: async (claimed, reason) => {
            givenUp.push([claimed.key, reason])
          },
        },
      },
    })

    try {
      await worker.start()
      await waitForTurns()
      await worker.stop()

      expect(handler.running.size).toBe(0)
      expect(givenUp).toEqual([["a", job.givenUp]])
      expect(jobs.retried).toEqual([{ ...lease(job), error: job.givenUp }])
      expect(jobs.completed).toEqual([])
    } finally {
      logged.mockRestore()
    }
  })

  // Reproduce: drop the `stopped.aborted` hand-back from `giveUp` to watch a stop fail the job
  // for good while its kind never kept why.
  test("hands back a given-up job when a stop cuts its kind short", async () => {
    const job = { ...testJob("a", 6), givenUp: "Its worker stopped 5 times." }
    const jobs = new TestJobs(job)
    let keeping: AbortSignal | undefined
    const worker = new JobWorker({
      projectId,
      jobs,
      kinds: {
        "test.index": {
          run: new TestHandler().handle,
          giveUp: (_claimed, _reason, signal) =>
            new Promise<void>((_resolve, reject) => {
              keeping = signal
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            }),
        },
      },
    })

    await worker.start()
    await waitForTurns()
    expect(keeping?.aborted).toBe(false)
    await worker.stop()

    expect(jobs.handedBack).toEqual([lease(job)])
    expect(jobs.retried).toEqual([])
  })

  // Retry on a stop to watch every deploy use up an attempt of each job.
  test("hands back a job it was stopped in", async () => {
    const job = testJob("a")
    const jobs = new TestJobs(job)
    const handler = new TestHandler()
    const worker = await startWorker(jobs, handler)

    await worker.stop()

    expect(handler.get("a").signal.aborted).toBe(true)
    expect(jobs.handedBack).toEqual([lease(job)])
    expect(jobs.retried).toEqual([])
  })

  // Release a job whose lease was lost to watch this worker retry a job another claim now holds.
  test("aborts a job whose renewal finds another claim holds it, and lets go of nothing", async () => {
    jest.useFakeTimers()
    const jobs = new TestJobs(testJob("a"))
    jobs.renew = async () => false
    const handler = new TestHandler()
    const worker = await startWorker(jobs, handler)

    jest.advanceTimersByTime(20_000)
    await waitForTurns()

    expect(handler.get("a").signal.aborted).toBe(true)
    await worker.stop()
    expect(jobs.retried).toEqual([])
    expect(jobs.handedBack).toEqual([])
    expect(jobs.completed).toEqual([])
  })

  // Claim one job at a time whatever `slots` says to watch the second job wait for the first.
  test("runs as many jobs at once as it has slots", async () => {
    jest.useFakeTimers()
    const jobs = new TestJobs(testJob("a"), testJob("b"), testJob("c"))
    const handler = new TestHandler()
    const worker = await startWorker(jobs, handler, 2)

    expect([...handler.running.keys()]).toEqual(["a", "b"])

    handler.get("a").resolve()
    await waitForTurns()
    expect([...handler.running.keys()]).toEqual(["a", "b", "c"])

    handler.get("b").resolve()
    handler.get("c").resolve()
    await waitForTurns()
    await worker.stop()
    expect(jobs.completed.map((job) => job.key)).toEqual(["a", "b", "c"])
  })

  test("needs a handler for at least one kind", () => {
    expect(() => new JobWorker({ projectId, jobs: new TestJobs(), kinds: {} })).toThrow(
      "at least one kind"
    )
  })

  // Read `signal.aborted` alone in `hold` to watch a job that filled its worker handed back at no
  // cost, to fill the next one; return nothing from `run` to watch the worker restart instead.
  test("over its memory, it retries what it holds, spending the attempt, and finishes", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const rss = { value: 100 * 1024 ** 2 }
    const jobs = new TestJobs(testJob("a"))
    const handler = new TestHandler()
    const worker = new JobWorker({
      projectId,
      jobs,
      kinds: { "test.index": { run: handler.handle } },
      budget: { size: "small", memoryBytes: 1024 ** 3, rss: () => rss.value, idleExitMs: 30_000 },
    })

    try {
      await worker.start()
      await waitForTurns()
      expect(jobs.claims[0]).toEqual({ projectId, kinds: ["test.index"] })

      rss.value = 2 * 1024 ** 3
      jest.advanceTimersByTime(1_000)
      await waitForTurns()

      expect(jobs.retried).toMatchObject([{ key: "a" }])
      expect(jobs.handedBack).toEqual([])
      await worker.wait()
    } finally {
      await worker.stop()
      logged.mockRestore()
    }
  })
})
