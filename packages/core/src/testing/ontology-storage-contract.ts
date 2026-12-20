import { describe, expect, test } from "bun:test"
import { MaterializationValidationError } from "../materialization/errors"
import type {
  ProjectionExecution,
  ProjectionMaterializationIdentity,
} from "../materialization/model"
import { linkRefSortKey, linkScopeSortKey } from "../materialization/refs"
import type {
  ListOntologyCommitsInput,
  MaterializationPlanFinalization,
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationWorkRecord,
  OntologyOutboxFailure,
  OntologySourceRecord,
} from "../storage/ontology"
import type { ProjectionRunStorage } from "../storage/projection-runs"
import {
  CONTRACT_COMMITTED_AT,
  commitEmptyEdit,
  commitExactObject,
  contractEditHeader,
  contractEditResult,
  ensureContractExecution,
  type OntologyContractStorage,
} from "./ontology-contract-fixture"
import { reclaimTestProjectionRun, startTestProjectionRun } from "./projection-execution"

export interface OntologyStorageContractStorage extends OntologyContractStorage {
  readonly projectionRuns: ProjectionRunStorage
}

export interface OntologyStorageContractSuiteOptions<
  TStorage extends OntologyStorageContractStorage = OntologyStorageContractStorage,
> {
  /** Factory that returns a fresh, fully transaction-capable storage facade for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  /** Optional provider setup invoked after the storage facade is created. */
  readonly setup?: (storage: TStorage) => void | Promise<void>
  /** Optional provider cleanup invoked after every test, including failed tests. */
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const replacementIdentity = (
  versionId: string,
  projectionId = "contract.devices"
): Extract<ProjectionMaterializationIdentity, { readonly projectionKind: "object" }> => ({
  projectionId,
  projectionKind: "object",
  protocol: "replacement",
  datasetVersion: {
    datasetId: "contract.devices",
    versionId,
    createdAt: `2026-01-${versionId.padStart(2, "0")}T00:00:00.000Z`,
  },
  ontologyRevision: "ontology-contract-revision",
  projectionRevision: "projection-contract-revision",
  ownershipHash: "ownership-contract-hash",
})

const emptyProjectionCounts = {
  objectsCreated: 0,
  objectsUpdated: 0,
  objectsDeleted: 0,
  objectsUnchanged: 0,
  linksCreated: 0,
  linksUpdated: 0,
  linksDeleted: 0,
  linksUnchanged: 0,
} as const

interface ReadyCandidate {
  readonly identity: Extract<
    ProjectionMaterializationIdentity,
    { readonly projectionKind: "object" }
  >
  readonly execution: ProjectionExecution
  readonly materializationId: string
  readonly source: { readonly projectionId: string }
  readonly executionId: string
}

function ontologyOutboxFailure(message: string): OntologyOutboxFailure {
  return {
    code: "event.delivery_failed",
    message,
    retryable: true,
    at: "2026-01-03T02:00:00.000Z",
  }
}

/**
 * Runs provider-level ontology persistence contracts without asking the provider
 * to interpret ontology definitions, edits, or projection rows. Exact plans are
 * supplied directly and the suite checks durable lifecycle, CAS, outbox, and
 * cross-facade transaction behavior.
 */
export function runOntologyStorageContractSuite<TStorage extends OntologyStorageContractStorage>(
  label: string,
  options: OntologyStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await options.setup?.(storage)
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("stores one authoritative commit and rejects duplicate commit identities", async () => {
      await withStorage(async (storage) => {
        await commitEmptyEdit(storage, "commit-one")
        const stored = await storage.ontology.commits.getById({
          projectId: "contract-project",
          id: "commit-one",
        })
        expect(stored).toMatchObject({
          id: "commit-one",
          idempotencyKey: "runtime:commit-one",
          requestHash: "hash:commit-one",
          result: { commitId: "commit-one" },
        })
        expect(
          await storage.ontology.commits.getByIdempotencyKey({
            projectId: "contract-project",
            idempotencyKey: "runtime:commit-one",
          })
        ).toEqual(stored)

        await expect(commitEmptyEdit(storage, "commit-one")).rejects.toMatchObject({
          kind: "idempotency",
        })
        const divergent = structuredClone(contractEditHeader("different-id"))
        ;(divergent.commit as { idempotencyKey: string }).idempotencyKey = "runtime:commit-one"
        ;(divergent.commit as { requestHash: string }).requestHash = "different-hash"
        await expect(
          storage.transaction(async (tx) => {
            await ensureContractExecution(tx, divergent)
            await tx.ontology.materializations.begin(divergent)
          })
        ).rejects.toMatchObject({ kind: "idempotency" })

        const list = await storage.ontology.commits.list({
          projectId: "contract-project",
          limit: 1,
          offset: 0,
        })
        expect(list).toMatchObject({ total: 1, hasMore: false })
        expect(list.commits.map((commit) => commit.id)).toEqual(["commit-one"])
      })
    })

    // Removal proof: drop the `committedAt` condition from a provider's `list`; the first read then
    // returns all four commits.
    test("lists exactly the commits made at one instant", async () => {
      await withStorage(async (storage) => {
        const instant = "2026-01-05T10:00:00.000Z"
        await commitEmptyEdit(storage, "at-instant-b", instant)
        await commitEmptyEdit(storage, "just-before", "2026-01-05T09:59:59.999Z")
        await commitEmptyEdit(storage, "at-instant-a", instant)
        await commitEmptyEdit(storage, "just-after", "2026-01-05T10:00:00.001Z")
        const list = (input: Omit<ListOntologyCommitsInput, "projectId">) =>
          storage.ontology.commits.list({ projectId: "contract-project", ...input })

        const atInstant = await list({ committedAt: instant })
        expect(atInstant.commits.map((commit) => commit.id)).toEqual([
          "at-instant-a",
          "at-instant-b",
        ])
        expect(atInstant).toMatchObject({ total: 2, hasMore: false })

        const firstDescending = await list({ committedAt: instant, order: "desc", limit: 1 })
        expect(firstDescending.commits.map((commit) => commit.id)).toEqual(["at-instant-b"])
        expect(firstDescending).toMatchObject({ total: 2, hasMore: true })

        expect(await list({ committedAt: "2026-01-05T10:00:00.002Z" })).toEqual({
          commits: [],
          total: 0,
          hasMore: false,
        })

        // SQLite compares commit times as text: only the canonical form can match exactly.
        const nonCanonical = await list({ committedAt: "2026-01-05T10:00:00Z" }).catch(
          (error: unknown) => error
        )
        expect(nonCanonical).toBeInstanceOf(MaterializationValidationError)
        expect(nonCanonical).toMatchObject({
          message: expect.stringContaining("canonical UTC timestamp"),
        })
      })
    })

    // Removal proof: read an event's correlation id from anything but its commit's execution; the
    // ids below no longer match.
    test("correlates events with their commit's execution, which the commit does not copy", async () => {
      await withStorage(async (storage) => {
        // The requester is a real principal: SQL executions reference it by foreign key.
        if (!storage.auth) throw new Error("The attribution contract requires auth storage.")
        await storage.auth.users.create({
          projectId: "contract-project",
          id: "contract-requester",
          email: "requester@example.com",
        })
        const requestedBy = { type: "user", id: "contract-requester" } as const
        await commitExactObject(storage, "attributed", { requestedBy })
        await commitExactObject(storage, "unattributed", { primaryId: "unattributed-device" })

        const attributed = await storage.ontology.commits.getById({
          projectId: "contract-project",
          id: "attributed",
        })
        expect(attributed?.executionId).toBe("contract-execution:attributed")
        for (const copy of ["requestedBy", "executor", "correlationId", "actor"]) {
          expect(attributed).not.toHaveProperty(copy)
        }

        const claimed = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2027-01-01T00:00:00.000Z",
          limit: 10,
          leaseId: "attribution-check",
          leaseExpiresAt: "2027-01-01T01:00:00.000Z",
        })
        const envelopes = new Map(claimed.map((record) => [record.envelope.commitId, record]))
        for (const id of ["attributed", "unattributed"]) {
          const envelope = envelopes.get(id)?.envelope
          expect(envelope?.correlationId).toBe(`contract-correlation:${id}`)
          // Who wrote it is the commit's lineage, not the event's.
          for (const attribution of ["requestedBy", "executor", "origin", "commitOrdinal"]) {
            expect(envelope).not.toHaveProperty(attribution)
          }
        }
      })
    })

    test("rejects an ontology commit whose execution does not exist", async () => {
      await withStorage(async (storage) => {
        const header = contractEditHeader("missing-execution")
        await expect(
          storage.transaction(async (tx) => {
            const session = await tx.ontology.materializations.begin(header)
            await tx.ontology.materializations.apply({ session })
            await tx.ontology.materializations.finalize({
              session,
              finalization: {
                sourceActivations: [],
                result: contractEditResult(header.commit.id),
              },
            })
          })
        ).rejects.toThrow()
        await expect(
          storage.ontology.commits.getById({
            projectId: header.commit.projectId,
            id: header.commit.id,
          })
        ).resolves.toBeNull()
      })
    })

    test("rejects unfinished sessions and rolls back their authoritative writes", async () => {
      await withStorage(async (storage) => {
        const header = contractEditHeader("session-contract")
        await expect(storage.ontology.materializations.begin(header)).rejects.toThrow(
          "active storage transaction"
        )

        await expect(
          commitExactObject(storage, "unfinished-session", { omitFinalize: true })
        ).rejects.toThrow("unfinished materialization session")
        expect(
          await storage.objects.getByPrimaryId({
            projectId: "contract-project",
            objectTypeId: "ContractDevice",
            primaryId: "unfinished-session",
          })
        ).toBeNull()
        expect(
          await storage.ontology.commits.getById({
            projectId: "contract-project",
            id: "unfinished-session",
          })
        ).toBeNull()
        expect(
          await storage.ontology.outbox.claim({
            projectId: "contract-project",
            now: "2027-01-01T00:00:00.000Z",
            limit: 10,
            leaseId: "unfinished-session-check",
            leaseExpiresAt: "2027-01-01T01:00:00.000Z",
          })
        ).toEqual([])

        let leakedSession: MaterializationSession | undefined
        await expect(
          storage.transaction(async (tx) => {
            const leakedHeader = contractEditHeader("leaked-session")
            await ensureContractExecution(tx, leakedHeader)
            leakedSession = await tx.ontology.materializations.begin(leakedHeader)
          })
        ).rejects.toThrow("unfinished materialization session")
        if (!leakedSession) throw new Error("Expected an unfinished session handle")
        const staleSession = leakedSession
        await storage.transaction(async (tx) => {
          await expect(
            tx.ontology.materializations.finalize({
              session: staleSession,
              finalization: {
                sourceActivations: [],
                result: contractEditResult("leaked-session"),
              },
            })
          ).rejects.toThrow("inactive")
        })
      })
    })

    test("stages insert-only source rows, seals counts, and fences stale execution tokens", async () => {
      await withStorage(async (storage) => {
        const identity = replacementIdentity("01")
        const claimed = await startTestProjectionRun(storage, {
          id: "staging-run",
          projectId: "contract-project",
          identity,
          target: { objectTypeId: "ContractDevice" },
        })
        const execution = claimed.execution
        const source = { projectionId: identity.projectionId }
        await expect(
          storage.ontology.sources.beginMaterialization({
            projectId: "contract-project",
            source,
            materializationId: "mismatched-candidate",
            execution,
            projectionKind: "link",
            protocol: "replacement",
            datasetVersion: identity.datasetVersion,
            projectionRevision: identity.projectionRevision,
            ownershipHash: identity.ownershipHash,
            ontologyRevision: identity.ontologyRevision,
            assertionRevision: "assertion-contract-revision",
            createdAt: "2026-01-01T00:00:00.000Z",
          })
        ).rejects.toThrow("identity")
        const begin = {
          projectId: "contract-project",
          source,
          materializationId: "staging-candidate",
          execution,
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: identity.datasetVersion,
          projectionRevision: identity.projectionRevision,
          ownershipHash: identity.ownershipHash,
          ontologyRevision: identity.ontologyRevision,
          assertionRevision: "assertion-contract-revision",
          createdAt: "2026-01-01T00:00:00.000Z",
        } as const
        const staging = await storage.ontology.sources.beginMaterialization(begin)
        expect(staging).toMatchObject({
          status: "staging",
          executionToken: execution.executionToken,
          rootCount: null,
          assertionCount: null,
          readyAt: null,
        })
        expect(await storage.ontology.sources.beginMaterialization(begin)).toEqual(staging)
        expect(
          await storage.ontology.sources.getActive({ projectId: "contract-project", source })
        ).toBeNull()

        const row = {
          root: {
            kind: "object" as const,
            ref: { objectTypeId: "ContractDevice", primaryId: "one" },
          },
          assertion: {
            kind: "object" as const,
            ref: { objectTypeId: "ContractDevice", primaryId: "one" },
            properties: { name: "one" },
          },
          stagingOrdinal: 0,
        }
        expect(
          await storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rows: [row],
          })
        ).toEqual({ inserted: 1, unchanged: 0 })
        expect(
          await storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rows: [row],
          })
        ).toEqual({ inserted: 0, unchanged: 1 })
        await expect(
          storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rows: [
              {
                ...row,
                assertion: { ...row.assertion, properties: { name: "different" } },
              },
            ],
          })
        ).rejects.toThrow()

        const seal = {
          projectId: "contract-project",
          source,
          materializationId: "staging-candidate",
          execution,
          rootCount: 1,
          assertionCount: 1,
          readyAt: "2026-01-01T00:01:00.000Z",
        } as const
        const ready = await storage.ontology.sources.markReady(seal)
        expect(ready).toMatchObject({
          status: "ready",
          rootCount: 1,
          assertionCount: 1,
          readyAt: seal.readyAt,
        })
        expect(await storage.ontology.sources.markReady(seal)).toEqual(ready)
        await expect(
          storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rows: [],
          })
        ).rejects.toThrow("cannot accept rows")

        const reclaimed = await reclaimTestProjectionRun(storage.projectionRuns, {
          projectId: claimed.run.projectId,
          execution: claimed.execution,
        })
        await expect(
          storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rows: [],
          })
        ).rejects.toMatchObject({ kind: "execution-lost" })
        await expect(
          storage.ontology.sources.markReady({
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            rootCount: 1,
            assertionCount: 1,
            readyAt: "2026-01-01T00:03:00.000Z",
          })
        ).rejects.toMatchObject({ kind: "execution-lost" })
        await expect(
          storage.ontology.sources.abandon({
            kind: "candidate",
            projectId: "contract-project",
            source,
            materializationId: "staging-candidate",
            execution,
            abandonedAt: "2026-01-01T00:03:00.000Z",
          })
        ).rejects.toMatchObject({ kind: "execution-lost" })
        const adopted = await storage.ontology.sources.adopt({
          projectId: "contract-project",
          source,
          execution: reclaimed.execution,
          adoptedAt: "2026-01-01T00:01:30.000Z",
        })
        expect(adopted).toMatchObject({
          record: {
            materializationId: "staging-candidate",
            status: "ready",
            executionToken: reclaimed.execution.executionToken,
            updatedAt: "2026-01-01T00:01:30.000Z",
          },
          resumeStagingOrdinal: 1,
        })
        // Adopting twice from the same execution is a no-op, not a second owner change.
        expect(
          await storage.ontology.sources.adopt({
            projectId: "contract-project",
            source,
            execution: reclaimed.execution,
            adoptedAt: "2026-01-01T00:01:40.000Z",
          })
        ).toMatchObject({ record: { executionToken: reclaimed.execution.executionToken } })

        const abandoned = await storage.ontology.sources.abandon({
          kind: "run",
          projectId: "contract-project",
          source,
          execution: reclaimed.execution,
          abandonedAt: "2026-01-01T00:02:00.000Z",
        })
        expect(abandoned).toMatchObject({ status: "abandoned", executionToken: null })
        expect(
          await storage.ontology.sources.abandon({
            kind: "run",
            projectId: "contract-project",
            source,
            execution: reclaimed.execution,
            abandonedAt: "2026-01-01T00:02:00.000Z",
          })
        ).toBeNull()
        expect(
          await storage.ontology.sources.adopt({
            projectId: "contract-project",
            source,
            execution: reclaimed.execution,
            adoptedAt: "2026-01-01T00:02:10.000Z",
          })
        ).toBeNull()

        // Superseded retention does not hold an abandoned candidate back.
        expect(
          await storage.ontology.sources.cleanupTerminal({
            projectId: "contract-project",
            terminalBefore: "2026-02-01T00:00:00.000Z",
            limit: 10,
          })
        ).toEqual({ rowsDeleted: 0, materializationsDeleted: 0 })
        expect(
          await storage.ontology.sources.purgeAbandoned({ projectId: "contract-project", limit: 1 })
        ).toEqual({ rowsDeleted: 1, materializationsDeleted: 0 })
        expect(
          await storage.ontology.sources.purgeAbandoned({ projectId: "contract-project", limit: 1 })
        ).toEqual({ rowsDeleted: 1, materializationsDeleted: 0 })
        expect(
          await storage.ontology.sources.purgeAbandoned({ projectId: "contract-project", limit: 1 })
        ).toEqual({ rowsDeleted: 0, materializationsDeleted: 1 })
        expect(
          await storage.ontology.sources.purgeAbandoned({ projectId: "contract-project", limit: 1 })
        ).toEqual({ rowsDeleted: 0, materializationsDeleted: 0 })

        // Released, the run begins a candidate again.
        expect(
          await storage.ontology.sources.beginMaterialization({
            ...begin,
            materializationId: "next-candidate",
            execution: reclaimed.execution,
            createdAt: "2026-01-01T00:03:00.000Z",
          })
        ).toMatchObject({ status: "staging", executionToken: reclaimed.execution.executionToken })
      })
    })

    test("resumes an adopted staging candidate and seals only contiguous, exactly counted roots", async () => {
      await withStorage(async (storage) => {
        const identity = replacementIdentity("01")
        const claimed = await startTestProjectionRun(storage, {
          id: "resumed-run",
          projectId: "contract-project",
          identity,
          target: { objectTypeId: "ContractDevice" },
        })
        const source = { projectionId: identity.projectionId }
        const begin = {
          projectId: "contract-project",
          source,
          materializationId: "resumed-candidate",
          execution: claimed.execution,
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: identity.datasetVersion,
          projectionRevision: identity.projectionRevision,
          ownershipHash: identity.ownershipHash,
          ontologyRevision: identity.ontologyRevision,
          assertionRevision: "assertion-contract-revision",
          createdAt: "2026-01-01T00:00:00.000Z",
        } as const
        await storage.ontology.sources.beginMaterialization(begin)
        const row = (primaryId: string, stagingOrdinal: number) => ({
          root: { kind: "object" as const, ref: { objectTypeId: "ContractDevice", primaryId } },
          assertion: {
            kind: "object" as const,
            ref: { objectTypeId: "ContractDevice", primaryId },
            properties: { name: primaryId },
          },
          stagingOrdinal,
        })
        await storage.ontology.sources.stageRows({
          projectId: "contract-project",
          source,
          materializationId: "resumed-candidate",
          execution: claimed.execution,
          rows: [row("zero", 0), row("one", 1)],
        })

        const reclaimed = await reclaimTestProjectionRun(storage.projectionRuns, {
          projectId: claimed.run.projectId,
          execution: claimed.execution,
        })
        await expect(
          storage.ontology.sources.beginMaterialization({
            ...begin,
            materializationId: "competing-candidate",
            execution: reclaimed.execution,
          })
        ).rejects.toThrow("adopt it before beginning another")
        const adopted = await storage.ontology.sources.adopt({
          projectId: "contract-project",
          source,
          execution: reclaimed.execution,
          adoptedAt: "2026-01-01T00:01:00.000Z",
        })
        expect(adopted).toMatchObject({
          record: { status: "staging", executionToken: reclaimed.execution.executionToken },
          resumeStagingOrdinal: 1,
        })
        // The previous execution lost the candidate with the run.
        await expect(
          storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "resumed-candidate",
            execution: claimed.execution,
            rows: [row("two", 2)],
          })
        ).rejects.toMatchObject({ kind: "execution-lost" })
        expect(
          await storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "resumed-candidate",
            execution: reclaimed.execution,
            rows: [row("one", 1), row("two", 2)],
          })
        ).toEqual({ inserted: 1, unchanged: 1 })

        const stage = (rows: ReturnType<typeof row>[]) =>
          storage.ontology.sources.stageRows({
            projectId: "contract-project",
            source,
            materializationId: "resumed-candidate",
            execution: reclaimed.execution,
            rows,
          })
        const seal = (rootCount: number, assertionCount: number) =>
          storage.ontology.sources.markReady({
            projectId: "contract-project",
            source,
            materializationId: "resumed-candidate",
            execution: reclaimed.execution,
            rootCount,
            assertionCount,
            readyAt: "2026-01-01T00:02:00.000Z",
          })
        // A batch is staged whole or not at all: four is new again once its batch fails.
        await expect(stage([row("four", 4), row("five", 4)])).rejects.toThrow("stream ordinal 4")
        expect(await stage([row("four", 4)])).toEqual({ inserted: 1, unchanged: 0 })
        // Ordinal 3 is missing.
        await expect(seal(4, 4)).rejects.toMatchObject({ name: "MaterializationValidationError" })
        await stage([row("three", 3)])
        await expect(seal(5, 4)).rejects.toThrow("do not match")
        expect(await seal(5, 5)).toMatchObject({ status: "ready", rootCount: 5 })
      })
    })

    // Removal proof: make adopt() resume an empty candidate at 1; ordinal 0 is never staged.
    test("resumes an adopted candidate that staged nothing from ordinal zero", async () => {
      await withStorage(async (storage) => {
        const identity = replacementIdentity("01")
        const run = {
          id: "empty-resumed-run",
          projectId: "contract-project",
          identity,
          target: { objectTypeId: "ContractDevice" },
        }
        const claimed = await startTestProjectionRun(storage, run)
        const source = { projectionId: identity.projectionId }
        await storage.ontology.sources.beginMaterialization({
          projectId: "contract-project",
          source,
          materializationId: "empty-resumed-candidate",
          execution: claimed.execution,
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: identity.datasetVersion,
          projectionRevision: identity.projectionRevision,
          ownershipHash: identity.ownershipHash,
          ontologyRevision: identity.ontologyRevision,
          assertionRevision: "assertion-contract-revision",
          createdAt: "2026-01-01T00:00:00.000Z",
        })

        const reclaimed = await reclaimTestProjectionRun(storage.projectionRuns, {
          projectId: run.projectId,
          execution: claimed.execution,
        })
        expect(
          await storage.ontology.sources.adopt({
            projectId: "contract-project",
            source,
            execution: reclaimed.execution,
            adoptedAt: "2026-01-01T00:01:00.000Z",
          })
        ).toMatchObject({
          record: { materializationId: "empty-resumed-candidate", status: "staging" },
          resumeStagingOrdinal: 0,
        })
      })
    })

    test("atomically activates explicit empty candidates and rejects competing stale heads", async () => {
      await withStorage(async (storage) => {
        const first = await createReadyEmptyCandidate(storage, "run-one", "candidate-one", "01")
        await activateEmptyCandidate(
          storage,
          first,
          null,
          "commit-source-one",
          "2026-01-03T00:00:00.000Z"
        )
        const activeOne = await storage.ontology.sources.getActive({
          projectId: "contract-project",
          source: first.source,
        })
        expect(activeOne).toMatchObject({
          materializationId: first.materializationId,
          status: "active",
          rootCount: 0,
          assertionCount: 0,
          executionToken: null,
        })
        expect(
          await storage.ontology.commits.getByOrigin({
            projectId: "contract-project",
            origin: { kind: "projection", projectionRunId: first.execution.projectionRunId },
          })
        ).toMatchObject({ id: "commit-source-one" })
        // An active candidate has no plan to open again.
        await expect(
          activateEmptyCandidate(
            storage,
            first,
            activeOne,
            "duplicate-projection-origin",
            "2026-01-03T01:00:00.000Z"
          )
        ).rejects.toMatchObject({ kind: "source-materialization" })
        // Another candidate of the same run reaches its commit, which repeats the run's origin.
        const again = { ...first, materializationId: "candidate-one-again" }
        await storage.ontology.sources.beginMaterialization({
          projectId: "contract-project",
          source: again.source,
          materializationId: again.materializationId,
          execution: again.execution,
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: again.identity.datasetVersion,
          projectionRevision: again.identity.projectionRevision,
          ownershipHash: again.identity.ownershipHash,
          ontologyRevision: again.identity.ontologyRevision,
          assertionRevision: "assertion-contract-revision",
          createdAt: "2026-01-03T00:30:00.000Z",
        })
        await storage.ontology.sources.markReady({
          projectId: "contract-project",
          source: again.source,
          materializationId: again.materializationId,
          execution: again.execution,
          rootCount: 0,
          assertionCount: 0,
          readyAt: "2026-01-03T00:31:00.000Z",
        })
        await expect(
          activateEmptyCandidate(
            storage,
            again,
            activeOne,
            "duplicate-projection-origin",
            "2026-01-03T01:00:00.000Z"
          )
        ).rejects.toMatchObject({ kind: "run-correlation" })

        // One run of a projection runs at a time, so each candidate below waits for the run before.
        await endRun(storage, first)

        const left = await createReadyEmptyCandidate(storage, "run-left", "candidate-left", "02")
        await activateEmptyCandidate(
          storage,
          left,
          activeOne!,
          "commit-source-left",
          "2026-01-04T00:00:00.000Z"
        )
        await endRun(storage, left)

        // Staged against the source `left` has since replaced.
        const right = await createReadyEmptyCandidate(storage, "run-right", "candidate-right", "03")
        await expect(
          activateEmptyCandidate(
            storage,
            right,
            activeOne!,
            "commit-source-right",
            "2026-01-05T00:00:00.000Z"
          )
        ).rejects.toMatchObject({ kind: "source-materialization" })
        const currentActive = await storage.ontology.sources.getActive({
          projectId: "contract-project",
          source: first.source,
        })
        expect(currentActive).toMatchObject({ materializationId: left.materializationId })
        const abandonRight = {
          kind: "candidate",
          projectId: "contract-project",
          source: right.source,
          materializationId: right.materializationId,
          execution: right.execution,
          abandonedAt: "2026-02-02T00:00:00.000Z",
        } as const
        const abandoned = await storage.ontology.sources.abandon(abandonRight)
        expect(abandoned).toMatchObject({ status: "abandoned" })
        expect(await storage.ontology.sources.abandon(abandonRight)).toEqual(abandoned)
        await endRun(storage, right)

        const stale = await createReadyEmptyCandidate(
          storage,
          "run-stale-activation",
          "candidate-stale-activation",
          "04"
        )
        const reclaimed = await reclaimTestProjectionRun(storage.projectionRuns, {
          projectId: "contract-project",
          execution: stale.execution,
        })
        await expect(
          activateEmptyCandidate(
            storage,
            stale,
            currentActive,
            "commit-stale-activation",
            "2026-01-06T00:00:00.000Z"
          )
        ).rejects.toThrow("execution token is stale")
        await storage.ontology.sources.abandon({
          kind: "run",
          projectId: "contract-project",
          source: stale.source,
          execution: reclaimed.execution,
          abandonedAt: "2026-01-06T00:01:00.000Z",
        })

        const cleanup = await storage.ontology.sources.purgeAbandoned({
          projectId: "contract-project",
          limit: 10,
        })
        expect(cleanup.materializationsDeleted).toBeGreaterThanOrEqual(1)
        expect(
          await storage.ontology.sources.getActive({
            projectId: "contract-project",
            source: first.source,
          })
        ).toMatchObject({ materializationId: left.materializationId })
      })
    })

    test("orders source activation after candidate readiness and the active update", async () => {
      await withStorage(async (storage) => {
        // Ready one second after its dataset version was created.
        const early = await createReadyEmptyCandidate(storage, "run-early", "candidate-early", "01")
        await expect(
          activateEmptyCandidate(storage, early, null, "commit-early", "2026-01-01T00:00:00.500Z")
        ).rejects.toMatchObject({ name: "MaterializationValidationError" })
        await endRun(storage, early)

        // The same activation commits once it follows readiness.
        const ready = await createReadyEmptyCandidate(storage, "run-ready", "candidate-ready", "02")
        await activateEmptyCandidate(
          storage,
          ready,
          null,
          "commit-ready",
          "2026-01-05T00:00:00.000Z"
        )
        const active = await storage.ontology.sources.getActive({
          projectId: "contract-project",
          source: ready.source,
        })
        await endRun(storage, ready)

        // Ready on Jan 3, but activated before the active source's Jan 5 update.
        const late = await createReadyEmptyCandidate(storage, "run-late", "candidate-late", "03")
        await expect(
          activateEmptyCandidate(storage, late, active, "commit-late", "2026-01-04T00:00:00.000Z")
        ).rejects.toThrow("cannot precede the active materialization update")
      })
    })

    test("lists the dataset version each active source applied, in one read", async () => {
      await withStorage(async (storage) => {
        expect(
          await storage.ontology.sources.listActive({ projectId: "contract-project" })
        ).toEqual([])

        const devices = await createReadyEmptyCandidate(storage, "run-a", "candidate-a", "01")
        await activateEmptyCandidate(storage, devices, null, "commit-a", "2026-01-03T00:00:00.000Z")
        await endRun(storage, devices)

        const others = await createReadyEmptyCandidate(
          storage,
          "run-b",
          "candidate-b",
          "02",
          "contract.others"
        )
        await activateEmptyCandidate(storage, others, null, "commit-b", "2026-01-04T00:00:00.000Z")

        // A newer version supersedes the first one; a ready candidate is not active yet.
        const newer = await createReadyEmptyCandidate(storage, "run-c", "candidate-c", "05")
        const activeDevices = await storage.ontology.sources.getActive({
          projectId: "contract-project",
          source: devices.source,
        })
        await activateEmptyCandidate(
          storage,
          newer,
          activeDevices,
          "commit-c",
          "2026-01-06T00:00:00.000Z"
        )
        await createReadyEmptyCandidate(storage, "run-d", "candidate-d", "07", "contract.pending")

        const active = await storage.ontology.sources.listActive({ projectId: "contract-project" })
        expect(
          [...active].sort((a, b) => a.source.projectionId.localeCompare(b.source.projectionId))
        ).toEqual([
          {
            source: { projectionId: "contract.devices" },
            datasetVersion: newer.identity.datasetVersion,
            projectionRevision: "projection-contract-revision",
          },
          {
            source: { projectionId: "contract.others" },
            datasetVersion: others.identity.datasetVersion,
            projectionRevision: "projection-contract-revision",
          },
        ])
        expect(await storage.ontology.sources.listActive({ projectId: "other-project" })).toEqual(
          []
        )
      })
    })

    test("rolls back exact rows, commits, and outbox writes through one transaction facade", async () => {
      await withStorage(async (storage) => {
        await expect(
          commitExactObject(storage, "rolled-back", { throwAfterFinalize: true })
        ).rejects.toThrow("contract rollback")
        expect(
          await storage.objects.getByPrimaryId({
            projectId: "contract-project",
            objectTypeId: "ContractDevice",
            primaryId: "rolled-back",
          })
        ).toBeNull()
        expect(
          await storage.ontology.commits.getById({
            projectId: "contract-project",
            id: "rolled-back",
          })
        ).toBeNull()
        expect(
          await storage.ontology.outbox.claim({
            projectId: "contract-project",
            now: "2027-01-01T00:00:00.000Z",
            limit: 10,
            leaseId: "rollback-check",
            leaseExpiresAt: "2027-01-01T01:00:00.000Z",
          })
        ).toEqual([])

        await commitExactObject(storage, "committed")
        expect(
          await storage.objects.getByPrimaryId({
            projectId: "contract-project",
            objectTypeId: "ContractDevice",
            primaryId: "committed",
          })
        ).toMatchObject({ properties: { name: "committed" }, lastCommitId: "committed" })

        await expect(
          commitExactObject(storage, "stale-object-cas", { primaryId: "committed" })
        ).rejects.toThrow("to be absent")
        expect(
          await storage.ontology.commits.getById({
            projectId: "contract-project",
            id: "stale-object-cas",
          })
        ).toBeNull()
        expect(
          await storage.objects.getByPrimaryId({
            projectId: "contract-project",
            objectTypeId: "ContractDevice",
            primaryId: "committed",
          })
        ).toMatchObject({ properties: { name: "committed" }, lastCommitId: "committed" })
      })
    })

    test("rescans final link scopes instead of trusting staged occupancy", async () => {
      await withStorage(async (storage) => {
        const ref = {
          source: { objectTypeId: "ContractDevice", primaryId: "one" },
          linkId: "parent",
          target: { objectTypeId: "ContractDevice", primaryId: "two" },
        }
        const commit = async (id: string, records: readonly MaterializationWorkRecord[]) => {
          const header = contractEditHeader(id)
          await storage.transaction(async (tx) => {
            await ensureContractExecution(tx, header)
            const session = await tx.ontology.materializations.begin(header)
            await tx.ontology.materializations.stageWork({ session, records })
            await tx.ontology.materializations.apply({ session })
            await tx.ontology.materializations.finalize({
              session,
              finalization: { sourceActivations: [], result: contractEditResult(id) },
            })
          })
        }
        const written = {
          createdAt: CONTRACT_COMMITTED_AT,
          updatedAt: CONTRACT_COMMITTED_AT,
          lastCommitId: "existing-link",
        }
        await commit("existing-link", [
          ...[ref.source, ref.target].map(
            (object, index): MaterializationWorkRecord => ({
              kind: "plan",
              recordKey: `plan:object-upsert:${index}`,
              applyPhase: 4,
              sortKey: `6${index}`,
              item: {
                kind: "object-upsert",
                value: {
                  row: {
                    ref: object,
                    properties: { name: object.primaryId },
                    version: 1,
                    ...written,
                  },
                  expected: { ref: object, exists: false },
                },
              },
            })
          ),
          {
            kind: "plan",
            recordKey: "plan:link-upsert",
            applyPhase: 5,
            sortKey: "62",
            item: {
              kind: "link-upsert",
              value: { row: { ref, ...written }, expected: { ref, exists: false } },
            },
          },
        ])

        // Apply accepts the dishonest record; finalization must inspect the durable scope.
        await expect(
          commit("dishonest-empty-scope", [
            {
              kind: "cardinality",
              recordKey: "cardinality:dishonest-empty-scope",
              view: "effective",
              scopeSortKey: linkScopeSortKey(ref.source, ref.linkId),
              linkSortKey: linkRefSortKey(ref),
              ref,
              occupied: false,
            },
          ])
        ).rejects.toThrow("does not match the final effective link scope")
      })
    })

    test("leases outbox rows exclusively, reclaims expiry, fences stale workers, and purges", async () => {
      await withStorage(async (storage) => {
        const outboxB = await commitExactObject(storage, "outbox-b")
        const outboxA = await commitExactObject(storage, "outbox-a")
        await expect(
          storage.ontology.outbox.claim({
            projectId: "contract-project",
            now: "2026-01-02T19:00:00-05:00",
            limit: 1,
            leaseId: "noncanonical-lease",
            leaseExpiresAt: "2026-01-03T01:00:00.000Z",
          })
        ).rejects.toThrow("canonical UTC")
        const first = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-03T00:00:00.000Z",
          limit: 1,
          leaseId: "lease-one",
          leaseExpiresAt: "2026-01-03T01:00:00.000Z",
        })
        expect(first).toHaveLength(1)
        expect(first[0]).toMatchObject({ attempts: 1, leaseId: "lease-one" })
        expect(first[0].envelope.id).toBe([outboxA.eventId, outboxB.eventId].sort()[0])
        const concurrent = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-03T00:30:00.000Z",
          limit: 10,
          leaseId: "lease-concurrent",
          leaseExpiresAt: "2026-01-03T01:30:00.000Z",
        })
        expect(concurrent).toHaveLength(1)
        expect(concurrent[0].envelope.id).not.toBe(first[0].envelope.id)

        const reclaimed = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-03T02:00:00.000Z",
          limit: 1,
          leaseId: "lease-two",
          leaseExpiresAt: "2026-01-03T03:00:00.000Z",
        })
        expect(reclaimed[0].envelope.id).toBe(first[0].envelope.id)
        await expect(
          storage.ontology.outbox.markPublished({
            projectId: "contract-project",
            ids: [first[0].envelope.id],
            leaseId: "lease-one",
            publishedAt: "2026-01-03T02:10:00.000Z",
          })
        ).rejects.toThrow("lease does not match")
        await storage.ontology.outbox.reschedule({
          projectId: "contract-project",
          ids: [reclaimed[0].envelope.id],
          leaseId: "lease-two",
          availableAt: "2026-01-04T00:00:00.000Z",
          failure: ontologyOutboxFailure("broker unavailable"),
        })
        const retried = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-04T00:00:00.000Z",
          limit: 1,
          leaseId: "lease-three",
          leaseExpiresAt: "2026-01-04T01:00:00.000Z",
        })
        expect(retried[0]).toMatchObject({
          attempts: 3,
          lastFailure: ontologyOutboxFailure("broker unavailable"),
        })
        await storage.ontology.outbox.reschedule({
          projectId: "contract-project",
          ids: [retried[0].envelope.id],
          leaseId: "lease-three",
          availableAt: "2026-01-04T00:15:00.000Z",
        })
        const lifecycleRescheduled = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-04T00:15:00.000Z",
          limit: 1,
          leaseId: "lease-four",
          leaseExpiresAt: "2026-01-04T01:15:00.000Z",
        })
        expect(lifecycleRescheduled[0]).toMatchObject({
          attempts: 4,
          lastFailure: ontologyOutboxFailure("broker unavailable"),
        })
        expect(
          await storage.ontology.outbox.summarize({ projectId: "contract-project" })
        ).toMatchObject({ pendingCount: 2, retryingCount: 2, maxAttempts: 4 })
        await storage.ontology.outbox.markPublished({
          projectId: "contract-project",
          ids: [lifecycleRescheduled[0].envelope.id],
          leaseId: "lease-four",
          publishedAt: "2026-01-04T00:30:00.000Z",
        })
        expect(
          await storage.ontology.outbox.purgePublished({
            projectId: "contract-project",
            publishedBefore: "2026-01-05T00:00:00.000Z",
            limit: 1,
          })
        ).toBe(1)
      })
    })

    test.each([
      "root",
      "transaction",
    ] as const)("keeps %s batch outbox settlement atomic when callers catch a stale lease", async (boundary) => {
      await withStorage(async (storage) => {
        await commitExactObject(storage, "lease-atomic-a")
        await commitExactObject(storage, "lease-atomic-b")
        const claimed = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-03T00:00:00.000Z",
          limit: 10,
          leaseId: "lease-atomic-old",
          leaseExpiresAt: "2026-01-03T01:00:00.000Z",
        })
        expect(claimed).toHaveLength(2)
        const [reclaimed] = await storage.ontology.outbox.claim({
          projectId: "contract-project",
          now: "2026-01-03T02:00:00.000Z",
          limit: 1,
          leaseId: "lease-atomic-new",
          leaseExpiresAt: "2026-01-03T03:00:00.000Z",
        })
        const untouched = claimed.find((row) => row.envelope.id !== reclaimed!.envelope.id)!

        let conflict: unknown
        const settle = async (tx: OntologyContractStorage) => {
          try {
            await tx.ontology.outbox.markPublished({
              projectId: "contract-project",
              ids: claimed.map((row) => row.envelope.id),
              leaseId: "lease-atomic-old",
              publishedAt: "2026-01-03T02:10:00.000Z",
            })
          } catch (error) {
            conflict = error
          }
        }
        if (boundary === "transaction") await storage.transaction(settle)
        else await settle(storage)
        expect(conflict).toMatchObject({ kind: "outbox-lease" })

        await storage.ontology.outbox.markPublished({
          projectId: "contract-project",
          ids: [untouched.envelope.id],
          leaseId: "lease-atomic-old",
          publishedAt: "2026-01-03T02:20:00.000Z",
        })
      })
    })

    test("rolls back a telemetry checkpoint with its authoritative ontology commit", async () => {
      await withStorage(async (storage) => {
        const identity: ProjectionMaterializationIdentity = {
          projectionId: "contract.telemetry",
          projectionKind: "telemetry",
          protocol: "telemetry",
          datasetVersion: {
            datasetId: "contract.readings",
            versionId: "telemetry-version",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          ontologyRevision: "ontology-contract-revision",
          projectionRevision: "telemetry-contract-revision",
          ownershipHash: "telemetry-contract-ownership",
        }
        const run = await startTestProjectionRun(storage, {
          id: "telemetry-run",
          projectId: "contract-project",
          identity,
          target: { objectTypeId: "ContractDevice" },
          fixedBatchSize: 2,
        })
        const execute = async (throwAfter: boolean) => {
          await storage.transaction(async (tx) => {
            if (!tx.projectionRuns) {
              throw new Error("Contract transaction omitted required storage facades.")
            }
            const header = telemetryHeader(identity, run.run.id, run.run.executionId)
            const session = await tx.ontology.materializations.begin(header)
            await tx.ontology.materializations.apply({ session })
            await tx.ontology.materializations.finalize({
              session,
              finalization: {
                sourceActivations: [],
                result: {
                  kind: "telemetry",
                  commitId: header.commit.id,
                  created: true,
                  eventCount: 0,
                  committedAt: header.commit.committedAt,
                  pointsCreated: 0,
                  pointsUpdated: 0,
                  pointsUnchanged: 0,
                  latestObjectsChanged: 0,
                },
              },
            })
            await tx.projectionRuns.advanceTelemetryCheckpoint({
              id: run.run.id,
              projectId: run.run.projectId,
              identity,
              executionToken: run.execution.executionToken,
              batchOrdinal: 0,
              batchRowCount: 2,
              batchRowsSkipped: 2,
              inputExhausted: true,
            })
            if (throwAfter) throw new Error("telemetry rollback")
          })
        }

        await expect(execute(true)).rejects.toThrow("telemetry rollback")
        expect(
          await storage.ontology.commits.getByOrigin({
            projectId: "contract-project",
            origin: { kind: "telemetry", projectionRunId: run.run.id, batchOrdinal: 0 },
          })
        ).toBeNull()
        expect(
          await storage.projectionRuns.getById({ projectId: run.run.projectId, id: run.run.id })
        ).toMatchObject({
          telemetryCheckpoint: { nextBatchOrdinal: 0, nextRowOffset: 0, inputExhausted: false },
        })

        await execute(false)
        expect(
          await storage.ontology.commits.getByOrigin({
            projectId: "contract-project",
            origin: { kind: "telemetry", projectionRunId: run.run.id, batchOrdinal: 0 },
          })
        ).toMatchObject({ id: "telemetry-commit" })
        expect(
          await storage.projectionRuns.getById({ projectId: run.run.projectId, id: run.run.id })
        ).toMatchObject({
          telemetryCheckpoint: { nextBatchOrdinal: 1, nextRowOffset: 2, inputExhausted: true },
        })
      })
    })
  })
}

