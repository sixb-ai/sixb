import { describe, expect, setSystemTime, test } from "bun:test"
import { startTestRun } from "@sixb/core/testing"
import { InMemoryStorage } from "../src"
import type { PipelineRunFailureCode, QueuePipelineRunInput, SixbFailure } from "../src/storage"
import { PipelineRunError } from "../src/storage"
import { createTestPipelineExecution } from "../src/testing"

type TestStartPipelineRunInput = Omit<QueuePipelineRunInput, "executionId" | "queuedAt"> & {
  readonly startedAt?: Date
}

async function startPipelineRun(storage: InMemoryStorage, input: TestStartPipelineRunInput) {
  const executionId = `exec:${input.projectId}:${input.id}`
  if (!(await storage.executions.getById({ projectId: input.projectId, id: executionId }))) {
    await storage.executions.create({
      id: executionId,
      projectId: input.projectId,
      executor: { type: "primitive", kind: "pipeline", runId: input.id },
      source: { type: "schedule", eventId: `event:${input.id}` },
      correlationId: `correlation:${input.id}`,
      authorizationRef: {
        type: "trustedPrimitive",
        primitive: { kind: "pipeline", id: input.pipelineId, runId: input.id },
      },
    })
  }
  const { startedAt, ...run } = input
  // A claim starts a run on the store's clock: pinned, the run is queued and started at `startedAt`.
  if (startedAt) setSystemTime(startedAt)
  try {
    await storage.pipelineRuns.queue({ ...run, executionId })
    return await startTestRun(storage.pipelineRuns, { id: input.id, projectId: input.projectId })
  } finally {
    setSystemTime()
  }
}

const FAILURE: SixbFailure<PipelineRunFailureCode> = {
  code: "internal.unexpected",
  message: "Pipeline failed",
  retryable: false,
  at: "2026-05-08T10:00:01.000Z",
  details: { pipelineId: "customers" },
}

const CANCELLED_FAILURE: SixbFailure<PipelineRunFailureCode> = {
  ...FAILURE,
  code: "runtime.cancelled",
  message: "Stopped",
}

