import { describe, expect, test } from "bun:test"
import type { SixbFailure } from "../errors/types"
import type { ProjectionMaterializationIdentity } from "../materialization/model"
import type { ExecutionStorage } from "../storage/executions"
import type {
  ProjectionRunClaim,
  ProjectionRunFailureCode,
  ProjectionRunStorage,
  QueueProjectionRunInput,
} from "../storage/projection-runs"
import { STALE_RUN_AFTER_MS } from "../storage/run-claim"
import { reclaimTestProjectionRun, takeTestProjectionRun } from "./projection-execution"

export interface ProjectionRunStorageContractContext<
  TStorage extends ProjectionRunStorage = ProjectionRunStorage,
> {
  readonly projectionRuns: TStorage
  readonly executions: ExecutionStorage
}

export interface ProjectionRunStorageContractSuiteOptions<
  TStorage extends ProjectionRunStorage = ProjectionRunStorage,
> {
  /** Factory that returns one isolated execution + projection-run store for each test. */
  readonly createStorage: () =>
    | ProjectionRunStorageContractContext<TStorage>
    | Promise<ProjectionRunStorageContractContext<TStorage>>
  readonly setup?: (context: ProjectionRunStorageContractContext<TStorage>) => void | Promise<void>
  readonly cleanup?: (
    context: ProjectionRunStorageContractContext<TStorage>
  ) => void | Promise<void>
}

const projectId = "contract-project"
const objectTarget = { objectTypeId: "Device" } as const

const failure = {
  code: "internal.unexpected",
  message: "Projection failed",
  retryable: false,
  at: "2026-06-01T12:00:00.000Z",
  details: { projectionId: "contract.devices", runId: "failed-run" },
} as const satisfies SixbFailure<ProjectionRunFailureCode>

const attemptFailure = {
  code: "storage.unavailable",
  message: "Storage is temporarily unavailable.",
  retryable: true,
  at: "2026-06-01T11:00:00.000Z",
} as const satisfies SixbFailure<ProjectionRunFailureCode>

const cancelled = {
  code: "runtime.cancelled",
  message: "Cancelled.",
  retryable: false,
  at: "2026-06-01T12:00:00.000Z",
} as const satisfies SixbFailure<"runtime.cancelled">

