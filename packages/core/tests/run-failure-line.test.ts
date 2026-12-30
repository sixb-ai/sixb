import { describe, expect, test } from "bun:test"
import {
  attachSixbErrorReporter,
  flushSixbErrors,
  reportActionPhaseFailure,
  reportEventDeliveryFailure,
  reportRunFailure,
} from "../src/error-reporting/internal"
import type { LogEntry } from "../src/logging"
import { LoggingService, type LogsObservabilityOptions } from "../src/logging/service"
import { InMemoryStorage } from "../src/storage"

const PROJECT = "failure-line-tests"
const RUN = { kind: "sync", id: "run-1", definitionId: "orders" } as const

function setUp(observability?: LogsObservabilityOptions) {
  const storage = new InMemoryStorage()
  const printed: LogEntry[] = []
  const logs = new LoggingService({
    projectId: PROJECT,
    storage,
    logger: { write: (entry) => printed.push(entry) },
    observability,
  })
  const host = {}
  attachSixbErrorReporter(host, () => {}, null, logs)

  return {
    host,
    logs,
    printed,
    fail: (error: unknown) =>
      reportRunFailure(host, error, {
        projectId: PROJECT,
        runKind: "sync",
        run: { runId: RUN.id, syncId: RUN.definitionId },
        failure: {
          code: "sync.execution_failed",
          message: "Sync execution failed.",
          retryable: false,
          at: "2026-01-02T03:04:05.000Z",
        },
      }),
    lines: async () => (await storage.logs.read({ projectId: PROJECT, limit: 100 })).lines,
  }
}

describe("a failed run's last line", () => {
  // Write it as it is reported, not as the session closes, to see it land before the lines a run
  // still logs while it ends.
  test("comes after all the run logs, past its limits, and is not printed", async () => {
    const { logs, printed, fail, lines } = setUp({ maxLinesPerExecution: 2 })
    const session = logs.startExecution(RUN)

    session.logger.info("reading")
    fail(new RangeError("page 3 is missing"))
    session.logger.info("closing")
    session.logger.info("dropped")
    await session.flush()

    const stored = await lines()
    expect(stored.map(({ message }) => message)).toEqual([
      "reading",
      "closing",
      "log truncated",
      "page 3 is missing",
    ])
    expect(stored.at(-1)).toMatchObject({
      level: "error",
      fields: {
        error: {
          name: "RangeError",
          code: "sync.execution_failed",
          stack: expect.stringContaining("run-failure-line.test.ts"),
        },
      },
      context: { run: RUN },
    })
    expect(printed.map(({ message }) => message)).toEqual(["reading", "closing", "dropped"])
  })

  test("is written for a run that has no session, or whose session closed", async () => {
    const { host, logs, fail, lines } = setUp()
    const session = logs.startExecution(RUN)
    session.logger.info("reading")
    await session.flush()

    fail("the source went away")
    await flushSixbErrors(host)

    const stored = await lines()
    expect(stored.map(({ message }) => message)).toEqual(["reading", "the source went away"])
    // What was thrown is no error, so the only stack is Sixb's own.
    expect(stored.at(-1)?.fields).toEqual({
      error: { name: "Error", code: "sync.execution_failed" },
    })
  })

  test("holds no credential, and what the project redacts", async () => {
    const { host, fail, lines } = setUp({ redact: { paths: ["error.name"] } })

    fail(new Error("GET https://user:hunter2@example.com/orders: 401"))
    await flushSixbErrors(host)

    const [line] = await lines()
    expect(line?.message).toBe("GET [REDACTED] 401")
    expect(line?.fields).toMatchObject({ error: { name: "[REDACTED]" } })
    expect(JSON.stringify(line)).not.toContain("hunter2")
  })

  test("names the phase that failed when the run did not", async () => {
    const { host, lines } = setUp()

    reportActionPhaseFailure(host, new Error("mail refused"), {
      projectId: PROJECT,
      actionId: "sendInvoice",
      runId: "act-1",
      phase: "effects",
      failure: {
        code: "action.phase_failed",
        message: "Action execution failed.",
        retryable: false,
        at: "2026-01-02T03:04:05.000Z",
        details: { actionId: "sendInvoice", runId: "act-1", phase: "effects" },
      },
    })
    await flushSixbErrors(host)

    expect((await lines()).map(({ message, context }) => ({ message, context }))).toEqual([
      {
        message: "mail refused",
        context: {
          phase: "effects",
          run: { kind: "action", id: "act-1", definitionId: "sendInvoice" },
        },
      },
    ])
  })

  test("is not written for a failure that is no run's", async () => {
    const { host, fail, lines } = setUp()

    reportEventDeliveryFailure(host, new Error("log unavailable"), {
      projectId: PROJECT,
      eventTypes: ["object.updated"],
    })
    fail(new Error("after"))
    await flushSixbErrors(host)

    expect((await lines()).map(({ message }) => message)).toEqual(["after"])
  })
})
