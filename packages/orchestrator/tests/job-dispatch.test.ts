import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { PipelineError, type SixbErrorContext, WorkflowValidationError } from "@sixb/core"
import { attachSixbErrorReporter, flushSixbErrors } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import {
  type DispatchJob,
  type DispatchOutcome,
  JobDispatch,
  MAX_RETRYING_JOBS,
} from "../src/job-dispatch"

const TARGET = "pipeline:daily"

/** The backoff up to the attempt that reports a job still retrying. */
const BACKOFF_UNTIL_REPORT_MS = 250 + 500 + 1_000 + 2_000 + 4_000 + 8_000 + 29 * 10_000

function job(id: string, dispatch: () => Promise<void>): DispatchJob {
  return { event: { id, type: "schedule.triggered" }, dispatch }
}

function failing(id: string, onAttempt?: () => void): DispatchJob {
  return job(id, async () => {
    onAttempt?.()
    throw new Error(`${id} unavailable`)
  })
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms)
  await flush()
}

describe("JobDispatch", () => {
  const reported: { error: Error; context: SixbErrorContext }[] = []
  const reporter = {}
  const controller = { current: new AbortController() }

  function createDispatch(
    dispatchMany?: (jobs: readonly DispatchJob[]) => Promise<readonly DispatchOutcome[]>
  ): JobDispatch {
    return new JobDispatch({
      projectId: "project",
      target: TARGET,
      reporter,
      signal: controller.current.signal,
      dispatchMany: dispatchMany ?? null,
    })
  }

  beforeEach(() => {
    reported.length = 0
    controller.current = new AbortController()
    attachSixbErrorReporter(
      reporter,
      (error, context) => {
        reported.push({ error, context })
      },
      null
    )
    jest.useFakeTimers()
    spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    controller.current.abort()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  test("sends jobs in order, one at a time", async () => {
    const order: string[] = []
    const dispatch = createDispatch()

    await dispatch.all([
      job("first", async () => {
        order.push("first:start")
        await Promise.resolve()
        order.push("first:end")
      }),
      job("second", async () => {
        order.push("second")
      }),
    ])

    expect(order).toEqual(["first:start", "first:end", "second"])
  })

  // Reproduce: await `retry` in `failed`; the second job waits out every backoff.
  test("a job that fails costs the next one nothing, and retries beside the line", async () => {
    let attempts = 0
    let sent = 0
    const dispatch = createDispatch()

    await dispatch.all([
      failing("bad", () => {
        attempts += 1
      }),
      job("good", async () => {
        sent += 1
      }),
    ])

    expect(sent).toBe(1)
    expect(attempts).toBe(1)

    await advance(249)
    expect(attempts).toBe(1)

    await advance(1)
    expect(attempts).toBe(2)

    await advance(500)
    expect(attempts).toBe(3)
  })

  test("a job that recovers is done, with nothing reported", async () => {
    let attempts = 0
    const { finished } = await createDispatch().all([
      job("flaky", async () => {
        attempts += 1
        if (attempts === 1) throw new Error("once")
      }),
    ])
    await advance(250)

    expect(attempts).toBe(2)
    expect(await finished).toBe(true)

    await flushSixbErrors(reporter)
    expect(reported).toEqual([])
  })

  // Reproduce: return after `REPORT_AFTER_ATTEMPTS` in `retry`, as dropping did; an outage longer
  // than five minutes loses the trigger, and the last attempt below never happens.
  test("an outage retries for as long as it lasts, and is reported once", async () => {
    let healthy = false
    let attempts = 0
    let sent = false

    const { finished } = await createDispatch().all([
      job("occurrence", async () => {
        attempts += 1
        if (!healthy) throw new Error("connection refused")
        sent = true
      }),
    ])

    const backoff = BACKOFF_UNTIL_REPORT_MS + 60 * 60_000
    for (let elapsed = 0; elapsed < backoff; elapsed += 1_000) await advance(1_000)
    await flushSixbErrors(reporter)

    expect(attempts).toBeGreaterThan(36)
    expect(sent).toBe(false)
    expect(reported).toHaveLength(1)
    expect(reported[0]?.context).toMatchObject({
      type: "orchestrator.dispatch.failed",
      projectId: "project",
      eventId: "occurrence",
      eventType: "schedule.triggered",
      target: TARGET,
      attempts: 36,
      dropped: false,
    })

    healthy = true
    await advance(10_000)

    expect(await finished).toBe(true)
    expect(sent).toBe(true)
    await flushSixbErrors(reporter)
    expect(reported).toHaveLength(1)
  })

  // Reproduce: return false from `isPermanentDispatchFailure`; each of these retries forever.
  test.each([
    { name: "a framework error that says so", error: createSixbError("internal.unexpected", "x") },
    { name: "an invalid workflow request", error: new WorkflowValidationError("bad input") },
    { name: "a definition a dispatcher refuses", error: new PipelineError("unknown pipeline") },
  ])("drops at once, and reports, $name", async ({ error }) => {
    let attempts = 0

    const { finished } = await createDispatch().all([
      job("occurrence", async () => {
        attempts += 1
        throw error
      }),
    ])
    await advance(60_000)
    await flushSixbErrors(reporter)

    expect(await finished).toBe(true)
    expect(attempts).toBe(1)
    expect(reported).toHaveLength(1)
    expect(reported[0]?.context).toMatchObject({ attempts: 1, dropped: true })
  })

  test("keeps retrying what the framework calls retryable", async () => {
    let attempts = 0
    const dispatch = createDispatch()

    await dispatch.all([
      job("occurrence", async () => {
        attempts += 1
        throw createSixbError("storage.unavailable", "PostgreSQL is unavailable")
      }),
    ])
    await advance(250)
    await advance(500)

    expect(attempts).toBe(3)
    await flushSixbErrors(reporter)
    expect(reported).toEqual([])
  })

  test("a retry that turns out permanent stops there", async () => {
    let attempts = 0

    const { finished } = await createDispatch().all([
      job("occurrence", async () => {
        attempts += 1
        throw attempts === 1 ? new Error("connection reset") : new WorkflowValidationError("bad")
      }),
    ])
    await advance(250)
    await advance(60_000)
    await flushSixbErrors(reporter)

    expect(await finished).toBe(true)
    expect(attempts).toBe(2)
    expect(reported[0]?.context).toMatchObject({ attempts: 2, dropped: true })
  })

  // Reproduce: end the turn when `within` gives up, in `inTurn`; the next job starts, on a second
  // connection, while the first still holds its own.
  test("a dispatch that hangs counts as a failure, and the next one waits until it really ends", async () => {
    const hung = Promise.withResolvers<void>()
    let sent = 0
    const batch = createDispatch().all([
      job("hung", () => hung.promise),
      job("good", async () => {
        sent += 1
      }),
    ])

    await flush()
    await advance(29_999)
    expect(console.error).not.toHaveBeenCalled()

    await advance(1)
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(sent).toBe(0)

    hung.resolve()
    await flush()
    await batch
    expect(sent).toBe(1)
  })

  /** Jobs that fail once they waited `ms`, as behind a lock, and how many of them ran at once. */
  function waiting(count: number, ms: number) {
    const seen = { attempts: 0, running: 0, most: 0 }
    const jobs = Array.from({ length: count }, (_, index) =>
      job(`waiting-${index}`, async () => {
        seen.attempts += 1
        seen.running += 1
        seen.most = Math.max(seen.most, seen.running)
        await new Promise((resolve) => setTimeout(resolve, ms))
        seen.running -= 1
        throw new Error("canceling statement due to lock timeout")
      })
    )
    return { jobs, seen }
  }

  // Reproduce: dispatch outside `inTurn` in `attempt`; every retry waits on a connection of its own.
  test("a target whose dispatches all hang has one in hand, retries included, and is reported", async () => {
    const { jobs, seen } = waiting(20, 5_000)
    void createDispatch().all(jobs)

    for (let elapsed = 0; elapsed < 6 * 60_000; elapsed += 1_000) await advance(1_000)
    await flushSixbErrors(reporter)

    expect(seen.attempts).toBeGreaterThan(40)
    expect(seen.most).toBe(1)
    expect(reported[0]?.context).toMatchObject({ target: TARGET, dropped: false })
  })

  // Reproduce: let every retry ask for its turn among the dispatches, without `retries`; a job of the
  // line waits behind all of those that are due.
  test("jobs that keep failing cost a new one a single attempt, however many they are", async () => {
    const { jobs } = waiting(20, 5_000)
    const dispatch = createDispatch()
    let sent = 0
    const first = dispatch.all(jobs)
    for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 1_000) await advance(1_000)
    await first

    void dispatch.all([
      job("good", async () => {
        sent += 1
      }),
    ])
    await advance(5_000)
    expect(sent).toBe(1)
  })

  // Reproduce: answer `finished` without the retries in `all`; the batch is done while one waits.
  test("a batch is finished once the last of its retries ended", async () => {
    let attempts = 0
    const dispatch = createDispatch()

    let done: boolean | undefined
    const { finished } = await dispatch.all([
      job("recovers", async () => {
        if (++attempts === 1) throw new Error("connection refused")
      }),
    ])
    void finished.then((ended) => {
      done = ended
    })
    await flush()
    expect(done).toBeUndefined()

    await advance(250)
    expect(done).toBe(true)
  })

  // Reproduce: drop the wait in `failed`; every job of the backlog is read, and retries at once.
  test("past its cap the line waits for a retry to end, so the backlog stays in the log", async () => {
    let healthy = false
    let attempts = 0
    const outage = job("down", async () => {
      attempts += 1
      if (!healthy) throw new Error("connection refused")
    })
    const dispatch = createDispatch()
    let ended = false

    const batch = dispatch
      .all(Array.from({ length: MAX_RETRYING_JOBS + 10 }, () => outage))
      .then(() => {
        ended = true
      })
    for (let turn = 0; turn < MAX_RETRYING_JOBS; turn++) await flush()
    expect(attempts).toBe(MAX_RETRYING_JOBS + 1)

    for (let elapsed = 0; elapsed < 30 * 60_000; elapsed += 10_000) await advance(10_000)
    expect(ended).toBe(false)

    healthy = true
    await advance(10_000)
    await batch
    expect(ended).toBe(true)
  })

  test("a permanent failure retries nothing, so a full line still moves past it", async () => {
    const dispatch = createDispatch()

    await dispatch.all(Array.from({ length: MAX_RETRYING_JOBS }, () => failing("bad")))
    await dispatch.all([
      job("invalid", async () => {
        throw new WorkflowValidationError("bad input")
      }),
    ])

    await flushSixbErrors(reporter)
    expect(reported[0]?.context).toMatchObject({ eventId: "invalid", dropped: true })
  })

  // Reproduce: drop the abort listener in `waitUnlessAborted`; a stop waits behind the backoff of
  // every retry.
  test("stopping releases a line that waits for a retry to end", async () => {
    const dispatch = createDispatch()

    await dispatch.all(Array.from({ length: MAX_RETRYING_JOBS }, () => failing("bad")))
    const batch = dispatch.all([failing("one-too-many")])
    await flush()

    controller.current.abort()
    expect(await (await batch).finished).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

  test("stopping ends the retries at once, and reports nothing", async () => {
    let attempts = 0

    const { finished } = await createDispatch().all([
      failing("bad", () => {
        attempts += 1
      }),
    ])
    expect(jest.getTimerCount()).toBe(1)

    controller.current.abort()
    expect(await finished).toBe(false)
    await advance(60_000)
    await flushSixbErrors(reporter)

    expect(attempts).toBe(1)
    expect(reported).toEqual([])
  })

  // Reproduce: ignore `dispatchMany` in `all`; each job is dispatched alone.
  test("dispatches a target's jobs together when it can, a hundred at most, in order", async () => {
    const batches: string[][] = []
    const alone: string[] = []
    const jobs = Array.from({ length: 201 }, (_, index) =>
      job(`${index}`, async () => void alone.push(`${index}`))
    )

    await createDispatch(async (batch) => {
      batches.push(batch.map(({ event }) => event.id))
      return batch.map(() => null)
    }).all(jobs)

    expect(batches.map((batch) => batch.length)).toEqual([100, 100])
    expect([...batches.flat(), ...alone]).toEqual(jobs.map(({ event }) => event.id))
  })

  // Reproduce: ignore the outcomes `together` gets back; the job that failed is never retried.
  test("retries alone the job of a batch that failed, and the others not at all", async () => {
    const attempts: string[] = []
    const { finished } = await createDispatch(async (batch) =>
      batch.map(({ event }) => (event.id === "bad" ? { error: new Error("unavailable") } : null))
    ).all([
      job("good", async () => void attempts.push("good")),
      job("bad", async () => void attempts.push("bad")),
    ])
    expect(attempts).toEqual([])

    await advance(250)
    expect(attempts).toEqual(["bad"])
    expect(await finished).toBe(true)
  })

  test("drops the job of a batch that can never succeed, and reports it", async () => {
    await createDispatch(async (batch) =>
      batch.map(({ event }) =>
        event.id === "invalid" ? { error: new WorkflowValidationError("bad input") } : null
      )
    ).all([job("valid", async () => {}), job("invalid", async () => {})])

    await flushSixbErrors(reporter)
    expect(reported.map(({ context }) => context)).toEqual([
      expect.objectContaining({ eventId: "invalid", dropped: true }),
    ])
  })

  const rejected = async (): Promise<never> => {
    throw new Error("a run of the batch was queued meanwhile")
  }

  // Reproduce: let a rejected `dispatchMany` propagate out of `together`; the batch's jobs are lost.
  test("dispatches each job alone when the batch fails as a whole", async () => {
    const attempts: string[] = []

    await createDispatch(rejected).all([
      job("a", async () => void attempts.push("a")),
      job("b", async () => void attempts.push("b")),
    ])

    expect(attempts).toEqual(["a", "b"])
  })

  // Reproduce: return from `oneByOne` on a stop without leaving the batch unfinished; the reader's
  // place moves past the job that was never dispatched.
  test("a stop between the jobs of a batch that go alone leaves it unfinished", async () => {
    const attempts: string[] = []

    const { finished } = await createDispatch(rejected).all([
      job("a", async () => {
        attempts.push("a")
        controller.current.abort()
      }),
      job("b", async () => void attempts.push("b")),
    ])

    expect(attempts).toEqual(["a"])
    expect(await finished).toBe(false)
  })

  test("takes nothing more once stopped", async () => {
    let sent = 0
    controller.current.abort()

    const { finished } = await createDispatch().all([
      job("late", async () => {
        sent += 1
      }),
    ])

    expect(sent).toBe(0)
    expect(await finished).toBe(false)
  })
})
