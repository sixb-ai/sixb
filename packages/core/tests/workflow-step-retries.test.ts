import { describe, expect, test } from "bun:test"
import {
  ActionRunFailedError,
  defineWorkflow,
  defineWorkflowStep,
  WorkflowDefinitionError,
  WorkflowStepError,
} from "../src"
import { createSixbError } from "../src/errors/internal"
import {
  isRetryableStepError,
  resolveStepRetryPolicy,
  STEP_RETRY_DEFAULTS,
  stepRetryDelayMs,
} from "../src/workflows"

const echo = (id: string, options?: Parameters<typeof defineWorkflowStep>[1]) =>
  defineWorkflowStep(id, options)
    .input({})
    .output({})
    .run(() => ({}))

function failedActionRun(code: "action.timeout" | "action.read_conflict", retryable: boolean) {
  return new ActionRunFailedError({
    runId: "classify-thread:run-1:action:2",
    actionId: "record-invoice",
    subject: { kind: "none" },
    error: {
      code,
      message: "The Action failed.",
      retryable,
      at: "2026-11-29T09:00:00.000Z",
      details: {
        actionId: "record-invoice",
        runId: "classify-thread:run-1:action:2",
        phase: "writeback",
      },
    },
    finishedAt: "2026-11-29T09:00:30.000Z",
  })
}

describe("a step's retry policy", () => {
  test("is 3 attempts, 2 s then ×4, at most 5 minutes, unless the step says otherwise", () => {
    expect(resolveStepRetryPolicy(echo("classify"))).toEqual({
      attempts: 3,
      backoffMs: 2_000,
      maxBackoffMs: 300_000,
    })
    expect(resolveStepRetryPolicy(echo("classify", { retry: { attempts: 5 } }))).toEqual({
      ...STEP_RETRY_DEFAULTS,
      attempts: 5,
    })
  })

  test("waits 2 s, 8 s, 32 s, 128 s, then 5 minutes at most, before each next attempt", () => {
    const longest = () => 1
    const nominal = [1, 2, 3, 4, 5, 6].map((failed) =>
      stepRetryDelayMs(STEP_RETRY_DEFAULTS, failed, longest)
    )

    expect(nominal).toEqual([2_000, 8_000, 32_000, 128_000, 300_000, 300_000])
  })

  test("takes off up to half of each wait at random, so failures together do not retry together", () => {
    const shortest = () => 0

    expect(stepRetryDelayMs(STEP_RETRY_DEFAULTS, 1, shortest)).toBe(1_000)
    expect(stepRetryDelayMs(STEP_RETRY_DEFAULTS, 2, shortest)).toBe(4_000)
    expect(stepRetryDelayMs(STEP_RETRY_DEFAULTS, 9, shortest)).toBe(150_000)

    for (let sample = 0; sample < 200; sample++) {
      const delay = stepRetryDelayMs(STEP_RETRY_DEFAULTS, 2)
      expect(delay).toBeGreaterThanOrEqual(4_000)
      expect(delay).toBeLessThanOrEqual(8_000)
    }
  })

  // Drop the `max` bound of `assertPositiveMs` to watch the 2^31 ms timeout and the backoff past any
  // valid date pass.
  test("is checked when the step is defined", () => {
    const invalid = [
      { retry: { attempts: 0 } },
      { retry: { attempts: 1.5 } },
      { retry: { attempts: 101 } },
      { retry: { backoffMs: -1 } },
      { retry: { backoffMs: 5_000, maxBackoffMs: 1_000 } },
      { timeoutMs: 0 },
      { timeoutMs: "2m" },
      // Past the longest timer the runtime keeps, which would fire at once.
      { timeoutMs: 2 ** 31 },
      // Past any valid wake date.
      { retry: { maxBackoffMs: 9_000_000_000_000_000 } },
    ]

    for (const options of invalid) {
      expect(() => echo("classify", options as never)).toThrow(WorkflowDefinitionError)
    }
    expect(echo("classify", { timeoutMs: 2_147_483_647 })).toMatchObject({ timeoutMs: 2 ** 31 - 1 })
    expect(echo("classify", { retry: { attempts: 1 }, timeoutMs: 120_000 })).toMatchObject({
      retry: { attempts: 1 },
      timeoutMs: 120_000,
    })
    expect(echo("classify")).not.toHaveProperty("retry")
  })
})

describe("which step errors are retried", () => {
  test("any error, unless something in its causes says another attempt cannot help", () => {
    expect(isRetryableStepError(new Error("socket hang up"))).toBe(true)
    expect(isRetryableStepError(createSixbError("storage.unavailable", "Storage blipped."))).toBe(
      true
    )
    expect(isRetryableStepError("a thrown string")).toBe(true)
  })

  test("not a Sixb error whose code is non-retryable, however deep in the causes", () => {
    const refused = createSixbError("branch.refused", "Connectors are refused on a branch.")

    expect(isRetryableStepError(refused)).toBe(false)
    expect(
      isRetryableStepError(
        new Error("sync failed", { cause: new Error("send", { cause: refused }) })
      )
    ).toBe(false)
  })

  // Remove the ActionRunFailedError line of `isRetryableStepError` to watch the first expect fail.
  test("not a failed action run whose failure may have landed, such as an action.timeout", () => {
    const timedOut = failedActionRun("action.timeout", false)

    expect(isRetryableStepError(new Error("record failed", { cause: timedOut }))).toBe(false)
    expect(isRetryableStepError(failedActionRun("action.read_conflict", true))).toBe(true)
  })

  test("as a WorkflowStepError says, its first one deciding", () => {
    const refused = createSixbError("connector.provider_failed", "The provider answered 429.")

    expect(isRetryableStepError(new WorkflowStepError("bad input", { retryable: false }))).toBe(
      false
    )
    expect(
      isRetryableStepError(
        new WorkflowStepError("rate limited", { retryable: true, cause: refused })
      )
    ).toBe(true)
    expect(isRetryableStepError(new WorkflowStepError("unsure", { cause: refused }))).toBe(false)
    expect(() => new WorkflowStepError("x", { retryable: "no" as never })).toThrow(TypeError)
  })
})

describe(".sleep()", () => {
  test("adds a sleep node named by its place among the sleeps", () => {
    const until = () => ({ until: "2026-11-30T14:00:00.000Z" })
    const workflow = defineWorkflow("send-digest")
      .input({})
      .sleep(5 * 60_000)
      .then(echo("collect"))
      .sleep(until)

    expect(workflow.nodes.map(({ type, id, key }) => ({ type, id, key }))).toEqual([
      { type: "sleep", id: "sleep", key: "sleep" },
      { type: "step", id: "collect", key: "collect" },
      { type: "sleep", id: "sleep-2", key: "sleep2" },
    ])
    expect(workflow.nodes[0]).toMatchObject({ durationMs: 300_000 })
    expect(workflow.nodes[2]).toMatchObject({ until })
  })

  test("needs a positive whole number of milliseconds or a function", () => {
    const draft = defineWorkflow("send-digest").input({})

    expect(() => draft.sleep(0)).toThrow(WorkflowDefinitionError)
    expect(() => draft.sleep(1.5)).toThrow(WorkflowDefinitionError)
    expect(() => draft.sleep("5m" as never)).toThrow(WorkflowDefinitionError)
    expect(() => draft.sleep(9_000_000_000_000_000)).toThrow(/at most/)
    expect(draft.sleep(2_147_483_648).nodes[0]).toMatchObject({ durationMs: 2_147_483_648 })
    expect(() => draft.then(echo("sleep")).sleep(1_000)).toThrow(/Duplicate workflow node id/)
  })
})