const replacementIdentity = {
  projectionId: "contract.devices",
  projectionKind: "object",
  protocol: "replacement",
  datasetVersion: {
    datasetId: "contract.devices",
    versionId: "version-1",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  ontologyRevision: "ontology-1",
  projectionRevision: "projection-1",
  ownershipHash: "ownership-1",
} as const satisfies ProjectionMaterializationIdentity

const telemetryIdentity = {
  projectionId: "contract.temperatures",
  projectionKind: "telemetry",
  protocol: "telemetry",
  datasetVersion: {
    datasetId: "contract.readings",
    versionId: "version-1",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  ontologyRevision: "ontology-1",
  projectionRevision: "projection-telemetry-1",
  ownershipHash: "ownership-telemetry-1",
} as const satisfies ProjectionMaterializationIdentity

/** Runs the single durable, fenced projection-run lifecycle against a provider. */
export function runProjectionRunStorageContractSuite<TStorage extends ProjectionRunStorage>(
  label: string,
  options: ProjectionRunStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (
    body: (context: ProjectionRunStorageContractContext<TStorage>) => Promise<void>
  ): Promise<void> => {
    const context = await options.createStorage()
    try {
      await options.setup?.(context)
      await body(context)
    } finally {
      await options.cleanup?.(context)
    }
  }

  describe(label, () => {
    test("admits a queued run only after its durable execution exists", async () => {
      await withStorage(async (context) => {
        const input = replacementInput("queued-run")
        await expect(
          context.projectionRuns.queue({
            ...input,
            executionId: "missing-execution",
          })
        ).rejects.toThrow()

        const wrongSourceExecutionId = "execution:wrong-source"
        await context.executions.create({
          id: wrongSourceExecutionId,
          projectId: input.projectId,
          executor: { type: "primitive", kind: "projection", runId: input.id },
          source: { type: "event", eventId: "wrong-source" },
          correlationId: input.id,
          authorizationRef: {
            type: "trustedPrimitive",
            primitive: { kind: "projection", id: input.identity.projectionId, runId: input.id },
          },
        })
        await expect(
          context.projectionRuns.queue({
            ...input,
            executionId: wrongSourceExecutionId,
          })
        ).rejects.toThrow("does not authorize Projection run")

        const admission = await admitProjectionRun(context, input)
        await expect(
          context.projectionRuns.getById({ projectId: input.projectId, id: input.id })
        ).resolves.toMatchObject({
          id: input.id,
          executionId: admission.executionId,
          status: "queued",
          attempt: 0,
        })
      })
    })

    test("lists failed runs by the code of their failure", async () => {
      await withStorage(async (context) => {
        const input = replacementInput("failed-by-code")
        await admitProjectionRun(context, input)
        const claim = await takeTestProjectionRun(context.projectionRuns, input)
        await context.projectionRuns.finish({
          ...executionInput(claim),
          protocol: "replacement",
          status: "failed",
          error: failure,
        })

        const failedWith = (errorCodes: ProjectionRunFailureCode[]) =>
          context.projectionRuns.list({
            projectId: input.projectId,
            statuses: ["failed"],
            errorCodes,
          })
        await expect(failedWith(["internal.unexpected"])).resolves.toMatchObject({
          runs: [{ id: input.id }],
          total: 1,
        })
        await expect(failedWith(["projection.execution_failed"])).resolves.toMatchObject({
          total: 0,
        })
        await expect(failedWith([])).resolves.toMatchObject({ total: 0 })
      })
    })

    test("keeps the failure of a retried attempt until the run ends", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("retried-run")
        await admitProjectionRun(context, input)
        const first = await takeTestProjectionRun(storage, input)

        const failed = await storage.recordAttemptFailure({
          ...executionInput(first),
          error: attemptFailure,
        })
        expect(failed).toMatchObject({ status: "running", error: attemptFailure })

        const second = await reclaimTestProjectionRun(storage, {
          projectId,
          execution: first.execution,
        })
        expect(second.run).toMatchObject({ attempt: 2, error: attemptFailure })
        await expect(
          storage.recordAttemptFailure({ ...executionInput(first), error: failure })
        ).rejects.toThrow("execution token is stale")
        await expect(
          storage.recordAttemptFailure({
            ...executionInput(second),
            error: { ...failure, code: "dataset.not_found" } as never,
          })
        ).rejects.toThrow("code is not allowed by this failure contract")

        const succeeded = await storage.finish({
          ...executionInput(second),
          protocol: "replacement",
          status: "succeeded",
        })
        expect(succeeded).toMatchObject({ status: "succeeded" })
        expect(succeeded.error).toBeUndefined()
        await expect(
          storage.recordAttemptFailure({ ...executionInput(second), error: failure })
        ).rejects.toThrow("already terminal")
      })
    })

    test("finds the newest later run that still stands to replace a source", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const current = replacementInput("current-run")
        const earlier = versionedReplacementInput("earlier-run", "version-0", "2025-12-31")
        const later = versionedReplacementInput("later-run", "version-2", "2026-01-02")
        const latest = versionedReplacementInput("latest-run", "version-3", "2026-01-03")
        const otherProjection = {
          ...versionedReplacementInput("other-projection-run", "version-4", "2026-01-04"),
          identity: {
            ...versionedReplacementInput("other", "version-4", "2026-01-04").identity,
            projectionId: "contract.rooms",
          },
        }
        // Queued in the order the claims below take them: superseding reads dataset versions only.
        for (const [minute, input] of [
          latest,
          later,
          current,
          earlier,
          otherProjection,
        ].entries()) {
          await admitProjectionRun(context, input, queuedAt(minute))
        }
        const superseding = () => storage.findSupersedingRun({ projectId, id: current.id })

        await expect(superseding()).resolves.toMatchObject({ id: latest.id, status: "queued" })
        await expect(storage.findSupersedingRun({ projectId, id: latest.id })).resolves.toBeNull()

        // A run that failed or was cancelled replaces nothing, so it supersedes nothing either.
        await finishClaimed(context, latest, "failed")
        await expect(superseding()).resolves.toMatchObject({ id: later.id })
        await finishClaimed(context, later, "cancelled")
        await expect(superseding()).resolves.toBeNull()

        const telemetry = {
          id: "telemetry-run",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 2,
        } as const
        await admitProjectionRun(context, telemetry)
        await expect(
          storage.findSupersedingRun({ projectId, id: telemetry.id })
        ).resolves.toBeNull()
        await expect(storage.findSupersedingRun({ projectId, id: "missing-run" })).rejects.toThrow(
          "not found"
        )
      })
    })

    test("ends a superseded run without a failure and never reports it as the latest", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const stale = replacementInput("stale-run")
        const newer = versionedReplacementInput("newer-run", "version-2", "2026-01-02")
        await admitProjectionRun(context, stale, queuedAt(0))
        await admitProjectionRun(context, newer, queuedAt(1))
        // Started after the newer run was queued, so it is the most recent by activity.
        // Removal proof: drop the superseded filter from listLatestByProjectionIds.
        const claim = await takeTestProjectionRun(storage, stale)

        const superseded = await storage.finish({
          ...executionInput(claim),
          protocol: "replacement",
          status: "superseded",
        })

        expect(superseded).toMatchObject({ status: "superseded", attempt: 1 })
        expect(superseded.error).toBeUndefined()
        expect(superseded.finishedAt).toBeInstanceOf(Date)
        await expect(
          storage.listLatestByProjectionIds({
            projectId,
            projectionIds: [replacementIdentity.projectionId],
          })
        ).resolves.toMatchObject({ runs: [{ id: newer.id, status: "queued" }] })
        await expect(storage.list({ projectId, statuses: ["superseded"] })).resolves.toMatchObject({
          runs: [{ id: stale.id }],
          total: 1,
        })

        const telemetry = {
          id: "telemetry-run",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 2,
        } as const
        await admitProjectionRun(context, telemetry)
        const telemetryClaim = await takeTestProjectionRun(storage, telemetry)
        await expect(
          storage.finish({
            ...executionInput(telemetryClaim),
            protocol: "telemetry",
            status: "superseded",
          } as never)
        ).rejects.toThrow("cannot be superseded")
      })
    })

    test("keeps one run while reclaim rotates its execution and fences every stale write", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("fenced-run")
        await admitProjectionRun(context, input)
        const stale = await takeTestProjectionRun(storage, input)
        const current = await reclaimTestProjectionRun(storage, {
          projectId,
          execution: stale.execution,
        })

        expect(stale.run).toMatchObject({ id: input.id, attempt: 1, status: "running" })
        expect(current.run).toMatchObject({ id: input.id, attempt: 2, status: "running" })
        expect(current.execution.executionToken).not.toBe(stale.execution.executionToken)
        expect(current.run).not.toHaveProperty("executionToken")
        expect(await storage.getById({ projectId, id: input.id })).toMatchObject({
          identity: replacementIdentity,
          target: objectTarget,
          progress: { sourceRowsRead: 0, sourceRowsSkipped: 0 },
        })

        await expect(storage.lockForMaterialization(executionInput(stale))).rejects.toThrow(
          "execution token is stale"
        )
        await expect(
          storage.update({
            ...executionInput(stale),
            progress: { sourceRowsRead: 1 },
          })
        ).rejects.toThrow("execution token is stale")
        await expect(
          storage.finish({
            ...executionInput(stale),
            protocol: "replacement",
            status: "cancelled",
          })
        ).rejects.toThrow("execution token is stale")

        await expect(
          storage.update({
            ...executionInput(current),
            progress: { sourceRowsRead: 3 },
          })
        ).resolves.toMatchObject({ progress: { sourceRowsRead: 3 } })
      })
    })

    // Reproduce: drop the `ORDER BY` from the claim, or the project filter; another run comes first.
    test("a claim takes the oldest ready run of its project, under a lease", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const at = queuedAt
        const newer = versionedReplacementInput("newer-run", "version-2", "2026-01-02")
        const older = versionedReplacementInput("older-run", "version-3", "2026-01-03")
        const elsewhere = { ...replacementInput("elsewhere-run"), projectId: "project-b" } as const
        const ended = versionedReplacementInput("ended-run", "version-4", "2026-01-04")
        await admitProjectionRun(context, newer, at(2))
        await admitProjectionRun(context, older, at(1))
        await admitProjectionRun(context, elsewhere, at(0))
        await admitProjectionRun(context, ended, at(0))
        await finishClaimed(context, ended, "cancelled")

        const before = Date.now()
        const first = await storage.claimNext({ projectId })
        expect(first).toMatchObject({
          outcome: "started",
          run: { id: "older-run", status: "running", attempt: 1 },
        })
        expect(first?.run.execution.token).toEqual(expect.any(String))
        expect(first?.run.execution.leaseExpiresAt.getTime()).toBeGreaterThan(before)

        // The other run of the projection waits for this one to end.
        expect(await storage.claimNext({ projectId })).toBeNull()
      })
    })

    // Reproduce: drop the projection's `group` from the store's run table; the second replacement
    // run is claimed beside the first.
    test("one replacement run of a projection runs at a time; telemetry runs side by side", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const first = versionedReplacementInput("first-run", "version-2", "2026-01-02")
        const second = versionedReplacementInput("second-run", "version-3", "2026-01-03")
        const readings = telemetryRunInput("readings-run", "version-1", "2026-01-01")
        const moreReadings = telemetryRunInput("more-readings-run", "version-2", "2026-01-02")
        const rooms = otherProjectionInput("rooms-run", "contract.rooms")
        await admitProjectionRun(context, first, queuedAt(0))
        await admitProjectionRun(context, second, queuedAt(1))
        await admitProjectionRun(context, readings, queuedAt(2))
        await admitProjectionRun(context, moreReadings, queuedAt(3))
        await admitProjectionRun(context, rooms, queuedAt(4))

        const taken = await storage.claimNext({ projectId })
        expect(taken?.run.id).toBe("first-run")
        const ids = []
        for (let claim = await storage.claimNext({ projectId }); claim;) {
          ids.push(claim.run.id)
          claim = await storage.claimNext({ projectId })
        }
        expect(ids).toEqual(["readings-run", "more-readings-run", "rooms-run"])

        // A lapsed lease still holds the projection: the run it held resumes first.
        const held = { projectId, id: first.id, executionToken: taken?.run.execution.token ?? "" }
        await storage.handBack({ ...held, spentAttempt: true })
        const resumed = await storage.claimNext({ projectId })
        expect(resumed).toMatchObject({ outcome: "resumed", run: { id: "first-run" } })

        await storage.finish({
          projectId,
          id: first.id,
          identity: first.identity,
          executionToken: resumed?.run.execution.token ?? "",
          protocol: "replacement",
          status: "succeeded",
        })
        await expect(storage.claimNext({ projectId })).resolves.toMatchObject({
          outcome: "started",
          run: { id: "second-run" },
        })
      })
    })

    // Reproduce: return the stored record from `claimNext` in place of the public one.
    test("shows the token only to the claim that took the run", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("private-token-run")
        await admitProjectionRun(context, input)

        const taken = await storage.claimNext({ projectId })
        const token = taken?.run.execution.token as string
        await storage.handBack({
          projectId,
          id: input.id,
          executionToken: token,
          spentAttempt: true,
        })

        const stored = await storage.getById({ projectId, id: input.id })
        expect(stored).not.toHaveProperty("executionToken")
        expect(stored).not.toHaveProperty("availableAt")
        expect(JSON.stringify(stored)).not.toContain(token)
      })
    })

    // Reproduce: lock every candidate at once in the claim; the claims that wait come back empty.
    test("concurrent claims take different runs", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        await Promise.all(
          ["2", "3", "4"].map((day) =>
            admitProjectionRun(context, otherProjectionInput(`run-${day}`, `contract.${day}`))
          )
        )

        const claims = await Promise.all([1, 2, 3, 4].map(() => storage.claimNext({ projectId })))

        const ids = claims.flatMap((claim) => (claim ? [claim.run.id] : []))
        expect(ids.sort()).toEqual(["run-2", "run-3", "run-4"])
      })
    })

    test("renewing keeps the run only for the execution that holds it", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("renewed-run")
        await admitProjectionRun(context, input)

        const taken = await storage.claimNext({ projectId })
        const token = taken?.run.execution.token as string
        const lease = taken?.run.execution.leaseExpiresAt as Date
        const held = { projectId, id: input.id, executionToken: token }

        await expect(storage.renew(held)).resolves.toBe(true)
        const renewed = await storage.getById({ projectId, id: input.id })
        expect(renewed?.leaseExpiresAt?.getTime()).toBeGreaterThanOrEqual(lease.getTime())
        await expect(storage.renew({ ...held, executionToken: "stale" })).resolves.toBe(false)

        await storage.finish({
          projectId,
          id: input.id,
          identity: replacementIdentity,
          executionToken: token,
          protocol: "replacement",
          status: "succeeded",
        })
        await expect(storage.renew(held)).resolves.toBe(false)
      })
    })

    // Reproduce: drop `available_at` from the claim; the failed run is taken again at once. Or
    // require `attempt >= 1` of a running row again; the attempt a stop gives back cannot be stored.
    test("a hand-back lets the next claim resume the run, with its progress", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("handed-back-run")
        await admitProjectionRun(context, input)
        const first = await storage.claimNext({ projectId })
        const firstToken = first?.run.execution.token as string
        const firstHeld = { projectId, id: input.id, identity: replacementIdentity }
        await storage.update({
          ...firstHeld,
          executionToken: firstToken,
          progress: { sourceRowsRead: 4 },
        })

        // A stopped worker's attempt is given back, and the run is ready again at once.
        await expect(
          storage.handBack({
            projectId,
            id: input.id,
            executionToken: firstToken,
            spentAttempt: false,
          })
        ).resolves.toBe(true)
        const resumed = await storage.claimNext({ projectId })
        expect(resumed).toMatchObject({
          outcome: "resumed",
          run: { id: input.id, attempt: 1, progress: { sourceRowsRead: 4 } },
        })
        expect(resumed?.run.startedAt).toEqual(first?.run.startedAt)
        expect(resumed?.run.execution.token).not.toBe(firstToken)
        await expect(
          storage.renew({ projectId, id: input.id, executionToken: firstToken })
        ).resolves.toBe(false)

        // A failed attempt stays spent, and waits before a claim may take it.
        await storage.handBack({
          projectId,
          id: input.id,
          executionToken: resumed?.run.execution.token as string,
          spentAttempt: true,
          retryAfterMs: 60_000,
        })
        expect(await storage.claimNext({ projectId })).toBeNull()
        // A renewal sent before the hand-back that lands after it holds nothing. Reproduce: drop
        // the live-lease bound from `renew`; this renews the lease the hand-back ended.
        await expect(
          storage.renew({
            projectId,
            id: input.id,
            executionToken: resumed?.run.execution.token as string,
          })
        ).resolves.toBe(false)
        await expect(storage.getById({ projectId, id: input.id })).resolves.toMatchObject({
          status: "running",
          attempt: 1,
        })

        // A hand-back from a token that no longer holds the run changes nothing.
        await expect(
          storage.handBack({
            projectId,
            id: input.id,
            executionToken: firstToken,
            spentAttempt: false,
          })
        ).resolves.toBe(false)
        await expect(storage.getById({ projectId, id: input.id })).resolves.toMatchObject({
          attempt: 1,
        })
      })
    })

    test("a cancel ends a queued run, and one of telemetry, whoever holds them", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const cancelledAt = new Date("2100-06-01T12:00:00.000Z")
        await admitProjectionRun(context, replacementInput("queued-run"))
        await expect(
          storage.cancel({ projectId, id: "queued-run", cancelledAt, error: cancelled })
        ).resolves.toMatchObject({
          outcome: "cancelled",
          run: { status: "cancelled", finishedAt: cancelledAt, error: cancelled },
        })
        expect(await storage.claimNext({ projectId })).toBeNull()

        await admitProjectionRun(context, replacementInput("held-run"))
        const taken = await storage.claimNext({ projectId })
        const executionToken = taken?.run.execution.token as string
        const held = { projectId, id: "held-run", executionToken }
        await expect(
          storage.cancel({ projectId, id: "held-run", cancelledAt, error: cancelled })
        ).resolves.toMatchObject({ outcome: "cancelled" })
        await expect(storage.renew(held)).resolves.toBe(false)
        const run = await storage.getById({ projectId, id: "held-run" })
        expect(run).toMatchObject({ status: "cancelled", startedAt: taken?.run.startedAt })
        expect(run?.leaseExpiresAt).toBeUndefined()

        await expect(
          storage.cancel({ projectId, id: "held-run", cancelledAt, error: cancelled })
        ).resolves.toEqual({ outcome: "ended", run: run as NonNullable<typeof run> })
      })
    })

    // Reproduce: let `lockForMaterialization` pass a run whose lease is over. A cancel then waits
    // for as long as the run has a commit open (README.md of `@sixb/pg`, "Run fences").
    test("an interrupted run starts no other commit, but its execution can still end it", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("interrupted-run")
        await admitProjectionRun(context, input)
        await expect(storage.interrupt({ projectId, id: input.id })).resolves.toBe(false)
        const taken = await storage.claimNext({ projectId })
        const held = {
          projectId,
          id: input.id,
          identity: replacementIdentity,
          executionToken: taken?.run.execution.token as string,
        }
        await expect(storage.lockForMaterialization(held)).resolves.toMatchObject({ id: input.id })

        await expect(storage.interrupt({ projectId, id: input.id })).resolves.toBe(true)

        const refused = await storage.lockForMaterialization(held).catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(Error)
        await expect(storage.renew(held)).resolves.toBe(false)
        // Left for the cancel that follows, not for the next claim.
        expect(await storage.claimNext({ projectId })).toBeNull()
        await expect(
          storage.lockForMaterialization(held, { updatesRun: true })
        ).resolves.toMatchObject({ id: input.id, status: "running" })
      })
    })

    // Reproduce: drop `keepsAttemptError` from the store's run table; the claim clears the error.
    test("a claim keeps the failure of the attempt before it", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("failed-attempt-run")
        await admitProjectionRun(context, input)
        const first = await storage.claimNext({ projectId })
        const token = first?.run.execution.token as string
        await storage.recordAttemptFailure({
          projectId,
          id: input.id,
          identity: replacementIdentity,
          executionToken: token,
          error: attemptFailure,
        })
        await storage.handBack({
          projectId,
          id: input.id,
          executionToken: token,
          spentAttempt: true,
        })

        await expect(storage.claimNext({ projectId })).resolves.toMatchObject({
          outcome: "resumed",
          run: { attempt: 2, error: attemptFailure },
        })
      })
    })

    // Reproduce: give projection runs the stale bound the other run tables have (drop
    // `neverStale` from the table, or from `selectClaimCandidates`'s options); the week-old run is
    // never claimed, and no newer version may ever come to supersede it.
    test("a claim takes a queued run however long ago it was queued", async () => {
      await withStorage(async (context) => {
        const weekOld = new Date(Date.now() - STALE_RUN_AFTER_MS - 60_000)
        await admitProjectionRun(context, replacementInput("week-old-run"), weekOld)

        await expect(context.projectionRuns.claimNext({ projectId })).resolves.toMatchObject({
          outcome: "started",
          run: { id: "week-old-run" },
        })
      })
    })

    test("rejects identity drift when a run locks for materialization", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("identity-run")
        await admitProjectionRun(context, input)
        const claim = await takeTestProjectionRun(storage, input)
        const changedIdentity = { ...replacementIdentity, ownershipHash: "different-ownership" }

        await expect(
          storage.lockForMaterialization({
            ...executionInput(claim),
            identity: changedIdentity,
          })
        ).rejects.toThrow("identity does not match")
      })
    })

    test("keeps physical progress monotone and internally consistent", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        await admitProjectionRun(context, replacementInput("progress-run"))
        const claim = await takeTestProjectionRun(storage, replacementInput("progress-run"))
        const execution = executionInput(claim)
        await expect(
          storage.update({
            ...execution,
            progress: { sourceRowsRead: 1, sourceRowsSkipped: 2 },
          })
        ).rejects.toThrow("sourceRowsSkipped must not exceed sourceRowsRead")
        await storage.update({
          ...execution,
          progress: { sourceRowsRead: 5, sourceRowsSkipped: 1 },
        })
        await expect(
          storage.update({ ...execution, progress: { sourceRowsRead: 4 } })
        ).rejects.toThrow("must not decrease")
      })
    })

    // Reproduce: drop `last_progress_attempt` from the store's progress update; the second
    // attempt's progress is recorded under the first.
    test("records when a run last read further, and in which attempt", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("last-progress-run")
        await admitProjectionRun(context, input)
        const first = await takeTestProjectionRun(storage, input)
        expect(first.run.lastProgress).toBeUndefined()

        const before = Date.now()
        const read = await storage.update({
          ...executionInput(first),
          progress: { sourceRowsRead: 3 },
        })
        expect(read.lastProgress?.attempt).toBe(1)
        const at = read.lastProgress?.at.getTime() ?? 0
        expect(at).toBeGreaterThanOrEqual(before - 1_000)

        // Reading again what it had read is no progress.
        const again = await storage.update({
          ...executionInput(first),
          progress: { sourceRowsRead: 3 },
        })
        expect(again.lastProgress).toEqual(read.lastProgress)

        const second = await reclaimTestProjectionRun(storage, {
          projectId,
          execution: first.execution,
        })
        expect(second.run).toMatchObject({ attempt: 2, lastProgress: read.lastProgress })

        const further = await storage.update({
          ...executionInput(second),
          progress: { sourceRowsRead: 4 },
        })
        expect(further.lastProgress?.attempt).toBe(2)
      })
    })

    test("records that an attempt got further when it commits, whatever it read", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = replacementInput("committed-progress-run")
        await admitProjectionRun(context, input)
        const first = await takeTestProjectionRun(storage, input)
        const read = { progress: { sourceRowsRead: 3 } }
        await storage.update({ ...executionInput(first), ...read })

        const second = await reclaimTestProjectionRun(storage, {
          projectId,
          execution: first.execution,
        })
        const committed = await storage.update({
          ...executionInput(second),
          ...read,
          committed: true,
        })
        expect(committed.lastProgress?.attempt).toBe(2)
      })
    })

    test("persists independent incremental progress across reclaim without a physical-row floor", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        await admitProjectionRun(context, replacementInput("delta-progress"))
        const first = await takeTestProjectionRun(storage, replacementInput("delta-progress"))
        const updated = await storage.update({
          ...executionInput(first),
          progress: { sourceChangesRead: 12 },
        })
        expect(updated.progress).toEqual({
          sourceRowsRead: 0,
          sourceRowsSkipped: 0,
          sourceChangesRead: 12,
        })
        const second = await reclaimTestProjectionRun(storage, {
          projectId,
          execution: first.execution,
        })
        expect(second.run.progress).toEqual(updated.progress)
        await expect(
          storage.update({ ...executionInput(first), progress: { sourceChangesRead: 13 } })
        ).rejects.toThrow()
        await expect(
          storage.update({ ...executionInput(second), progress: { sourceChangesRead: 11 } })
        ).rejects.toThrow("must not decrease")
        const fallback = await storage.update({
          ...executionInput(second),
          progress: { sourceRowsRead: 2 },
        })
        expect(fallback.progress).toEqual({
          sourceRowsRead: 2,
          sourceRowsSkipped: 0,
          sourceChangesRead: 12,
        })
      })
    })

    test("rejects immutable dataset-version metadata reuse", async () => {
      await withStorage(async (context) => {
        await admitProjectionRun(context, replacementInput("dataset-metadata-first"))
        await expect(
          admitProjectionRun(context, {
            ...replacementInput("dataset-metadata-conflict"),
            identity: {
              ...replacementIdentity,
              datasetVersion: {
                ...replacementIdentity.datasetVersion,
                createdAt: "2026-01-02T00:00:00.000Z",
              },
            },
          })
        ).rejects.toThrow("immutable dataset version id with different metadata")
      })
    })

    test("advances telemetry in contiguous fixed physical batches", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = {
          id: "telemetry-run",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 3,
        } as const
        await admitProjectionRun(context, input)
        const claim = await takeTestProjectionRun(storage, input)
        const execution = executionInput(claim)
        expect(claim.run).toMatchObject({
          telemetryCheckpoint: {
            fixedBatchSize: 3,
            nextBatchOrdinal: 0,
            nextRowOffset: 0,
            inputExhausted: false,
          },
        })
        await expect(
          storage.update({ ...execution, progress: { sourceRowsRead: 1 } })
        ).rejects.toThrow("can only advance with its checkpoint")

        await storage.advanceTelemetryCheckpoint({
          ...execution,
          batchOrdinal: 0,
          batchRowCount: 3,
          batchRowsSkipped: 1,
          inputExhausted: false,
        })
        await expect(
          storage.advanceTelemetryCheckpoint({
            ...execution,
            batchOrdinal: 2,
            batchRowCount: 1,
            batchRowsSkipped: 0,
            inputExhausted: true,
          })
        ).rejects.toThrow("expected batch ordinal 1")
        await expect(
          storage.advanceTelemetryCheckpoint({
            ...execution,
            batchOrdinal: 1,
            batchRowCount: 1,
            batchRowsSkipped: 0,
            inputExhausted: false,
          })
        ).rejects.toThrow("partial non-final batch")

        const exhausted = await storage.advanceTelemetryCheckpoint({
          ...execution,
          batchOrdinal: 1,
          batchRowCount: 2,
          batchRowsSkipped: 1,
          inputExhausted: true,
        })
        expect(exhausted).toMatchObject({
          progress: { sourceRowsRead: 5, sourceRowsSkipped: 2 },
          telemetryCheckpoint: { nextBatchOrdinal: 2, nextRowOffset: 5, inputExhausted: true },
        })
      })
    })

    // Red proof: let a later batch start anywhere in `advanceProjectionTelemetry`; the second
    // rejection below must fail.
    test("starts telemetry past rows already applied with its first batch only", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = {
          id: "telemetry-run-after-base",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 3,
        } as const
        await admitProjectionRun(context, input)
        const execution = executionInput(await takeTestProjectionRun(storage, input))

        const first = await storage.advanceTelemetryCheckpoint({
          ...execution,
          batchOrdinal: 0,
          batchRowOffset: 10,
          batchRowCount: 3,
          batchRowsSkipped: 0,
          inputExhausted: false,
        })
        expect(first).toMatchObject({
          progress: { sourceRowsRead: 3 },
          telemetryCheckpoint: { nextBatchOrdinal: 1, nextRowOffset: 13 },
        })

        await expect(
          storage.advanceTelemetryCheckpoint({
            ...execution,
            batchOrdinal: 1,
            batchRowOffset: 20,
            batchRowCount: 1,
            batchRowsSkipped: 0,
            inputExhausted: true,
          })
        ).rejects.toThrow("expected a batch at row 13")

        const last = await storage.advanceTelemetryCheckpoint({
          ...execution,
          batchOrdinal: 1,
          batchRowOffset: 13,
          batchRowCount: 1,
          batchRowsSkipped: 0,
          inputExhausted: true,
        })
        expect(last).toMatchObject({
          progress: { sourceRowsRead: 4 },
          telemetryCheckpoint: { nextBatchOrdinal: 2, nextRowOffset: 14, inputExhausted: true },
        })
        expect(await storage.getById({ projectId, id: input.id })).toMatchObject({
          progress: { sourceRowsRead: 4 },
          telemetryCheckpoint: { nextRowOffset: 14 },
        })
      })
    })

    // Red proof: drop any condition of `listTelemetryWriters`, and one of the runs left out appears.
    test("lists the runs that wrote telemetry since the last complete one began", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const runs: { readonly id: string }[] = []
        const admit = async (id: string, identity: TelemetryIdentity = telemetryIdentity) => {
          const input = {
            id,
            projectId,
            identity,
            target: objectTarget,
            fixedBatchSize: 1,
          } as const
          await admitProjectionRun(context, input, queuedAt(runs.push(input)))
          return input
        }
        const start = async (id: string, identity?: TelemetryIdentity) =>
          takeTestProjectionRun(storage, await admit(id, identity))
        const write = (claim: ProjectionRunClaim, inputExhausted: boolean) =>
          storage.advanceTelemetryCheckpoint({
            ...executionInput(claim),
            batchOrdinal: 0,
            batchRowCount: 1,
            batchRowsSkipped: 0,
            inputExhausted,
          })
        const succeed = (claim: ProjectionRunClaim, finishedAt: Date) =>
          storage.finish({
            ...executionInput(claim),
            protocol: "telemetry",
            status: "succeeded",
            inputExhausted: true,
            finishedAt,
          })
        const writers = async (id: string) =>
          (await storage.listTelemetryWriters({ projectId, id })).map((run) => run.id).sort()

        const before = await start("before")
        await write(before, true)
        expect(await writers("before")).toEqual([])
        await succeed(before, before.run.startedAt!)
        // The store's clock dates the starts: the next ones must come later than this end.
        await new Promise((resolve) => setTimeout(resolve, 5))

        const late = await start("late")
        const silent = await start("silent")
        const unfinished = await start("unfinished")
        await write(unfinished, false)
        expect(await writers("silent")).toEqual(["before", "unfinished"])

        await new Promise((resolve) => setTimeout(resolve, 5))
        const last = await start("last")
        const after = new Date(last.run.startedAt!.getTime() + 1_000)
        await write(last, true)
        await succeed(last, after)
        await write(late, false)
        await storage.finish({
          ...executionInput(late),
          protocol: "telemetry",
          status: "cancelled",
          finishedAt: after,
        })
        await succeed(silent, after)

        const other = await start("other", {
          ...telemetryIdentity,
          projectionId: "contract.other-telemetry",
        })
        await write(other, true)
        await admit("next")
        expect(await writers("next")).toEqual(["last", "late", "unfinished"])
        expect(await writers("other")).toEqual([])
      })
    })

    test("keeps a missing target until the batch it blocks commits", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = {
          id: "telemetry-missing-target-run",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 2,
        } as const
        await admitProjectionRun(context, input)
        const claim = await takeTestProjectionRun(storage, input)
        const execution = executionInput(claim)
        const firstSeenAt = new Date("2026-06-01T12:00:00.000Z")
        const missingTarget = {
          objectTypeId: "Device",
          objectId: "missing-device",
          batchOrdinal: 0,
          firstSeenAt,
        }

        const waiting = await storage.recordMissingTarget({ ...execution, missingTarget })
        expect(waiting.missingTarget).toEqual(missingTarget)
        expect(
          (await storage.getById({ projectId, id: "telemetry-missing-target-run" }))?.missingTarget
        ).toEqual(missingTarget)

        // A wait anchored to a batch the run has already passed would outlive the progress that
        // resolved it, so it is refused rather than stored.
        await expect(
          storage.recordMissingTarget({
            ...execution,
            missingTarget: { ...missingTarget, batchOrdinal: 1 },
          })
        ).rejects.toThrow("cannot wait on batch 1")

        // A run can only wait on the object type it writes: nothing else can appear in its
        // telemetry. Refused here so an adapter never has to rely on its own CHECK for it.
        await expect(
          storage.recordMissingTarget({
            ...execution,
            missingTarget: { ...missingTarget, objectTypeId: "Building" },
          })
        ).rejects.toThrow("cannot wait on 'Building'")

        // The whole wait or none of it. A half-written one reads as waiting since the epoch, or
        // waiting for nothing, and both decide a run's fate.
        for (const partial of [
          { objectId: "" },
          { objectTypeId: "" },
          { firstSeenAt: new Date(Number.NaN) },
        ]) {
          await expect(
            storage.recordMissingTarget({
              ...execution,
              missingTarget: { ...missingTarget, ...partial },
            })
          ).rejects.toThrow()
        }

        // The write is last-wins; keeping the original start is the worker's rule, which only
        // records when the object or the batch changes. An adapter that merged instead would
        // make that rule unenforceable.
        const rerecorded = await storage.recordMissingTarget({
          ...execution,
          missingTarget: { ...missingTarget, firstSeenAt: new Date("2026-06-01T12:01:00.000Z") },
        })
        expect(rerecorded.missingTarget?.firstSeenAt).toEqual(new Date("2026-06-01T12:01:00.000Z"))

        const advanced = await storage.advanceTelemetryCheckpoint({
          ...execution,
          batchOrdinal: 0,
          batchRowCount: 2,
          batchRowsSkipped: 0,
          inputExhausted: true,
        })
        expect(advanced.missingTarget).toBeUndefined()
      })
    })

    test("requires and records explicit telemetry EOF with terminal success", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const input = {
          id: "empty-telemetry-run",
          projectId,
          identity: telemetryIdentity,
          target: objectTarget,
          fixedBatchSize: 10,
        } as const
        await admitProjectionRun(context, input)
        const claim = await takeTestProjectionRun(storage, input)

        await expect(
          storage.finish({
            ...executionInput(claim),
            protocol: "telemetry",
            status: "succeeded",
          } as Parameters<ProjectionRunStorage["finish"]>[0])
        ).rejects.toThrow("cannot succeed before input exhaustion")
        await expect(storage.getById({ projectId, id: claim.run.id })).resolves.toMatchObject({
          status: "running",
          telemetryCheckpoint: { inputExhausted: false },
        })

        const finished = await storage.finish({
          ...executionInput(claim),
          protocol: "telemetry",
          status: "succeeded",
          inputExhausted: true,
        })
        expect(finished).toMatchObject({
          status: "succeeded",
          progress: { sourceRowsRead: 0 },
          telemetryCheckpoint: { inputExhausted: true },
        })
        await expect(storage.lockForMaterialization(executionInput(claim))).rejects.toThrow(
          "already terminal"
        )
      })
    })

    test("validates, detaches, and persists scoped failures", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        await admitProjectionRun(context, replacementInput("failed-run"))
        const claim = await takeTestProjectionRun(storage, replacementInput("failed-run"))
        const finished = await storage.finish({
          ...executionInput(claim),
          protocol: "replacement",
          status: "failed",
          finishedAt: new Date(failure.at),
          error: failure,
        })

        expect(finished).toMatchObject({
          status: "failed",
          finishedAt: new Date(failure.at),
          error: failure,
        })
        expect(finished.error).not.toBe(failure)
        await expect(storage.getById({ projectId, id: "failed-run" })).resolves.toMatchObject({
          error: failure,
        })

        await admitProjectionRun(context, replacementInput("invalid-failure-run"))
        const invalid = await takeTestProjectionRun(
          storage,
          replacementInput("invalid-failure-run")
        )
        await expect(
          storage.finish({
            ...executionInput(invalid),
            protocol: "replacement",
            status: "failed",
            error: { ...failure, code: "dataset.not_found" } as never,
          })
        ).rejects.toThrow("code is not allowed by this failure contract")
      })
    })

    test("keeps equal run ids isolated by project", async () => {
      await withStorage(async (context) => {
        const storage = context.projectionRuns
        const projectA = { ...replacementInput("shared-id"), projectId: "project-a" } as const
        const projectB = { ...replacementInput("shared-id"), projectId: "project-b" } as const
        await admitProjectionRun(context, projectA)
        await admitProjectionRun(context, projectB)
        await takeTestProjectionRun(storage, projectA)
        await takeTestProjectionRun(storage, projectB)

        expect(await storage.getById({ projectId: "project-a", id: "shared-id" })).not.toBeNull()
        expect(await storage.getById({ projectId: "project-b", id: "shared-id" })).not.toBeNull()
        expect(await storage.getById({ projectId: "project-c", id: "shared-id" })).toBeNull()
      })
    })
  })
}