async function createReadyEmptyCandidate(
  storage: OntologyStorageContractStorage,
  runId: string,
  materializationId: string,
  versionId: string,
  projectionId?: string
): Promise<ReadyCandidate> {
  const identity = replacementIdentity(versionId, projectionId)
  const run = await startTestProjectionRun(storage, {
    id: runId,
    projectId: "contract-project",
    identity,
    target: { objectTypeId: "ContractDevice" },
  })
  const execution = run.execution
  const source = { projectionId: identity.projectionId }
  await storage.ontology.sources.beginMaterialization({
    projectId: run.run.projectId,
    source,
    materializationId,
    execution,
    projectionKind: "object",
    protocol: "replacement",
    datasetVersion: identity.datasetVersion,
    projectionRevision: identity.projectionRevision,
    ownershipHash: identity.ownershipHash,
    ontologyRevision: identity.ontologyRevision,
    assertionRevision: "assertion-contract-revision",
    createdAt: identity.datasetVersion.createdAt,
  })
  await storage.ontology.sources.markReady({
    projectId: run.run.projectId,
    source,
    materializationId,
    execution,
    rootCount: 0,
    assertionCount: 0,
    readyAt: new Date(Date.parse(identity.datasetVersion.createdAt) + 1_000).toISOString(),
  })
  return { identity, execution, materializationId, source, executionId: run.run.executionId }
}

