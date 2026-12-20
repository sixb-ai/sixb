import { describe, expect, test } from "bun:test"
import { MaterializationValidationError } from "../materialization/errors"
import { createEventId } from "../materialization/identity"
import type {
  EditCommitResult,
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionExecution,
  ProjectionMaterializationIdentity,
} from "../materialization/model"
import { projectionEntityKey } from "../materialization/refs"
import type { OntologyMaterializerDependencies } from "../materializer/materializer"
import { defineObjectType, link, OntologyRegistry, prop } from "../ontology"
import { migrateStorage } from "../storage/migrations"
import type {
  IncidentLinkKind,
  IncidentLinkPage,
  IncidentLinkPosition,
  ListIncidentLinksInput,
  ListOntologyCommitsInput,
  MaterializationPlanHeader,
  MaterializationSession,
  OntologyOutboxFailure,
  SourceChunkStep,
  SourceLinksPendingWrite,
} from "../storage/ontology"
import type { ProjectionRunStorage } from "../storage/projection-runs"
import { createMaterializerTestFixture } from "./materializer-fixture"
import {
  commitEmptyEdit,
  commitExactObject,
  contractEditHeader,
  contractEditResult,
  ensureContractExecution,
  type OntologyContractStorage,
} from "./ontology-contract-fixture"
import { startTestProjectionRun } from "./projection-execution"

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

