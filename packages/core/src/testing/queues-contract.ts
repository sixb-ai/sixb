import { describe, expect, test } from "bun:test"
import { QueueError } from "../queues/errors"
import type { PipelineQueueJobFailureCode, QueueJobFailure, Queues } from "../queues/types"

const TERMINAL_FAILURE = {
  code: "internal.unexpected",
  retryable: false,
  message: "boom",
  at: "2026-01-01T00:00:00.000Z",
  details: { pipelineId: "p-1" },
} as const satisfies QueueJobFailure<PipelineQueueJobFailureCode>

export interface QueueContractSuiteOptions {
  /** Factory that produces a fresh `Queues` instance for each test case. */
  readonly createQueues: () => Queues | Promise<Queues>
  /** Optional cleanup invoked after every test case. */
  readonly teardown?: (queues: Queues) => void | Promise<void>
  /**
   * Lease duration used in lease-expiry redelivery assertions. Providers with a stalled-check
   * interval (e.g., BullMQ) need a larger value than in-memory providers. Defaults to 20ms.
   */
  readonly shortLeaseMs?: number
  /**
   * Time to wait for a claim to become re-visible after its lease expires. Defaults to
   * `shortLeaseMs + 10`; providers that rely on a periodic checker must add that interval.
   */
  readonly leaseExpiryRedeliveryMs?: number
  /**
   * Time to wait for a delayed retry to become visible again. Defaults to `shortLeaseMs + 15`.
   */
  readonly retryRedeliveryMs?: number
  /**
   * Lets `ms` milliseconds pass for the provider. Defaults to a real sleep. An in-process
   * provider can advance fake timers here instead, so lease and delay waits cost no wall time.
   */
  readonly sleep?: (ms: number) => Promise<void>
}

/**
 * Runs the shared `Queues` contract against any provider.
 *
 * Every provider must exhibit the same enqueue/claim/complete/retry/fail/renewLease behavior
 * described here, which is the authoritative specification for Sixb queues — each test is
 * written in Arrange/Act/Assert form, with timing parameters exposed for providers that need
 * them (short lease durations, periodic checker intervals).
 */