/** Ends the run that staged `candidate`, so the next run of its projection may start. */
async function endRun(
  storage: OntologyStorageContractStorage,
  candidate: ReadyCandidate
): Promise<void> {
  await storage.projectionRuns.finish({
    projectId: "contract-project",
    id: candidate.execution.projectionRunId,
    identity: candidate.identity,
    executionToken: candidate.execution.executionToken,
    protocol: "replacement",
    status: "succeeded",
  })
}

async function activateEmptyCandidate(
  storage: OntologyStorageContractStorage,
  candidate: ReadyCandidate,
  expectedActive: OntologySourceRecord | null,
  commitId: string,
  committedAt: string
): Promise<void> {
  const expected = {
    source: candidate.source,
    activeMaterializationId: expectedActive?.materializationId ?? null,
    lastCommitId: expectedActive?.lastCommitId ?? null,
  }
  const header: MaterializationPlanHeader = {
    commit: {
      projectId: "contract-project",
      id: commitId,
      idempotencyKey: `projection:${commitId}`,
      requestHash: `hash:${commitId}`,
      executionId: candidate.executionId,
      origin: {
        kind: "projection",
        projectionId: candidate.source.projectionId,
        projectionRunId: candidate.execution.projectionRunId,
        datasetId: candidate.identity.datasetVersion.datasetId,
        datasetVersionId: candidate.identity.datasetVersion.versionId,
      },
      ontologyRevision: candidate.identity.ontologyRevision,
      projectionRevision: candidate.identity.projectionRevision,
      ownershipHash: candidate.identity.ownershipHash,
      intent: {
        kind: "projection",
        source: candidate.source,
        datasetVersion: candidate.identity.datasetVersion,
      },
      committedAt,
    },
    expected: { sources: [expected], objects: [], links: [], linkScopes: [], points: [] },
  }
  const finalization: MaterializationPlanFinalization = {
    sourceActivations: [
      {
        source: candidate.source,
        materializationId: candidate.materializationId,
        execution: candidate.execution,
        projectionKind: "object",
        protocol: "replacement",
        datasetVersion: candidate.identity.datasetVersion,
        projectionRevision: candidate.identity.projectionRevision,
        ownershipHash: candidate.identity.ownershipHash,
        ontologyRevision: candidate.identity.ontologyRevision,
        expected,
        lastCommitId: commitId,
        updatedAt: committedAt,
      },
    ],
    result: {
      kind: "projection",
      commitId,
      created: true,
      eventCount: 0,
      committedAt,
      counts: emptyProjectionCounts,
    },
  }
  const plan = {
    projectId: header.commit.projectId,
    source: candidate.source,
    materializationId: candidate.materializationId,
    execution: candidate.execution,
  }
  await storage.ontology.replacementPlans.open({ ...plan, commit: header.commit })
  for (const entityKind of ["object", "link"] as const) {
    for await (const _page of storage.ontology.replacementPlans.streamState({
      ...plan,
      entityKind,
      pageRows: 1,
    })) {
      // Empty output intentionally has no identities to plan.
    }
  }
  await storage.transaction(async (tx) => {
    if (!tx.projectionRuns) {
      throw new Error("Contract transaction omitted required storage facades.")
    }
    await tx.projectionRuns.lockForMaterialization({
      id: candidate.execution.projectionRunId,
      projectId: header.commit.projectId,
      identity: candidate.identity,
      executionToken: candidate.execution.executionToken,
    })
    const status = await tx.ontology.replacementPlans.refresh(plan)
    if (!status.fresh) throw new Error("An empty plan has nothing to plan again.")
    const session = await tx.ontology.materializations.begin({
      ...header,
      plan: { source: candidate.source, materializationId: candidate.materializationId },
    })
    await tx.ontology.materializations.apply({ session })
    await tx.ontology.materializations.finalize({ session, finalization })
  })
}

