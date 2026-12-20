import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { PipelineError, type SixbErrorContext, WorkflowValidationError } from "@sixb/core"
import { attachSixbErrorReporter, flushSixbErrors } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import {
  type DispatchBatch,
  type DispatchJob,
  type DispatchOutcome,
  JobDispatch,
  MAX_HELD_JOBS,
} from "../src/job-dispatch"

/** The backoff up to the attempt that reports a job still retrying. */
const BACKOFF_UNTIL_REPORT_MS = 250 + 500 + 1_000 + 2_000 + 4_000 + 8_000 + 29 * 10_000

function job(target: string, dispatch: () => Promise<void>): DispatchJob {
  return { event: { id: `event:${target}`, type: "schedule.triggered" }, target, dispatch }
}

function failing(target: string, onAttempt?: () => void): DispatchJob {
  return job(target, async () => {
    onAttempt?.()
    throw new Error(`${target} unavailable`)
  })
}

/** A batch whose admission the test decides, and that records each one it is asked for. */
class TestBatch implements DispatchBatch {
  readonly admitted: string[][] = []

  constructor(
    private readonly decide: (jobs: readonly DispatchJob[]) => readonly DispatchOutcome[]
  ) {}

  async admit(jobs: readonly DispatchJob[]): Promise<readonly DispatchOutcome[]> {
    this.admitted.push(jobs.map((job) => job.target))
    return this.decide(jobs)
  }
}