/** A run as a contract test queues it: its execution and queue time come from the helpers. */
type TelemetryIdentity = Omit<typeof telemetryIdentity, "projectionId"> & {
  readonly projectionId: string
}

type ContractRunInput = QueueProjectionRunInput extends infer TInput
  ? TInput extends QueueProjectionRunInput
    ? Omit<TInput, "executionId" | "queuedAt">
    : never
  : never

async function admitProjectionRun<TStorage extends ProjectionRunStorage>(
  context: ProjectionRunStorageContractContext<TStorage>,
  input: ContractRunInput,
  at = queuedAt(0)
): Promise<QueueProjectionRunInput> {
  const executionId = `execution:${input.projectId}:${input.id}`
  await context.executions.create({
    id: executionId,
    projectId: input.projectId,
    executor: { type: "primitive", kind: "projection", runId: input.id },
    source: {
      type: "datasetVersion",
      datasetId: input.identity.datasetVersion.datasetId,
      versionId: input.identity.datasetVersion.versionId,
    },
    correlationId: input.id,
    authorizationRef: {
      type: "trustedPrimitive",
      primitive: { kind: "projection", id: input.identity.projectionId, runId: input.id },
    },
  })
  const admission = {
    ...input,
    executionId,
    queuedAt: at,
  } satisfies QueueProjectionRunInput
  await context.projectionRuns.queue(admission)
  return admission
}