describe("InMemoryPipelineRunStorage", () => {
  test("starts and finishes a successful pipeline run", async () => {
    const storage = new InMemoryStorage()
    const startedAt = new Date("2026-05-08T10:00:00.000Z")
    const finishedAt = new Date("2026-05-08T10:00:04.500Z")

    const started = await startPipelineRun(storage, {
      id: "piperun_1",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt,
    })

    started.startedAt!.setUTCFullYear(2040)

    const finished = await storage.pipelineRuns.finish({
      id: "piperun_1",
      projectId: "my-app",
      status: "succeeded",
      finishedAt,
      output: {
        datasetId: "insights.customers",
        versionId: "ver_final",
      },
    })

    const stored = await storage.pipelineRuns.getById({
      projectId: "my-app",
      id: "piperun_1",
    })

    expect(finished.status).toBe("succeeded")
    expect(finished.output).toEqual({
      datasetId: "insights.customers",
      versionId: "ver_final",
    })
    expect(stored?.startedAt?.toISOString()).toBe(startedAt.toISOString())
    expect(stored?.finishedAt?.toISOString()).toBe(finishedAt.toISOString())
  })

  test("stores failed pipeline runs and lists with filters, ordering, and paging", async () => {
    const storage = new InMemoryStorage()

    await startPipelineRun(storage, {
      id: "run-1",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })
    await storage.pipelineRuns.finish({
      id: "run-1",
      projectId: "my-app",
      status: "failed",
      finishedAt: new Date("2026-05-08T10:00:01.000Z"),
      error: { ...FAILURE, message: "No committed source version" },
    })

    await startPipelineRun(storage, {
      id: "run-2",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.pipelineRuns.finish({
      id: "run-2",
      projectId: "my-app",
      status: "succeeded",
      output: {
        datasetId: "insights.customers",
        versionId: "ver_2",
      },
    })

    await startPipelineRun(storage, {
      id: "run-3",
      projectId: "my-app",
      pipelineId: "orders",
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const page = await storage.pipelineRuns.list({
      projectId: "my-app",
      pipelineId: "customers",
      statuses: ["running", "succeeded"],
      startedAfter: new Date("2026-05-08T10:30:00.000Z"),
      limit: 1,
      offset: 0,
    })

    expect(page.total).toBe(1)
    expect(page.hasMore).toBe(false)
    expect(page.runs.map((run) => run.id)).toEqual(["run-2"])

    const selectedPipelines = await storage.pipelineRuns.list({
      projectId: "my-app",
      pipelineIds: ["orders"],
    })
    expect(selectedPipelines.total).toBe(1)
    expect(selectedPipelines.runs.map((run) => run.id)).toEqual(["run-3"])

    // An empty allowlist must deny all — never fall through to an unfiltered list.
    const noneAllowed = await storage.pipelineRuns.list({ projectId: "my-app", pipelineIds: [] })
    expect(noneAllowed).toEqual({ runs: [], hasMore: false, total: 0 })

    const empty = await storage.pipelineRuns.list({
      projectId: "my-app",
      statuses: [],
    })
    expect(empty).toEqual({
      runs: [],
      hasMore: false,
      total: 0,
    })

    const failed = await storage.pipelineRuns.getById({
      projectId: "my-app",
      id: "run-1",
    })
    expect(failed?.status).toBe("failed")
    expect(failed?.output).toBeUndefined()
    expect(failed?.error).toEqual({ ...FAILURE, message: "No committed source version" })
  })

  test("lists the latest run for multiple pipeline ids", async () => {
    const storage = new InMemoryStorage()

    await startPipelineRun(storage, {
      id: "run-customers-a",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await storage.pipelineRuns.finish({
      id: "run-customers-a",
      projectId: "my-app",
      status: "succeeded",
    })
    await startPipelineRun(storage, {
      id: "run-customers-z",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
    })
    await startPipelineRun(storage, {
      id: "run-orders",
      projectId: "my-app",
      pipelineId: "orders",
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
    })
    await startPipelineRun(storage, {
      id: "run-other-project",
      projectId: "other-app",
      pipelineId: "customers",
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const latest = await storage.pipelineRuns.listLatestByPipelineIds({
      projectId: "my-app",
      pipelineIds: ["orders", "missing", "customers", "customers"],
    })

    expect(latest.runs.map((run) => run.id)).toEqual(["run-orders", "run-customers-z"])
  })

  test("starts and finishes step runs with pinned inputs", async () => {
    const storage = new InMemoryStorage()
    const startedAt = new Date("2026-05-08T10:00:00.000Z")
    const finishedAt = new Date("2026-05-08T10:00:01.200Z")

    await startPipelineRun(storage, {
      id: "piperun_1",
      projectId: "my-app",
      pipelineId: "customers",
      startedAt,
    })

    const started = await storage.pipelineRuns.startStep({
      id: "step_1",
      projectId: "my-app",
      pipelineRunId: "piperun_1",
      pipelineId: "customers",
      stepId: "clean-customers",
      datasetId: "canonical.customers",
      mode: "snapshot",
      startedAt,
      inputs: [
        {
          datasetId: "raw.customers",
          versionId: "ver_raw_1",
        },
      ],
    })

    ;(started.inputs as { datasetId: string; versionId: string }[])[0]!.versionId = "mutated"

    const finished = await storage.pipelineRuns.finishStep({
      id: "step_1",
      projectId: "my-app",
      status: "succeeded",
      finishedAt,
      rowsWritten: 42,
      output: {
        datasetId: "canonical.customers",
        versionId: "ver_clean_1",
      },
    })

    const steps = await storage.pipelineRuns.listSteps({
      projectId: "my-app",
      pipelineRunId: "piperun_1",
    })

    expect(finished).toMatchObject({
      status: "succeeded",
      rowsWritten: 42,
      output: {
        datasetId: "canonical.customers",
        versionId: "ver_clean_1",
      },
    })
    expect(finished.inputs).toEqual([
      {
        datasetId: "raw.customers",
        versionId: "ver_raw_1",
      },
    ])
    expect(steps.total).toBe(1)
    expect(steps.steps.map((step) => step.id)).toEqual(["step_1"])
  })

  test("stores failed step runs and lists with filters, ordering, and paging", async () => {
    const storage = new InMemoryStorage()

    await startPipelineRun(storage, {
      id: "piperun_1",
      projectId: "my-app",
      pipelineId: "customers",
    })

    await storage.pipelineRuns.startStep({
      id: "step-1",
      projectId: "my-app",
      pipelineRunId: "piperun_1",
      pipelineId: "customers",
      stepId: "clean-customers",
      datasetId: "canonical.customers",
      mode: "snapshot",
      startedAt: new Date("2026-05-08T10:00:00.000Z"),
      inputs: [],
    })
    await storage.pipelineRuns.finishStep({
      id: "step-1",
      projectId: "my-app",
      status: "failed",
      rowsWritten: 3,
      error: { ...FAILURE, message: "Invalid row" },
    })

    await storage.pipelineRuns.startStep({
      id: "step-2",
      projectId: "my-app",
      pipelineRunId: "piperun_1",
      pipelineId: "customers",
      stepId: "normalize-orders",
      datasetId: "canonical.orders",
      mode: "append",
      startedAt: new Date("2026-05-08T11:00:00.000Z"),
      inputs: [],
    })
    await storage.pipelineRuns.finishStep({
      id: "step-2",
      projectId: "my-app",
      status: "succeeded",
      output: {
        datasetId: "canonical.orders",
        versionId: "ver_orders_1",
      },
    })

    await storage.pipelineRuns.startStep({
      id: "step-3",
      projectId: "my-app",
      pipelineRunId: "piperun_1",
      pipelineId: "customers",
      stepId: "customer-insights",
      datasetId: "insights.customers",
      mode: "snapshot",
      startedAt: new Date("2026-05-08T12:00:00.000Z"),
      inputs: [],
    })

    const page = await storage.pipelineRuns.listSteps({
      projectId: "my-app",
      pipelineId: "customers",
      statuses: ["running", "succeeded"],
      startedAfter: new Date("2026-05-08T10:30:00.000Z"),
      limit: 1,
      offset: 1,
    })

    expect(page.total).toBe(2)
    expect(page.hasMore).toBe(false)
    expect(page.steps.map((step) => step.id)).toEqual(["step-2"])

    const failedSteps = await storage.pipelineRuns.listSteps({
      projectId: "my-app",
      statuses: ["failed"],
    })
    expect(failedSteps.steps[0]?.error).toEqual({ ...FAILURE, message: "Invalid row" })
    expect(failedSteps.steps[0]?.rowsWritten).toBe(3)
  })

  test("rejects duplicate starts, missing finishes, terminal rewrites, mismatched outputs, and another Pipeline's execution", async () => {
    const storage = new InMemoryStorage()

    await startPipelineRun(storage, {
      id: "piperun_1",
      projectId: "my-app",
      pipelineId: "customers",
    })

    await expect(
      startPipelineRun(storage, {
        id: "piperun_1",
        projectId: "my-app",
        pipelineId: "customers",
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    await expect(
      storage.pipelineRuns.finish({
        id: "missing",
        projectId: "my-app",
        status: "failed",
        error: { ...FAILURE, message: "boom" },
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    await storage.pipelineRuns.startStep({
      id: "step_1",
      projectId: "my-app",
      pipelineRunId: "piperun_1",
      pipelineId: "customers",
      stepId: "clean-customers",
      datasetId: "canonical.customers",
      mode: "snapshot",
      inputs: [],
    })

    await expect(
      storage.pipelineRuns.finishStep({
        id: "step_1",
        projectId: "my-app",
        status: "succeeded",
        output: {
          datasetId: "wrong.customers",
          versionId: "ver_wrong",
        },
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    await storage.pipelineRuns.finishStep({
      id: "step_1",
      projectId: "my-app",
      status: "cancelled",
      error: CANCELLED_FAILURE,
    })

    await expect(
      storage.pipelineRuns.finishStep({
        id: "step_1",
        projectId: "my-app",
        status: "failed",
        error: { ...FAILURE, message: "Too late" },
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    await storage.pipelineRuns.finish({
      id: "piperun_1",
      projectId: "my-app",
      status: "cancelled",
      error: CANCELLED_FAILURE,
    })

    await expect(
      storage.pipelineRuns.startStep({
        id: "step_2",
        projectId: "my-app",
        pipelineRunId: "piperun_1",
        pipelineId: "customers",
        stepId: "too-late",
        datasetId: "canonical.customers",
        mode: "snapshot",
        inputs: [],
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    await expect(
      storage.pipelineRuns.finish({
        id: "piperun_1",
        projectId: "my-app",
        status: "failed",
        error: { ...FAILURE, message: "Too late" },
      })
    ).rejects.toBeInstanceOf(PipelineRunError)

    // A run cannot claim an execution that authorizes a different Pipeline.
    const executionId = await createTestPipelineExecution(storage.executions, {
      projectId: "my-app",
      pipelineId: "pipeline-customers",
      runId: "run-1",
    })
    await expect(
      storage.pipelineRuns.queue({
        id: "run-1",
        projectId: "my-app",
        executionId,
        pipelineId: "pipeline-orders",
      })
    ).rejects.toBeInstanceOf(PipelineRunError)
  })
})
