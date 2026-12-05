import { afterAll, describe, expect, mock, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { QueueWorker } from "@sixb/core/internal/workers"
import type { ClaimedQueueJob, PipelineRunRequestedQueueJob } from "@sixb/core/queues"
import { PIPELINE_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { runQueueContractSuite } from "@sixb/core/testing"
import { Job as BullJob, Queue as BullQueue } from "bullmq"
import IORedis from "ioredis"
import { BullMqQueues } from "../src"
import { toBullMqJobId } from "../src/adapter"
import {
  closeSharedConnection,
  closeSharedProvider,
  createBorrowedConnection,
  createTestQueues,
  flushSharedRedis,
  getSharedProvider,
  requireRedisUrl,
} from "./helpers"

// Contract suite uses a single shared provider for all test cases, with Redis state reset
// between cases via FLUSHDB. Creating/closing BullMQ Workers per test races with their
// internal blocking-connection teardown and flakes on Bun ≥ 1.3.13 — see issue #2686.
runQueueContractSuite("BullMqQueues", {
  createQueues: () => getSharedProvider(),
  teardown: async () => {
    await flushSharedRedis()
  },
  shortLeaseMs: 150,
  retryRedeliveryMs: 200,
  leaseExpiryRedeliveryMs: 300,
})

describe("BullMqQueues (Redis-specific)", () => {
  afterAll(async () => {
    await closeSharedProvider()
    await closeSharedConnection()
  })

  // A settled ask once read the job's state, then removed the job by id: a replace landing between
  // the two lost its job to the ask. The replace here lands at that point, just before any removal
  // of the job read as settled, so the test does not depend on timing. Reproduce by replacing the
  // script in `replaceSettledJob` with `getJob`, `getState`, then `remove()` when settled.
  test("a settled ask never removes a job a replace put under the id", async () => {
    const id = "workflow:run-1:resume"
    const asked = (runId: string, replace: true | "settled") => ({
      id,
      type: "pipeline.run.requested" as const,
      payload: { runId },
      replace,
    })
    const queues = createTestQueues()
    const remove = BullJob.prototype.remove

    try {
      await queues.pipelines.enqueue({ projectId: "p", jobs: [asked("first", "settled")] })
      const [claimed] = await queues.pipelines.claim({ projectId: "p", workerId: "w" })
      await queues.pipelines.complete({ projectId: "p", jobId: id, leaseId: claimed!.leaseId })

      let replaced: Promise<unknown> | null = null
      const replace = () => {
        replaced ??= queues.pipelines.enqueue({ projectId: "p", jobs: [asked("replace", true)] })
        return replaced
      }
      BullJob.prototype.remove = async function (this: BullJob, ...args) {
        // The settled ask's removal: the replace goes first, as it would in the window.
        if (!replaced) await replace()
        return remove.apply(this, args)
      }

      await queues.pipelines.enqueue({ projectId: "p", jobs: [asked("settled", "settled")] })
      BullJob.prototype.remove = remove
      await replace()

      const claims = await queues.pipelines.claim({ projectId: "p", workerId: "w", limit: 5 })
      expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["replace"])
    } finally {
      BullJob.prototype.remove = remove
      await queues.close()
    }
  })

  describe("prefix isolation", () => {
    test("two providers with different prefixes do not see each other's jobs", async () => {
      const providerA = createTestQueues()
      const providerB = createTestQueues()

      try {
        await providerA.pipelines.enqueue({
          projectId: "shared-project",
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-a-1" } }],
        })

        const claimedByB = await providerB.pipelines.claim({
          projectId: "shared-project",
          workerId: "worker-b",
          limit: 10,
        })
        const claimedByA = await providerA.pipelines.claim({
          projectId: "shared-project",
          workerId: "worker-a",
          limit: 10,
        })

        expect(claimedByB).toHaveLength(0)
        expect(claimedByA).toHaveLength(1)
        expect(claimedByA[0]?.job.payload.runId).toBe("run-a-1")
      } finally {
        await providerA.close()
        await providerB.close()
      }
    })
  })

  describe("agent lane", () => {
    test("accepts workflow-node jobs through the concrete provider type", async () => {
      const provider = createTestQueues()

      try {
        await provider.agents.enqueue({
          projectId: "project-a",
          jobs: [
            {
              type: "agent.workflow-node.requested",
              payload: { nodeRunId: "node-run-a" },
            },
          ],
        })

        const [claimed] = await provider.agents.claim({
          projectId: "project-a",
          workerId: "agent-worker-a",
        })
        expect(claimed?.job).toMatchObject({
          type: "agent.workflow-node.requested",
          payload: { nodeRunId: "node-run-a" },
        })
      } finally {
        await provider.close()
      }
    })
  })

  describe("connection ownership", () => {
    test("enqueue-only workloads do not create a blocking duplicate connection", async () => {
      const borrowed = createBorrowedConnection()
      const originalDuplicate = borrowed.duplicate.bind(borrowed)
      const duplicateSpy = mock(originalDuplicate)
      borrowed.duplicate = duplicateSpy as typeof borrowed.duplicate
      const provider = new BullMqQueues({ connection: borrowed, prefix: "sixb-test-borrowed" })

      try {
        await provider.pipelines.enqueue({
          projectId: "project-a",
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-s-1" } }],
        })

        expect(duplicateSpy).not.toHaveBeenCalled()
      } finally {
        await provider.close()
        await borrowed.quit()
      }
    })

    test("borrowed IORedis client survives close()", async () => {
      const borrowed = createBorrowedConnection()
      const provider = new BullMqQueues({ connection: borrowed, prefix: "sixb-test-borrowed" })

      try {
        await provider.pipelines.enqueue({
          projectId: "project-a",
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-s-1" } }],
        })
        await provider.close()

        const pong = await borrowed.ping()
        expect(pong).toBe("PONG")
      } finally {
        await borrowed.quit()
      }
    })

    test("rejects a borrowed IORedis without maxRetriesPerRequest: null", () => {
      const misconfigured = new IORedis(requireRedisUrl(), { lazyConnect: true })

      try {
        expect(() => new BullMqQueues({ connection: misconfigured })).toThrow(
          /maxRetriesPerRequest/
        )
      } finally {
        misconfigured.disconnect()
      }
    })
  })

  // Dataset ingestion names a flush job after its request and relies on this: a job that asked
  // under its own id would queue nothing, so `handOver` always moves to a new request. The contract
  // leaves how long a provider remembers an id to the provider.
  describe("job id retention", () => {
    test("ignores a job id while the job runs and after it completed", async () => {
      const queues = createTestQueues()
      const projectId = "project-a"
      const job = {
        id: "ingest-flush:raw.people:1",
        type: "dataset.ingest.flush.requested" as const,
        payload: { datasetId: "raw.people" },
      }
      const claimNext = () => queues.lake.claim({ projectId, workerId: "worker-1" })

      await queues.lake.enqueue({ projectId, jobs: [job] })
      const [running] = await claimNext()
      if (!running) throw new Error("expected the job to be claimed")

      await queues.lake.enqueue({ projectId, jobs: [job] })
      expect(await claimNext()).toEqual([])

      await queues.lake.complete({
        projectId,
        jobId: running.job.id,
        leaseId: running.leaseId,
      })

      await queues.lake.enqueue({ projectId, jobs: [job] })
      expect(await claimNext()).toEqual([])

      await queues.close()
    })
  })

  describe("stalled redelivery", () => {
    // A claim without leaseMs must use the provider's defaultLeaseMs, not a built-in default.
    test("redelivers via BullMQ's stalled check when the lock expires", async () => {
      const provider = createTestQueues({ defaultLeaseMs: 100, stalledInterval: 50 })

      try {
        const [job] = await provider.pipelines.enqueue({
          projectId: "project-a",
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-s-1" } }],
        })
        const [firstClaim] = await provider.pipelines.claim({
          projectId: "project-a",
          workerId: "worker-1",
        })

        await Bun.sleep(300)
        const [secondClaim] = await provider.pipelines.claim({
          projectId: "project-a",
          workerId: "worker-2",
        })

        expect(firstClaim?.job.attempt).toBe(1)
        expect(secondClaim?.job.id).toBe(job?.id)
        expect(secondClaim!.job.attempt).toBeGreaterThanOrEqual(2)
      } finally {
        await provider.close()
      }
    })
  })

  // The worker's claim sits in BullMQ's blocking read when the job arrives. To see this fail,
  // remove both `signal.aborted` checks that follow a fetch in `BullMqQueue.claim`: the stopping
  // worker then claims the job and runs it.
  describe("a stopping worker", () => {
    for (const shutdown of ["drain", "stop"] as const) {
      test(`${shutdown} claims no job that arrives while its claim waits`, async () => {
        const prefix = `sixb-test-${randomUUID().slice(0, 8)}`
        const projectId = "project-a"
        const provider = createTestQueues({ prefix })
        const redis = createBorrowedConnection()
        const nativeQueue = new BullQueue("pipeline.runs", {
          connection: redis,
          prefix: `${prefix}:${projectId}`,
        })
        const executed: string[] = []

        class RecordingWorker extends QueueWorker<
          PipelineRunRequestedQueueJob,
          typeof PIPELINE_RUN_FAILURE_CODES
        > {
          protected async execute(
            claimed: ClaimedQueueJob<PipelineRunRequestedQueueJob>
          ): Promise<void> {
            executed.push(claimed.job.id)
          }
        }
        const worker = new RecordingWorker({
          projectId,
          queue: provider.pipelines,
          failureCodes: PIPELINE_RUN_FAILURE_CODES,
          workerId: "worker-1",
        })

        try {
          await worker.start()
          await blockedReadUnder(redis, prefix)

          const stopping = shutdown === "drain" ? worker.drain() : worker.stop()
          const [queued] = await provider.pipelines.enqueue({
            projectId,
            jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-s-1" } }],
          })
          await stopping

          expect(executed).toEqual([])

          // Back as it was: waiting, unlocked, its attempt unspent.
          const jobId = toBullMqJobId(queued!.id)
          const nativeJob = await nativeQueue.getJob(jobId)
          expect(await nativeJob?.getState()).toBe("waiting")
          expect(nativeJob?.attemptsStarted).toBe(0)
          expect(await redis.exists(nativeQueue.toKey(`${jobId}:lock`))).toBe(0)
        } finally {
          await worker.stop()
          await nativeQueue.close()
          await provider.close()
          await redis.quit()
        }
      })
    }
  })

  describe("terminal failure diagnostics", () => {
    test("projects the stable code and message onto BullMQ's native failed job", async () => {
      const connection = createBorrowedConnection()
      const prefix = "sixb-test-terminal-failure"
      const projectId = "project-a"
      const provider = new BullMqQueues({ connection, prefix, removeOnFail: { count: 10 } })
      const nativeQueue = new BullQueue("pipeline.runs", {
        connection,
        prefix: `${prefix}:${projectId}`,
      })

      try {
        const [job] = await provider.pipelines.enqueue({
          projectId,
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "pipeline-run-a" } }],
        })
        const [claimed] = await provider.pipelines.claim({ projectId, workerId: "worker-a" })

        await provider.pipelines.fail({
          projectId,
          jobId: job!.id,
          leaseId: claimed!.leaseId,
          failure: {
            code: "internal.unexpected",
            retryable: false,
            message: "Pipeline execution failed.",
            at: "2026-01-01T00:00:00.000Z",
            details: { pipelineId: "pipeline-a" },
          },
        })

        const nativeJob = await nativeQueue.getJob(toBullMqJobId(job!.id))
        expect(nativeJob?.failedReason).toBe("Pipeline execution failed.")
        expect(nativeJob?.stacktrace?.[0]).toContain(
          "internal.unexpected: Pipeline execution failed."
        )
      } finally {
        await nativeQueue.close()
        await provider.close()
        await connection.quit()
      }
    })
  })

  describe("close", () => {
    test("close is idempotent and later operations throw QueueError", async () => {
      const provider = createTestQueues()
      await provider.close()
      await provider.close()

      await expect(
        provider.pipelines.enqueue({
          projectId: "project-a",
          jobs: [{ type: "pipeline.run.requested", payload: { runId: "run-s-1" } }],
        })
      ).rejects.toThrow(/closed/i)
    })
  })
})

/** Resolves once a BullMQ Worker under `prefix` waits in its blocking read on Redis. */
async function blockedReadUnder(redis: IORedis, prefix: string): Promise<void> {
  for (;;) {
    const clients = String(await redis.client("LIST")).split("\n")
    if (clients.some((line) => line.includes(` name=${prefix}:`) && line.includes(" flags=b "))) {
      return
    }
    await Bun.sleep(5)
  }
}