function telemetryHeader(
  identity: ProjectionMaterializationIdentity,
  projectionRunId: string,
  executionId: string
): MaterializationPlanHeader {
  if (identity.protocol !== "telemetry") throw new Error("Expected telemetry identity")
  return {
    commit: {
      projectId: "contract-project",
      id: "telemetry-commit",
      idempotencyKey: "telemetry:telemetry-run:0",
      requestHash: "hash:telemetry-run:0",
      executionId,
      origin: {
        kind: "telemetry",
        source: {
          kind: "projection",
          projectionId: identity.projectionId,
          projectionRunId,
          datasetId: identity.datasetVersion.datasetId,
          datasetVersionId: identity.datasetVersion.versionId,
          batchOrdinal: 0,
        },
      },
      ontologyRevision: identity.ontologyRevision,
      projectionRevision: identity.projectionRevision,
      ownershipHash: identity.ownershipHash,
      intent: {
        kind: "telemetry",
        source: {
          kind: "projection",
          projection: { projectionId: identity.projectionId },
          datasetVersion: identity.datasetVersion,
          batchOrdinal: 0,
          sourceRowCount: 2,
          sourceRowsSkipped: 2,
          inputExhausted: true,
        },
        pointCount: 0,
        inputPointCount: 0,
      },
      committedAt: "2026-01-02T00:00:00.000Z",
    },
    expected: { sources: [], objects: [], links: [], linkScopes: [], points: [] },
  }
}