const QUEUED_FROM = Date.now() - 60 * 60_000

/** A queue time `minute` minutes after an hour ago. */
function queuedAt(minute: number): Date {
  return new Date(QUEUED_FROM + minute * 60_000)
}

function replacementInput(id: string) {
  return { id, projectId, identity: replacementIdentity, target: objectTarget } as const
}

/** A replacement run of the same projection, pinned to another version created on `day`. */
function versionedReplacementInput(id: string, versionId: string, day: string) {
  return {
    ...replacementInput(id),
    identity: {
      ...replacementIdentity,
      datasetVersion: {
        ...replacementIdentity.datasetVersion,
        versionId,
        createdAt: `${day}T00:00:00.000Z`,
      },
    },
  } as const
}

/** A replacement run of another projection, which runs beside this file's. */
function otherProjectionInput(id: string, projectionId: string) {
  return {
    ...replacementInput(id),
    identity: { ...replacementIdentity, projectionId },
  } as const
}

/** A telemetry run of this file's telemetry projection, pinned to a version created on `day`. */
function telemetryRunInput(id: string, versionId: string, day: string) {
  return {
    id,
    projectId,
    identity: {
      ...telemetryIdentity,
      datasetVersion: {
        ...telemetryIdentity.datasetVersion,
        versionId,
        createdAt: `${day}T00:00:00.000Z`,
      },
    },
    target: objectTarget,
    fixedBatchSize: 2,
  } as const
}

async function finishClaimed<TStorage extends ProjectionRunStorage>(
  context: ProjectionRunStorageContractContext<TStorage>,
  input: ContractRunInput,
  status: "failed" | "cancelled"
): Promise<void> {
  const claim = await takeTestProjectionRun(context.projectionRuns, input)
  await context.projectionRuns.finish({
    ...executionInput(claim),
    protocol: "replacement",
    status,
  })
}

function executionInput(claim: ProjectionRunClaim) {
  return {
    id: claim.run.id,
    projectId: claim.run.projectId,
    identity: claim.run.identity,
    executionToken: claim.execution.executionToken,
  }
}