interface ReplacementRun {
  readonly identity: Extract<
    ProjectionMaterializationIdentity,
    { readonly projectionKind: "object" }
  >
  readonly execution: ProjectionExecution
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
              result: contractEditResult(header.commit.id),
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
              result: contractEditResult("leaked-session"),
            })
          ).rejects.toThrow("inactive")
        })
      })
    })

    test("moves a source with the commits of one run, each on the head it expects", async () => {
      await withStorage(async (storage) => {
        const first = await startReplacement(storage, "run-first", "01")
        const opens = {
          kind: "opens",
          applying: {
            projectionRunId: "run-first",
            versions: [sourceVersion(first)],
            first: true,
            changesSuffice: false,
          },
        } as const
        await commitSourceChunk(storage, first, {
          id: "first-opens",
          at: "2026-01-03T00:00:00.000Z",
          step: opens,
          head: null,
          batchOrdinal: 0,
          writes: ["one"],
        })
        await commitSourceChunk(storage, first, {
          id: "first-continues",
          at: "2026-01-03T00:01:00.000Z",
          step: { kind: "continues" },
          batchOrdinal: 1,
          writes: ["two"],
        })
        // Only the commits that move the record are its head.
        expect(await activeSource(storage, first)).toMatchObject({
          projectionRunId: "run-first",
          applying: opens.applying,
          lastCommitId: "first-opens",
          createdAt: "2026-01-03T00:00:00.000Z",
        })

        await commitSourceChunk(storage, first, {
          id: "first-closes",
          at: "2026-01-03T00:02:00.000Z",
          step: { kind: "closes" },
          head: "first-opens",
          deletes: ["one"],
        })
        expect(await activeSource(storage, first)).toMatchObject({
          applying: null,
          lastCommitId: "first-closes",
          createdAt: "2026-01-03T00:00:00.000Z",
          updatedAt: "2026-01-03T00:02:00.000Z",
        })
        expect(await liveRootKeys(storage, first)).toEqual([rootKey("two")])
        // A run names the commit that closed it, whichever others it took.
        expect(
          await storage.ontology.commits.getByOrigin({
            projectId: "contract-project",
            origin: { kind: "projection", projectionRunId: "run-first" },
          })
        ).toMatchObject({ id: "first-closes" })

        const again = { step: { kind: "closes" }, writes: ["three"] } as const
        await expect(
          commitSourceChunk(storage, first, {
            ...again,
            id: "first-closes-twice",
            at: "2026-01-03T00:03:00.000Z",
            head: "first-closes",
          })
        ).rejects.toMatchObject({ kind: "run-correlation" })
        await endRun(storage, first)

        const second = await startReplacement(storage, "run-second", "02")
        await expect(
          commitSourceChunk(storage, second, {
            ...again,
            id: "second-stale-head",
            at: "2026-01-04T00:00:00.000Z",
            head: "first-opens",
          })
        ).rejects.toMatchObject({ kind: "source-materialization" })
        await expect(
          commitSourceChunk(storage, second, {
            id: "second-never-opened",
            at: "2026-01-04T00:00:00.000Z",
            step: { kind: "continues" },
            batchOrdinal: 1,
            writes: ["three"],
          })
        ).rejects.toMatchObject({ kind: "source-materialization" })
        // Neither left anything behind.
        expect(await liveRootKeys(storage, first)).toEqual([rootKey("two")])
        expect(await activeSource(storage, first)).toMatchObject({ lastCommitId: "first-closes" })
      })
    })

    test("lists the versions each source holds values of, in one read", async () => {
      await withStorage(async (storage) => {
        const list = async (projectId = "contract-project") => {
          const active = await storage.ontology.sources.listActive({ projectId })
          return active
            .map(({ source, ...held }) =>
              held.datasetVersion
                ? [source.projectionId, held.datasetVersion.versionId, held.projectionRevision]
                : [source.projectionId, "earlier versions"]
            )
            .map((parts) => parts.join(" "))
            .sort()
        }
        expect(await list()).toEqual([])

        const devices = await startReplacement(storage, "run-a", "01")
        const closes = { step: { kind: "closes" }, head: null } as const
        const at = "2026-01-06T00:00:00.000Z"
        await commitSourceChunk(storage, devices, { ...closes, id: "commit-a", at })
        await endRun(storage, devices)
        const others = await startReplacement(storage, "run-b", "02", "contract.others")
        await commitSourceChunk(storage, others, { ...closes, id: "commit-b", at })

        // A run that started and committed nothing has no version to list.
        await startReplacement(storage, "run-d", "07", "contract.pending")
        const newer = await startReplacement(storage, "run-c", "05")
        await commitSourceChunk(storage, newer, {
          id: "commit-c",
          at,
          step: {
            kind: "opens",
            applying: {
              projectionRunId: "run-c",
              versions: [sourceVersion(newer)],
              earlierVersions: true,
              first: false,
              changesSuffice: false,
            },
          },
          head: "commit-a",
          batchOrdinal: 0,
        })

        expect(await list()).toEqual([
          "contract.devices 01 projection-contract-revision",
          "contract.devices 05 projection-contract-revision",
          "contract.devices earlier versions",
          "contract.others 02 projection-contract-revision",
        ])
        expect(await list("other-project")).toEqual([])
      })
    })

    test("pages the links around some objects, one end of an object after another", async () => {
      await withStorage(async (storage) => {
        await seedIncidentLinks(storage)
        const list = (kind: IncidentLinkKind, limit: number, ids = ["b", "a"]) =>
          incidentLinkPages(storage, { kind, limit, objects: ids.map(contractDevice) })

        // `b` is linked to itself and to `a`: each end of it is in order, whatever wrote the link.
        const effective = [
          ["b many a", "b many b", "b many c"],
          ["a many b", "c many b"],
          ["a many b", "a many c"],
          ["b many a"],
        ].flat()
        for (const limit of [1, 2, 3, 100]) {
          const pages = await list("effective", limit)
          expect(pages.flat()).toEqual(effective)
          expect(Math.max(...pages.map((page) => page.length))).toBeLessThanOrEqual(limit)
        }
        expect(await list("effective", 100, ["nothing"])).toEqual([[]])
        expect(await list("effective", 100, [])).toEqual([[]])

        // The edits still want the links whose target went.
        const asserted = [...effective.slice(0, 7), "a many gone", "a one gone", "b many a"]
        for (const limit of [1, 2, 100]) {
          expect((await list("asserted", limit)).flat()).toEqual(asserted)
        }
      })
    })

    // Removal proof: in the provider's `apply`, number each part's events from zero, or keep the work
    // of the part before; in `applyEditPlan`, never clear `part`.
    test("writes the links that follow an object by parts, in one commit", async () => {
      await withStorage(async (storage) => {
        const parts: number[] = []
        const { commit } = await seedHub(storage, {
          batching: { editPartLinks: 2 },
          observeCoreBuffer: (boundary, rows) => {
            if (boundary === "edits.following-links") parts.push(rows)
          },
        })
        const both = ["hub", "other"].map(contractDevice)

        // One link the edit names, one between the two objects, one from the hub to itself.
        const deleted = await commit([
          { id: "unlink", kind: "link.delete", ref: contractLink("hub", "many", "leaf-0") },
          ...both.map((ref) => ({
            id: `delete-${ref.primaryId}`,
            kind: "object.delete" as const,
            ref,
          })),
        ])
        expect(deleted.eventCount).toBe(12)
        expect(deleted.changes.links).toHaveLength(3)
        expect(deleted.changes.omittedLinks).toBe(7)
        expect(await commitEventTypes(storage, deleted)).toEqual([
          ...Array(2).fill("object.deleted"),
          ...Array(10).fill("link.deleted"),
        ])
        expect(await hubLinks(storage)).toEqual([])

        const created = await commit(
          both.map((ref) => ({
            id: `create-${ref.primaryId}`,
            kind: "object.create" as const,
            ref,
            properties: { id: ref.primaryId },
          }))
        )
        expect(created.changes.omittedLinks).toBe(7)
        expect(await commitEventTypes(storage, created)).toEqual([
          ...Array(2).fill("object.created"),
          ...Array(9).fill("link.created"),
        ])
        expect(await hubLinks(storage)).toEqual([
          "hub many hub",
          "hub many leaf-1",
          "hub many leaf-2",
          "hub many leaf-3",
          "hub many other",
          "leaf-0 one hub",
          "leaf-1 one hub",
          "leaf-2 one hub",
          "leaf-3 one hub",
        ])
        expect(Math.max(...parts)).toBe(2)
      })
    })

    test("takes a telemetry append whole, and no end before the last part", async () => {
      await withStorage(async (storage) => {
        const header = contractEditHeader("parts")
        const unended = storage.transaction(async (tx) => {
          await ensureContractExecution(tx, header)
          const { materializations } = tx.ontology
          const session = await materializations.begin(header)
          await materializations.apply({ session, continues: true })
          await materializations.finalize({
            session,
            result: contractEditResult(header.commit.id),
          })
        })
        await expect(unended).rejects.toThrow("must apply before it finalizes")

        const { commit } = header
        const append = storage.transaction(async (tx) => {
          await ensureContractExecution(tx, header)
          const session = await tx.ontology.materializations.begin({
            ...header,
            commit: {
              ...commit,
              origin: { kind: "telemetry", source: { kind: "runtime", requestId: "parts" } },
              intent: {
                kind: "telemetry",
                source: { kind: "runtime" },
                pointCount: 0,
                inputPointCount: 0,
              },
            },
          })
          await tx.ontology.materializations.apply({ session, continues: true })
        })
        await expect(append).rejects.toThrow("applies whole")
      })
    })

    test("keeps the objects a run left links pending of until a run closes the source", async () => {
      await withStorage(async (storage) => {
        const run = await startReplacement(storage, "run-pending", "01")
        const pending = (page: { after?: OntologyObjectRef; limit: number } = { limit: 10 }) =>
          storage.ontology.sources
            .listLinksPending({
              projectId: "contract-project",
              source: { projectionId: run.identity.projectionId },
              ...page,
            })
            .then((refs) => refs.map(({ primaryId }) => primaryId))
        const opens = {
          kind: "opens",
          applying: {
            projectionRunId: "run-pending",
            versions: [sourceVersion(run)],
            first: true,
            changesSuffice: false,
          },
        } as const
        const at = "2026-01-03T00:00:00.000Z"

        await commitSourceChunk(storage, run, {
          id: "pending-opens",
          at,
          step: opens,
          head: null,
          batchOrdinal: 0,
          linksPending: { added: ["c", "a", "b"].map(contractDevice), settled: [] },
        })
        expect(await pending()).toEqual(["a", "b", "c"])
        expect(await pending({ after: contractDevice("a"), limit: 1 })).toEqual(["b"])

        await commitSourceChunk(storage, run, {
          id: "pending-continues",
          at,
          step: { kind: "continues" },
          batchOrdinal: 1,
          linksPending: {
            added: ["a", "d"].map(contractDevice),
            settled: ["b", "x"].map(contractDevice),
          },
        })
        expect(await pending()).toEqual(["a", "c", "d"])

        await commitSourceChunk(storage, run, {
          id: "pending-closes",
          at,
          step: { kind: "closes" },
          head: "pending-opens",
        })
        expect(await pending()).toEqual([])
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
        const settle = async (tx: Pick<Storage, "ontology">) => {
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

async function startReplacement(
  storage: OntologyStorageContractStorage,
  runId: string,
  versionId: string,
  projectionId?: string
): Promise<ReplacementRun> {
  const identity = replacementIdentity(versionId, projectionId)
  const { run, execution } = await startTestProjectionRun(storage, {
    id: runId,
    projectId: "contract-project",
    identity,
    target: { objectTypeId: "ContractDevice" },
  })
  return { identity, execution, executionId: run.executionId }
}

/** Ends the run, so the next one of its projection may start. */
async function endRun(
  storage: OntologyStorageContractStorage,
  { identity, execution }: ReplacementRun
): Promise<void> {
  await storage.projectionRuns.finish({
    projectId: "contract-project",
    id: execution.projectionRunId,
    identity,
    executionToken: execution.executionToken,
    protocol: "replacement",
    status: "succeeded",
  })
}

interface SourceChunkCommit {
  readonly id: string
  readonly at: string
  readonly step: SourceChunkStep
  /** The source's last commit, checked when given; null when it has none. */
  readonly head?: string | null
  readonly batchOrdinal?: number
  readonly writes?: readonly string[]
  readonly deletes?: readonly string[]
  readonly linksPending?: SourceLinksPendingWrite
}

async function commitSourceChunk(
  storage: OntologyStorageContractStorage,
  { identity, execution, executionId }: ReplacementRun,
  chunk: SourceChunkCommit
): Promise<void> {
  const projectId = "contract-project"
  const source = { projectionId: identity.projectionId }
  const { projectionRunId } = execution
  const { ontologyRevision, projectionRevision, ownershipHash, datasetVersion } = identity
  const header: MaterializationPlanHeader = {
    commit: {
      projectId,
      id: chunk.id,
      idempotencyKey: `projection:${chunk.id}`,
      requestHash: `hash:${chunk.id}`,
      executionId,
      origin: {
        kind: "projection",
        projectionId: source.projectionId,
        projectionRunId,
        datasetId: datasetVersion.datasetId,
        datasetVersionId: datasetVersion.versionId,
        ...(chunk.batchOrdinal === undefined ? {} : { batchOrdinal: chunk.batchOrdinal }),
      },
      ontologyRevision,
      projectionRevision,
      ownershipHash,
      intent: { kind: "projection", source, datasetVersion },
      committedAt: chunk.at,
    },
    expected: {
      sources: chunk.head === undefined ? [] : [{ source, lastCommitId: chunk.head }],
      objects: [],
      links: [],
      linkScopes: [],
      points: [],
    },
  }

  await storage.transaction(async (tx) => {
    const session = await tx.ontology.materializations.begin(header)
    await tx.ontology.sources.writeChunk({
      projectId,
      source,
      projectionRunId,
      projectionKind: "object",
      datasetVersion,
      projectionRevision,
      ownershipHash,
      ontologyRevision,
      assertionRevision: "assertion-contract-revision",
      step: chunk.step,
      writes: (chunk.writes ?? []).map((primaryId) => ({
        root: deviceRoot(primaryId),
        assertionsHash: `hash:${primaryId}`,
        assertions: [{ ...deviceRoot(primaryId), properties: { name: primaryId } }],
      })),
      deletes: (chunk.deletes ?? []).map(deviceRoot),
      ...(chunk.linksPending ? { linksPending: chunk.linksPending } : {}),
      commitId: chunk.id,
      committedAt: chunk.at,
    })
    await tx.ontology.materializations.apply({ session })
    await tx.ontology.materializations.finalize({
      session,
      result: {
        kind: "projection",
        commitId: chunk.id,
        created: true,
        eventCount: 0,
        committedAt: chunk.at,
      },
    })
  })
}

function activeSource(storage: OntologyStorageContractStorage, { identity }: ReplacementRun) {
  return storage.ontology.sources.getActive({
    projectId: "contract-project",
    source: { projectionId: identity.projectionId },
  })
}

async function liveRootKeys(
  storage: OntologyStorageContractStorage,
  { identity }: ReplacementRun
): Promise<string[]> {
  const pages = await Array.fromAsync(
    storage.ontology.sources.readLiveRoots({
      projectId: "contract-project",
      source: { projectionId: identity.projectionId },
      pageRows: 1,
    })
  )
  return pages.flat().map((root) => root.rootKey)
}

function sourceVersion({ identity }: ReplacementRun) {
  return {
    datasetVersion: identity.datasetVersion,
    projectionRevision: identity.projectionRevision,
  }
}

function contractDevice(primaryId: string): OntologyObjectRef {
  return { objectTypeId: ContractDevice.id, primaryId }
}

function deviceRoot(primaryId: string) {
  return { kind: "object", ref: contractDevice(primaryId) } as const
}

const ContractDevice = defineObjectType({
  id: "ContractDevice",
  name: "Device",
  properties: [prop("id", "string", { primary: true, required: true })],
  links: [link.self("many", { cardinality: "many" }), link.self("one", { cardinality: "one" })],
})

function contractLink(source: string, linkId: "many" | "one", target: string): OntologyLinkRef {
  return { source: contractDevice(source), linkId, target: contractDevice(target) }
}

/** An object four others link to, that links to each of them, to one more and to itself. */
async function seedHub(
  storage: OntologyStorageContractStorage,
  dependencies: OntologyMaterializerDependencies
) {
  const ontology = new OntologyRegistry({ sources: [ContractDevice] })
  const projectId = "contract-project"
  await migrateStorage(storage, { projectId, ontology })
  const fixture = createMaterializerTestFixture({ projectId, ontology, storage, dependencies })

  const leaves = [0, 1, 2, 3].map((index) => `leaf-${index}`)
  await fixture.seed({
    objects: ["hub", "other", ...leaves].map((id) => ({ ref: contractDevice(id), properties: {} })),
    links: [
      ...leaves.map((id) => contractLink(id, "one", "hub")),
      ...["hub", "other", ...leaves].map((id) => contractLink("hub", "many", id)),
    ].map((ref) => ({ ref })),
  })
  return fixture
}

/** The links around the hub, each as `source link target`. */
async function hubLinks(storage: OntologyStorageContractStorage): Promise<string[]> {
  const pages = await incidentLinkPages(storage, {
    kind: "effective",
    objects: ["hub", "other"].map(contractDevice),
    limit: 100,
  })
  return [...new Set(pages.flat())].sort()
}

/** The events of a commit in the order it numbered them, checked to go on from zero. */
async function commitEventTypes(
  storage: OntologyStorageContractStorage,
  { commitId, eventCount }: EditCommitResult
): Promise<string[]> {
  const claimed = await storage.ontology.outbox.claim({
    projectId: "contract-project",
    now: "2099-01-01T00:00:00.000Z",
    limit: 1_000,
    leaseId: commitId,
    leaseExpiresAt: "2099-01-01T01:00:00.000Z",
  })
  const events = claimed.filter(({ envelope }) => envelope.commitId === commitId)
  const types = new Map(events.map(({ envelope }) => [envelope.id, envelope.type]))
  expect(types.size).toBe(eventCount)

  return Array.from({ length: eventCount }, (_, ordinal) => {
    const type = types.get(createEventId("contract-project", commitId, ordinal))
    if (!type) throw new Error(`No event ${ordinal} in commit '${commitId}'.`)
    return type
  })
}

/** Links among `a`, `b` and `c`, and two from `a` to an object that is gone. */
async function seedIncidentLinks(storage: OntologyStorageContractStorage): Promise<void> {
  const ontology = new OntologyRegistry({ sources: [ContractDevice] })
  const projectId = "contract-project"
  await migrateStorage(storage, { projectId, ontology })
  const { commit, seed } = createMaterializerTestFixture({ projectId, ontology, storage })

  await seed({
    objects: ["a", "b", "c", "gone"].map((id) => ({ ref: contractDevice(id), properties: {} })),
    links: [
      contractLink("a", "many", "b"),
      contractLink("a", "many", "c"),
      contractLink("a", "many", "gone"),
      contractLink("a", "one", "gone"),
      contractLink("b", "many", "a"),
      contractLink("b", "many", "b"),
      contractLink("b", "many", "c"),
      contractLink("c", "many", "b"),
    ].map((ref) => ({ ref })),
  })
  await commit([{ id: "delete", kind: "object.delete", ref: contractDevice("gone") }])
}

/** Every page of the links around some objects, each link as `source link target`. */
async function incidentLinkPages(
  storage: OntologyStorageContractStorage,
  input: Omit<ListIncidentLinksInput, "session" | "after">
): Promise<string[][]> {
  const pages: string[][] = []
  const rollBack = new Error("The links are read.")

  await storage
    .transaction(async (tx) => {
      const header = contractEditHeader("incident-links")
      await ensureContractExecution(tx, header)
      const session = await tx.ontology.materializations.begin(header)

      let from: IncidentLinkPosition | null = { object: 0, after: null }
      while (from) {
        const { object, after }: IncidentLinkPosition = from
        const objects = input.objects.slice(object)
        const page: IncidentLinkPage = await tx.ontology.materializations.listIncidentLinks({
          ...input,
          session,
          objects,
          after,
        })
        pages.push(
          page.links.map(({ source, linkId, target }) =>
            [source.primaryId, linkId, target.primaryId].join(" ")
          )
        )
        from = page.next && { object: object + page.next.object, after: page.next.after }
      }
      throw rollBack
    })
    .catch((error: unknown) => {
      if (error !== rollBack) throw error
    })
  return pages
}

function rootKey(primaryId: string): string {
  return projectionEntityKey(deviceRoot(primaryId))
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