export function runQueueContractSuite(label: string, options: QueueContractSuiteOptions): void {
  const shortLeaseMs = options.shortLeaseMs ?? 20
  const leaseExpiryRedeliveryMs = options.leaseExpiryRedeliveryMs ?? shortLeaseMs + 10
  const retryRedeliveryMs = options.retryRedeliveryMs ?? shortLeaseMs + 15
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))

  const withQueues = async (body: (queues: Queues) => Promise<void>): Promise<void> => {
    const queues = await options.createQueues()
    try {
      await body(queues)
    } finally {
      await options.teardown?.(queues)
    }
  }

  describe(label, () => {
    test("vector indexing has independent delivery capacity and idempotent generation ids", async () => {
      await withQueues(async (queues) => {
        const jobs = [
          {
            id: "generation-1",
            type: "vector.index.requested" as const,
            payload: { indexingId: "generation-1" },
          },
        ]
        await queues.vectorIndexing.enqueue({ projectId: "project-a", jobs })
        await queues.vectorIndexing.enqueue({ projectId: "project-a", jobs })
        expect(
          await queues.projections.claim({ projectId: "project-a", workerId: "projection" })
        ).toHaveLength(0)
        const claimed = await queues.vectorIndexing.claim({
          projectId: "project-a",
          workerId: "indexing",
          limit: 2,
        })
        expect(claimed).toHaveLength(1)
        expect(claimed[0]!.job.payload).toEqual({ indexingId: "generation-1" })
        await queues.vectorIndexing.complete({
          projectId: "project-a",
          jobId: claimed[0]!.job.id,
          leaseId: claimed[0]!.leaseId,
        })
        expect(
          await queues.vectorIndexing.claim({ projectId: "project-a", workerId: "indexing" })
        ).toHaveLength(0)
      })
    })

    // A lake job claimed from `syncRuns` would run as a sync.
    test("lake work has its own lane beside sync runs, with idempotent job ids", async () => {
      await withQueues(async (queues) => {
        const jobs = [
          {
            id: "lake-retention:2026-11-05T10:00:00.000Z",
            type: "lake.retention.requested" as const,
            payload: { intervalStart: "2026-11-05T10:00:00.000Z" },
          },
        ]
        await queues.lake.enqueue({ projectId: "project-a", jobs })
        await queues.lake.enqueue({ projectId: "project-a", jobs })

        expect(
          await queues.syncRuns.claim({ projectId: "project-a", workerId: "sync" })
        ).toHaveLength(0)

        const claimed = await queues.lake.claim({
          projectId: "project-a",
          workerId: "lake",
          limit: 2,
        })
        expect(claimed).toHaveLength(1)
        expect(claimed[0]!.job.payload).toEqual({ intervalStart: "2026-11-05T10:00:00.000Z" })
      })
    })

    // A render claimed from `agents` would run beside, and in place of, an agent's run.
    test("renders have their own lane beside agent runs", async () => {
      await withQueues(async (queues) => {
        await queues.renders.enqueue({
          projectId: "project-a",
          jobs: [
            {
              id: "art_pdf_art_p1",
              type: "artifact.pdf.requested" as const,
              payload: { artifactId: "art_p1", version: 1, renderKey: "a".repeat(64) },
            },
          ],
        })

        expect(
          await queues.agents.claim({ projectId: "project-a", workerId: "agent" })
        ).toHaveLength(0)
        const claimed = await queues.renders.claim({ projectId: "project-a", workerId: "render" })
        expect(claimed.map(({ job }) => job.type)).toEqual(["artifact.pdf.requested"])
      })
    })

    // The renders lane carries what is derived of a media, with the file it is derived from.
    test("renders carry a media's file to derive", async () => {
      await withQueues(async (queues) => {
        const file = {
          blobId: `blob_${"a".repeat(64)}`,
          digest: `sha256:${"a".repeat(64)}` as const,
          sizeBytes: 2048,
          fileName: "clip.mp4",
          mediaType: "video/mp4",
        }
        await queues.renders.enqueue({
          projectId: "project-a",
          jobs: [
            {
              id: `art_media_${"a".repeat(64)}`,
              type: "artifact.media.requested" as const,
              payload: { file },
            },
          ],
        })

        const claimed = await queues.renders.claim({ projectId: "project-a", workerId: "render" })
        expect(claimed.map(({ job }) => [job.type, job.payload])).toEqual([
          ["artifact.media.requested", { file }],
        ])
      })
    })

    // A video's segment carries the files it renders from, so it renders what was asked for.
    test("renders carry a video segment's files and what its addresses resolved to", async () => {
      await withQueues(async (queues) => {
        const file = (seed: string, mediaType: string) => ({
          blobId: `blob_${seed.repeat(64)}`,
          digest: `sha256:${seed.repeat(64)}` as const,
          sizeBytes: 2048,
          mediaType,
        })
        const payload = {
          artifactId: "art_v1",
          version: 2,
          key: "b".repeat(64),
          segment: { kind: "scene" as const, scene: "intro", startFrame: 0, endFrame: 120 },
          video: { width: 1920, height: 1080, fps: 30, durationMs: 14_000 },
          files: [
            { path: "index.html", file: file("a", "text/html") },
            { path: "media/clip.mp4", file: file("b", "video/mp4") },
          ],
          media: [
            { address: "artifact:art_k3m9q2x7tp/media/logo.mp4", file: file("c", "video/mp4") },
            { address: "artifact:art_q8w2e4r6ty/media/hidden.mp4" },
          ],
          frames: { from: 0, to: 120 },
        }
        await queues.renders.enqueue({
          projectId: "project-a",
          jobs: [
            {
              id: `art_vseg_${"b".repeat(64)}`,
              type: "artifact.video.segment.requested" as const,
              payload,
            },
          ],
        })

        const claimed = await queues.renders.claim({ projectId: "project-a", workerId: "render" })
        expect(claimed.map(({ job }) => [job.type, job.payload])).toEqual([
          ["artifact.video.segment.requested", payload],
        ])
      })
    })

    describe("enqueue", () => {
      test("returns envelopes with generated id, createdAt, availableAt, attempt=0", async () => {
        await withQueues(async (queues) => {
          const before = Date.now()

          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [
              {
                type: "sync.run.requested",
                payload: { runId: "sync-1" },
              },
            ],
          })

          expect(job?.id).toMatch(/^[0-9a-f-]{36}$/)
          expect(job?.projectId).toBe("project-a")
          expect(job?.attempt).toBe(0)
          expect(job?.type).toBe("sync.run.requested")
          expect(job?.payload.runId).toBe("sync-1")
          expect(Date.parse(job!.createdAt)).toBeGreaterThanOrEqual(before)
          expect(job?.availableAt).toBe(job?.createdAt)
        })
      })

      test("deduplicates a caller-supplied id and treats it as opaque across the lifecycle", async () => {
        await withQueues(async (queues) => {
          const id = "workflow:review-meeting:node:0"
          const input = {
            id,
            type: "sync.run.requested" as const,
            payload: { runId: "sync-1" },
          }

          const [[first], [duplicate]] = await Promise.all([
            queues.syncRuns.enqueue({ projectId: "project-a", jobs: [input] }),
            queues.syncRuns.enqueue({ projectId: "project-a", jobs: [input] }),
          ])
          const claims = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            limit: 2,
          })
          const [claimed] = claims

          expect(first?.id).toBe(id)
          expect(duplicate?.id).toBe(id)
          expect(claims).toHaveLength(1)
          expect(claimed?.job.id).toBe(id)
          if (queues.syncRuns.renewLease) {
            await expect(
              queues.syncRuns.renewLease({
                projectId: "project-a",
                jobId: id,
                leaseId: claimed!.leaseId,
                leaseMs: shortLeaseMs * 10,
              })
            ).resolves.toMatchObject({ job: { id } })
          }
          await queues.syncRuns.complete({
            projectId: "project-a",
            jobId: id,
            leaseId: claimed!.leaseId,
          })
          await expect(
            queues.syncRuns.claim({ projectId: "project-a", workerId: "worker-2" })
          ).resolves.toHaveLength(0)
        })
      })

      describe("with replace", () => {
        const id = "artifact:art_1:previews"
        const asked = (runId: string, availableAt?: string) => ({
          id,
          type: "sync.run.requested" as const,
          payload: { runId },
          replace: true,
          ...(availableAt ? { availableAt } : {}),
        })
        const claimOne = (queues: Queues) =>
          queues.syncRuns.claim({ projectId: "project-a", workerId: "worker-1", limit: 2 })

        test("replaces a waiting job: its payload and when it is due", async () => {
          await withQueues(async (queues) => {
            const later = new Date(Date.now() + 60_000).toISOString()
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first", later)] })

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            const claims = await claimOne(queues)

            expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["second"])
            expect(claims[0]?.job.attempt).toBe(1)
          })
        })

        test("delivers a job already completed again, as the one asked for", async () => {
          await withQueues(async (queues) => {
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
            const [claimed] = await claimOne(queues)
            await queues.syncRuns.complete({
              projectId: "project-a",
              jobId: id,
              leaseId: claimed!.leaseId,
            })

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            const claims = await claimOne(queues)

            expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["second"])
            expect(claims[0]?.job.attempt).toBe(1)
          })
        })

        test("lets a claimed job finish its delivery, then waits as the one asked for", async () => {
          await withQueues(async (queues) => {
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
            const [claimed] = await claimOne(queues)

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            const meanwhile = await claimOne(queues)
            await queues.syncRuns.complete({
              projectId: "project-a",
              jobId: id,
              leaseId: claimed!.leaseId,
            })
            const claims = await claimOne(queues)

            expect(meanwhile).toHaveLength(0)
            expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["second"])
            expect(claims[0]?.job.attempt).toBe(1)
          })
        })

        test("waits as the one asked for when a claimed job is retried or failed", async () => {
          await withQueues(async (queues) => {
            const later = new Date(Date.now() + 60_000).toISOString()

            for (const settle of ["retry", "fail"] as const) {
              await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
              const [claimed] = await claimOne(queues)
              await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })

              const at = { projectId: "project-a", jobId: id, leaseId: claimed!.leaseId }
              if (settle === "retry") await queues.syncRuns.retry({ ...at, availableAt: later })
              else await queues.syncRuns.fail({ ...at, failure: TERMINAL_FAILURE })
              const [next] = await claimOne(queues)

              expect(next?.job.payload.runId).toBe("second")
              await queues.syncRuns.complete({ ...at, leaseId: next!.leaseId })
            }
          })
        })
      })

      describe("with replace: settled", () => {
        const id = "workflow:run-1:resume"
        const asked = (runId: string, availableAt?: string) => ({
          id,
          type: "sync.run.requested" as const,
          payload: { runId },
          replace: "settled" as const,
          ...(availableAt ? { availableAt } : {}),
        })
        const claimOne = (queues: Queues) =>
          queues.syncRuns.claim({ projectId: "project-a", workerId: "worker-1", limit: 2 })

        test("leaves a waiting job as it is: its payload, when it is due, its attempts", async () => {
          await withQueues(async (queues) => {
            const soon = new Date(Date.now() + shortLeaseMs).toISOString()
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
            const [claimed] = await claimOne(queues)
            await queues.syncRuns.retry({
              projectId: "project-a",
              jobId: id,
              leaseId: claimed!.leaseId,
              availableAt: soon,
            })

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            const early = await claimOne(queues)
            await sleep(retryRedeliveryMs)
            const claims = await claimOne(queues)

            expect(early).toHaveLength(0)
            expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["first"])
            expect(claims[0]?.job.attempt).toBe(2)
          })
        })

        test("leaves a claimed job to its delivery, and asks for nothing after it", async () => {
          await withQueues(async (queues) => {
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
            const [claimed] = await claimOne(queues)

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            await queues.syncRuns.complete({
              projectId: "project-a",
              jobId: id,
              leaseId: claimed!.leaseId,
            })

            expect(await claimOne(queues)).toHaveLength(0)
          })
        })

        test("asks again for a job that settled, or never was", async () => {
          await withQueues(async (queues) => {
            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("first")] })
            const [claimed] = await claimOne(queues)
            await queues.syncRuns.fail({
              projectId: "project-a",
              jobId: id,
              leaseId: claimed!.leaseId,
              failure: TERMINAL_FAILURE,
            })

            await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [asked("second")] })
            const claims = await claimOne(queues)

            expect(claims.map((claim) => claim.job.payload.runId)).toEqual(["second"])
            expect(claims[0]?.job.attempt).toBe(1)
          })
        })
      })

      test("returns empty array when no jobs are passed", async () => {
        await withQueues(async (queues) => {
          const result = await queues.syncRuns.enqueue({ projectId: "project-a", jobs: [] })

          expect(result).toEqual([])
        })
      })

      test("rejects empty projectId with QueueError", async () => {
        await withQueues(async (queues) => {
          await expect(
            queues.syncRuns.enqueue({
              projectId: "   ",
              jobs: [{ type: "sync.run.requested", payload: { runId: "sync-1" } }],
            })
          ).rejects.toBeInstanceOf(QueueError)
        })
      })
    })

    describe("claim", () => {
      test("increments attempt to 1 on first successful claim", async () => {
        await withQueues(async (queues) => {
          await queues.pipelines.enqueue({
            projectId: "project-a",
            jobs: [{ type: "pipeline.run.requested", payload: { runId: "p-1" } }],
          })

          const [claimed] = await queues.pipelines.claim({
            projectId: "project-a",
            workerId: "worker-1",
          })

          expect(claimed?.job.attempt).toBe(1)
          expect(claimed?.job.payload.runId).toBe("p-1")
          expect(claimed?.leaseId).toBeTruthy()
          expect(Date.parse(claimed!.leaseExpiresAt)).toBeGreaterThan(
            Date.parse(claimed!.claimedAt)
          )
        })
      })

      test("returns empty array when limit is 0 or negative", async () => {
        await withQueues(async (queues) => {
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })

          const zero = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            limit: 0,
          })
          const negative = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            limit: -5,
          })

          expect(zero).toEqual([])
          expect(negative).toEqual([])
        })
      })

      test("rejects non-positive leaseMs with QueueError", async () => {
        await withQueues(async (queues) => {
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })

          await expect(
            queues.syncRuns.claim({ projectId: "project-a", workerId: "w-1", leaseMs: 0 })
          ).rejects.toBeInstanceOf(QueueError)
          await expect(
            queues.syncRuns.claim({ projectId: "project-a", workerId: "w-1", leaseMs: -1 })
          ).rejects.toBeInstanceOf(QueueError)
        })
      })

      test("respects delayed visibility via availableAt", async () => {
        await withQueues(async (queues) => {
          const availableAt = new Date(Date.now() + shortLeaseMs + 20).toISOString()
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" }, availableAt }],
          })

          const before = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
          })
          await sleep(shortLeaseMs + 40)
          const after = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
          })

          expect(before).toHaveLength(0)
          expect(after).toHaveLength(1)
          expect(after[0]?.job.availableAt).toBe(availableAt)
        })
      })

      test("with a signal, waits for work and wakes when a job is enqueued", async () => {
        await withQueues(async (queues) => {
          let settled = false
          const claim = queues.syncRuns
            .claim({
              projectId: "project-a",
              workerId: "worker-1",
              signal: AbortSignal.timeout(4_000),
            })
            .finally(() => {
              settled = true
            })
          await sleep(50)
          expect(settled).toBe(false)

          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })

          expect((await claim).map((claimed) => claimed.job.payload.runId)).toEqual(["s-1"])
        })
      })

      test("with a signal, wakes when a delayed job comes due", async () => {
        await withQueues(async (queues) => {
          const availableAt = new Date(Date.now() + shortLeaseMs).toISOString()
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" }, availableAt }],
          })

          const claiming = queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            signal: AbortSignal.timeout(4_000),
          })
          await sleep(shortLeaseMs)
          const claimed = await claiming

          expect(claimed).toHaveLength(1)
          // claimedAt, not Date.now(): a claim that returned at once still settles after the sleep.
          expect(Date.parse(claimed[0]!.claimedAt)).toBeGreaterThanOrEqual(Date.parse(availableAt))
        })
      })

      // A provider may finish a blocking read before it sees the abort; BullMQ's lasts up to 5s.
      test("with a signal, returns empty once the signal aborts", async () => {
        await withQueues(async (queues) => {
          const waiting = new AbortController()
          const claim = queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            signal: waiting.signal,
          })
          await sleep(20)
          waiting.abort()

          expect(await claim).toEqual([])
        })
      }, 10_000)

      // A provider's blocking read may outlive the abort and bring a job back. To see this fail
      // on BullMQ, remove both `signal.aborted` checks that follow a fetch in `BullMqQueue.claim`.
      test("with a signal, hands out no job that arrives after the signal aborts", async () => {
        await withQueues(async (queues) => {
          const waiting = new AbortController()
          const claim = queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            signal: waiting.signal,
          })
          await sleep(50)
          waiting.abort()

          const [queued] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })

          expect(await claim).toEqual([])

          // Untouched: claimable at once, on its first attempt, due when it was enqueued.
          const next = await queues.syncRuns.claim({ projectId: "project-a", workerId: "worker-2" })
          expect(next.map((claimed) => claimed.job.id)).toEqual([queued!.id])
          expect(next[0]?.job.attempt).toBe(1)
          expect(next[0]?.job.availableAt).toBe(queued!.availableAt)
        })
      }, 10_000)

      test("isolates jobs across distinct projectIds", async () => {
        await withQueues(async (queues) => {
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "a-1" } }],
          })
          await queues.syncRuns.enqueue({
            projectId: "project-b",
            jobs: [{ type: "sync.run.requested", payload: { runId: "b-1" } }],
          })

          const claimedB = await queues.syncRuns.claim({
            projectId: "project-b",
            workerId: "worker-b",
            limit: 10,
          })

          expect(claimedB).toHaveLength(1)
          expect(claimedB[0]?.job.payload.runId).toBe("b-1")
          expect(claimedB[0]?.job.projectId).toBe("project-b")
        })
      })

      test("keeps every worker lane independent", async () => {
        await withQueues(async (queues) => {
          await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          await queues.pipelines.enqueue({
            projectId: "project-a",
            jobs: [{ type: "pipeline.run.requested", payload: { runId: "p-1" } }],
          })
          await queues.projections.enqueue({
            projectId: "project-a",
            jobs: [
              {
                type: "projection.run.requested",
                payload: { runId: "projection-run-1" },
              },
            ],
          })
          await queues.workflows.enqueue({
            projectId: "project-a",
            jobs: [
              {
                type: "workflow.run.requested",
                payload: { runId: "workflow-run-1" },
              },
            ],
          })
          await queues.agents.enqueue({
            projectId: "project-a",
            jobs: [
              {
                type: "agent.run.requested",
                payload: { runId: "agent-run-1" },
              },
            ],
          })

          const crossLane = await queues.pipelines.claim({
            projectId: "project-a",
            workerId: "pipeline-worker-1",
            limit: 10,
          })
          const projectionLane = await queues.projections.claim({
            projectId: "project-a",
            workerId: "projection-worker-1",
            limit: 10,
          })
          const workflowLane = await queues.workflows.claim({
            projectId: "project-a",
            workerId: "workflow-worker-1",
            limit: 10,
          })
          const agentLane = await queues.agents.claim({
            projectId: "project-a",
            workerId: "agent-worker-1",
            limit: 10,
          })
          const sameLane = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "sync-worker-1",
            limit: 10,
          })

          expect(crossLane).toHaveLength(1)
          expect(crossLane[0]?.job.payload.runId).toBe("p-1")
          expect(projectionLane).toHaveLength(1)
          expect(projectionLane[0]?.job.payload.runId).toBe("projection-run-1")
          expect(workflowLane).toHaveLength(1)
          expect(workflowLane[0]?.job.payload.runId).toBe("workflow-run-1")
          expect(agentLane).toHaveLength(1)
          expect(agentLane[0]?.job).toMatchObject({
            type: "agent.run.requested",
            payload: { runId: "agent-run-1" },
          })
          expect(sameLane).toHaveLength(1)
        })
      })
    })

    describe("complete", () => {
      test("removes the job from the lane permanently", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          const [claim] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
          })

          await queues.syncRuns.complete({
            projectId: "project-a",
            jobId: job!.id,
            leaseId: claim!.leaseId,
          })

          const later = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-2",
            limit: 10,
          })
          expect(later).toHaveLength(0)
        })
      })

      test("rejects a wrong leaseId with QueueError", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs * 10,
          })

          await expect(
            queues.syncRuns.complete({
              projectId: "project-a",
              jobId: job!.id,
              leaseId: "not-the-right-lease",
            })
          ).rejects.toBeInstanceOf(QueueError)
        })
      })
    })

    describe("retry", () => {
      test("reschedules the job and bumps attempt on next claim", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          const [firstClaim] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs,
          })

          const retryAt = new Date(Date.now() + retryRedeliveryMs).toISOString()
          await queues.syncRuns.retry({
            projectId: "project-a",
            jobId: job!.id,
            leaseId: firstClaim!.leaseId,
            availableAt: retryAt,
          })
          await sleep(retryRedeliveryMs + 30)
          const [secondClaim] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-2",
            leaseMs: shortLeaseMs,
          })

          expect(secondClaim?.job.id).toBe(job?.id)
          expect(secondClaim?.job.attempt).toBe(2)
        })
      })

      test("rejects invalid availableAt with QueueError", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          const [claim] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs * 10,
          })

          await expect(
            queues.syncRuns.retry({
              projectId: "project-a",
              jobId: job!.id,
              leaseId: claim!.leaseId,
              availableAt: "not-a-timestamp",
            })
          ).rejects.toBeInstanceOf(QueueError)
        })
      })
    })

    describe("fail", () => {
      test("marks the job as terminally failed", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.pipelines.enqueue({
            projectId: "project-a",
            jobs: [{ type: "pipeline.run.requested", payload: { runId: "p-1" } }],
          })
          const [claim] = await queues.pipelines.claim({
            projectId: "project-a",
            workerId: "pipeline-worker-1",
          })

          await queues.pipelines.fail({
            projectId: "project-a",
            jobId: job!.id,
            leaseId: claim!.leaseId,
            failure: TERMINAL_FAILURE,
          })

          const later = await queues.pipelines.claim({
            projectId: "project-a",
            workerId: "pipeline-worker-2",
            limit: 10,
          })
          expect(later).toHaveLength(0)
        })
      })
    })

    describe("renewLease", () => {
      test("extends the lease and returns an updated claim", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          const [claim] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs + 20,
          })

          const renewed = await queues.syncRuns.renewLease?.({
            projectId: "project-a",
            jobId: job!.id,
            leaseId: claim!.leaseId,
            leaseMs: shortLeaseMs * 5,
          })

          expect(renewed?.job.id).toBe(job?.id)
          expect(renewed?.leaseId).toBe(claim?.leaseId)
          expect(Date.parse(renewed!.leaseExpiresAt)).toBeGreaterThan(
            Date.parse(claim!.leaseExpiresAt)
          )
        })
      })

      test("returns null for an unknown job or a lease it does not hold", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs * 10,
          })

          const unknown = await queues.syncRuns.renewLease?.({
            projectId: "project-a",
            jobId: "00000000-0000-0000-0000-000000000000",
            leaseId: "no-such-lease",
            leaseMs: shortLeaseMs,
          })
          const mismatched = await queues.syncRuns.renewLease?.({
            projectId: "project-a",
            jobId: job!.id,
            leaseId: "not-the-right-lease",
            leaseMs: shortLeaseMs,
          })

          expect(unknown).toBeNull()
          expect(mismatched).toBeNull()
        })
      })
    })

    describe("redelivery", () => {
      test("redelivers after lease expiry and rejects completing the expired lease", async () => {
        await withQueues(async (queues) => {
          const [job] = await queues.syncRuns.enqueue({
            projectId: "project-a",
            jobs: [{ type: "sync.run.requested", payload: { runId: "s-1" } }],
          })
          const [first] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-1",
            leaseMs: shortLeaseMs,
          })

          await sleep(leaseExpiryRedeliveryMs)

          await expect(
            queues.syncRuns.complete({
              projectId: "project-a",
              jobId: job!.id,
              leaseId: first!.leaseId,
            })
          ).rejects.toBeInstanceOf(QueueError)
          const [second] = await queues.syncRuns.claim({
            projectId: "project-a",
            workerId: "worker-2",
            leaseMs: shortLeaseMs,
          })

          expect(first?.job.attempt).toBe(1)
          expect(second?.job.id).toBe(job?.id)
          expect(second!.job.attempt).toBeGreaterThanOrEqual(2)
        })
      })
    })

    describe("health", () => {
      // `sixb check` reports its queues row from this call. While the method was absent, that row
      // was a literal the command printed green.
      test("resolves against a reachable backend", async () => {
        await withQueues(async (queues) => {
          await expect(queues.health()).resolves.toBeUndefined()
        })
      })
    })

    describe("scope", () => {
      // Asserted rather than left to the type checker: a provider that declares the wrong scope is
      // a deployment that looks healthy and claims nothing.
      test("declares whether it can be shared across processes", async () => {
        await withQueues(async (queues) => {
          expect(["process", "shared"]).toContain(queues.scope)
        })
      })
    })
  })
}