function batched(batch: DispatchBatch, target: string, dispatch: () => Promise<void>): DispatchJob {
  return { ...job(target, dispatch), batch }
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

  function createDispatch(): JobDispatch {
    return new JobDispatch({
      projectId: "project",
      reporter,
      signal: controller.current.signal,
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

  // Reproduce: await `retry` in `one`; the second job waits out every backoff.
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
    const dispatch = createDispatch()

    await dispatch.all([
      job("flaky", async () => {
        attempts += 1
        if (attempts === 1) throw new Error("once")
      }),
    ])
    await advance(250)

    expect(attempts).toBe(2)
    await dispatch.drain()

    await flushSixbErrors(reporter)
    expect(reported).toEqual([])
  })

  // Reproduce: return after `REPORT_AFTER_ATTEMPTS` in `retry`, as dropping did; an outage longer
  // than five minutes loses the trigger, and the last attempt below never happens.
  test("an outage retries for as long as it lasts, and is reported once", async () => {
    let healthy = false
    let attempts = 0
    let sent = false
    const dispatch = createDispatch()

    await dispatch.all([
      job("pipeline:daily", async () => {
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
      eventId: "event:pipeline:daily",
      eventType: "schedule.triggered",
      target: "pipeline:daily",
      attempts: 36,
      dropped: false,
    })

    healthy = true
    await advance(10_000)
    await dispatch.drain()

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
    const dispatch = createDispatch()

    await dispatch.all([
      job("workflow:notify", async () => {
        attempts += 1
        throw error
      }),
    ])
    await advance(60_000)
    await dispatch.drain()
    await flushSixbErrors(reporter)

    expect(attempts).toBe(1)
    expect(reported).toHaveLength(1)
    expect(reported[0]?.context).toMatchObject({ attempts: 1, dropped: true })
  })

  test("keeps retrying what the framework calls retryable", async () => {
    let attempts = 0
    const dispatch = createDispatch()

    await dispatch.all([
      job("sync:orders", async () => {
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
    const dispatch = createDispatch()

    await dispatch.all([
      job("workflow:notify", async () => {
        attempts += 1
        throw attempts === 1 ? new Error("connection reset") : new WorkflowValidationError("bad")
      }),
    ])
    await advance(250)
    await advance(60_000)
    await dispatch.drain()
    await flushSixbErrors(reporter)

    expect(attempts).toBe(2)
    expect(reported[0]?.context).toMatchObject({ attempts: 2, dropped: true })
  })

  // Reproduce: remove the race with `timedOut` in `attempt`; the batch never ends.
  test("a dispatch that hangs counts as a failure, and lets the line move", async () => {
    let attempts = 0
    let sent = 0
    const dispatch = createDispatch()

    const batch = dispatch.all([
      job("hung", () => {
        attempts += 1
        return new Promise(() => {})
      }),
      job("good", async () => {
        sent += 1
      }),
    ])

    await advance(29_999)
    expect(sent).toBe(0)

    await advance(1)
    await batch
    expect(sent).toBe(1)

    await advance(250)
    expect(attempts).toBe(2)
  })

  // Reproduce: retry every job of a target at once in `hold`; 70 attempts follow the first backoff.
  test("a target whose jobs all fail retries 64 of them at a time, and holds up no other", async () => {
    let attempts = 0
    let sent = 0
    const dispatch = createDispatch()

    const bad = Array.from({ length: 70 }, () => failing("bad", () => attempts++))
    const { finished } = await dispatch.all([
      ...bad,
      job("good", async () => {
        sent += 1
      }),
    ])
    expect({ attempts, sent }).toEqual({ attempts: 70, sent: 1 })

    await advance(250)
    expect(attempts).toBe(70 + 64)

    controller.current.abort()
    expect(await finished).toBe(false)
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

  // Reproduce: drop the `while` in `failed`; the batch ends with every failed job in memory.
  test("past its cap the line waits, so the backlog stays in the log", async () => {
    let healthy = false
    const dispatch = createDispatch()
    const outage = (target: string) =>
      job(target, async () => {
        if (!healthy) throw new Error("connection refused")
      })
    let ended = false

    await dispatch.all(Array.from({ length: MAX_HELD_JOBS }, () => outage("down")))
    const batch = dispatch.all([outage("one-too-many")]).then(() => {
      ended = true
    })
    for (let elapsed = 0; elapsed < 30 * 60_000; elapsed += 10_000) await advance(10_000)
    expect(ended).toBe(false)

    healthy = true
    await advance(10_000)
    await batch

    expect(ended).toBe(true)
  })

  test("a permanent failure takes no slot, so a full line still moves past it", async () => {
    const dispatch = createDispatch()

    await dispatch.all(Array.from({ length: MAX_HELD_JOBS }, () => failing("bad")))
    await dispatch.all([
      job("invalid", async () => {
        throw new WorkflowValidationError("bad input")
      }),
    ])

    await flushSixbErrors(reporter)
    expect(reported[0]?.context).toMatchObject({ target: "invalid", dropped: true })
  })

  // Reproduce: drop the abort listener in `sleep`; a stop waits behind the backoff of every retry.
  test("stopping releases a line that waits for a slot", async () => {
    const dispatch = createDispatch()

    await dispatch.all(Array.from({ length: MAX_HELD_JOBS }, () => failing("bad")))
    const batch = dispatch.all([failing("one-too-many")])
    await flush()

    controller.current.abort()
    await batch
    await dispatch.drain()

    expect(jest.getTimerCount()).toBe(0)
  })

  test("stopping ends the retries at once, and reports nothing", async () => {
    let attempts = 0
    const dispatch = createDispatch()

    await dispatch.all([
      failing("bad", () => {
        attempts += 1
      }),
    ])
    expect(jest.getTimerCount()).toBe(1)

    controller.current.abort()
    await dispatch.drain()
    await advance(60_000)
    await flushSixbErrors(reporter)

    expect(attempts).toBe(1)
    expect(reported).toEqual([])
  })

  // Reproduce: dispatch every job with `one` in `all`, ignoring its batch; nothing is admitted
  // together, and each batched job is dispatched alone.
  test("admits the jobs of a batch together, where the first of them stands in line", async () => {
    const order: string[] = []
    const batch = new TestBatch((jobs) => {
      order.push(`batch:${jobs.map((each) => each.target).join("+")}`)
      return jobs.map(() => null)
    })
    const alone = (target: string) => job(target, async () => void order.push(target))
    const never = async () => {
      order.push("dispatched alone")
    }

    await createDispatch().all([
      alone("first"),
      batched(batch, "a", never),
      alone("second"),
      batched(batch, "b", never),
    ])

    expect(order).toEqual(["first", "batch:a+b", "second"])
  })

  // Reproduce: ignore the outcomes `together` gets back; the job that failed is never retried.
  test("retries alone the job of a batch that failed, and the others not at all", async () => {
    const attempts: string[] = []
    const batch = new TestBatch((jobs) =>
      jobs.map((each) => (each.target === "bad" ? { error: new Error("unavailable") } : null))
    )
    const dispatch = createDispatch()

    await dispatch.all([
      batched(batch, "good", async () => void attempts.push("good")),
      batched(batch, "bad", async () => void attempts.push("bad")),
    ])
    expect(attempts).toEqual([])

    await advance(250)
    expect(attempts).toEqual(["bad"])
    await dispatch.drain()
  })

  test("drops the job of a batch that can never succeed, and reports it", async () => {
    const batch = new TestBatch((jobs) =>
      jobs.map((each) =>
        each.target === "invalid" ? { error: new WorkflowValidationError("bad input") } : null
      )
    )

    await createDispatch().all([
      batched(batch, "valid", async () => {}),
      batched(batch, "invalid", async () => {}),
    ])

    await flushSixbErrors(reporter)
    expect(reported.map(({ context }) => context)).toEqual([
      expect.objectContaining({ target: "invalid", dropped: true }),
    ])
  })

  // Reproduce: let a rejected `admit` propagate out of `together`; the batch's jobs are lost.
  test("dispatches each job alone when the batch fails as a whole", async () => {
    const attempts: string[] = []
    const batch: DispatchBatch = {
      admit: async () => {
        throw new Error("a run of the batch was queued meanwhile")
      },
    }

    await createDispatch().all([
      batched(batch, "a", async () => void attempts.push("a")),
      batched(batch, "b", async () => void attempts.push("b")),
    ])

    expect(attempts).toEqual(["a", "b"])
  })

  test("takes nothing more once stopped", async () => {
    let sent = 0
    const dispatch = createDispatch()
    controller.current.abort()

    await dispatch.all([
      job("late", async () => {
        sent += 1
      }),
    ])

    expect(sent).toBe(0)
  })
})
