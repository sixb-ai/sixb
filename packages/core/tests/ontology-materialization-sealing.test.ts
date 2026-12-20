import { describe, expect, test } from "bun:test"
import { InMemoryStorage } from "../src"
import type { EditCommitResult } from "../src/materialization/model"
import type {
  MaterializationPlanHeader,
  MaterializationPlanWorkRecord,
  MaterializationSession,
  MaterializationStatePage,
  Storage,
} from "../src/storage"
import { getInMemoryOntologyStorageTestingAdapter } from "../src/storage/ontology/in-memory/testing"

const projectId = "project"
const ontologyRevision = "ontology-revision"

function emptyEditHeader(commitId: string): MaterializationPlanHeader {
  return {
    commit: {
      projectId,
      id: commitId,
      idempotencyKey: `runtime:${commitId}`,
      requestHash: commitId,
      executionId: `execution:${commitId}`,
      origin: { kind: "runtime", requestId: commitId },
      ontologyRevision,
      intent: { kind: "edit", mode: "atomic", operationCount: 0 },
      committedAt: "2026-01-01T00:00:00.000Z",
    },
    expected: { sources: [], objects: [], links: [], linkScopes: [], points: [] },
  }
}

function emptyEditResult(header: MaterializationPlanHeader): EditCommitResult {
  return {
    kind: "edit",
    commitId: header.commit.id,
    created: true,
    eventCount: 0,
    committedAt: header.commit.committedAt,
    outcomes: [],
    changes: { objects: [], links: [] },
  }
}

function objectUpsertWork(
  header: MaterializationPlanHeader,
  primaryId: string,
  sortKey: string
): MaterializationPlanWorkRecord {
  return {
    kind: "plan",
    recordKey: `plan:object-upsert:${sortKey}`,
    applyPhase: 4,
    sortKey,
    item: {
      kind: "object-upsert",
      value: {
        row: {
          ref: { objectTypeId: "Device", primaryId },
          properties: { name: primaryId },
          version: 1,
          createdAt: header.commit.committedAt,
          updatedAt: header.commit.committedAt,
          lastCommitId: header.commit.id,
        },
        expected: {
          ref: { objectTypeId: "Device", primaryId },
          exists: false,
        },
      },
    },
  }
}

async function beginMaterialization(
  storage: Pick<Storage, "executions" | "ontology">,
  header: MaterializationPlanHeader
): Promise<MaterializationSession> {
  if (!storage.ontology) throw new Error("missing ontology")
  const execution = await storage.executions.getById({
    projectId: header.commit.projectId,
    id: header.commit.executionId,
  })
  if (!execution) {
    await storage.executions.create({
      id: header.commit.executionId,
      projectId: header.commit.projectId,
      executor: { type: "request", requestId: `request:${header.commit.id}` },
      source: { type: "http", requestId: `request:${header.commit.id}` },
      correlationId: `correlation:${header.commit.id}`,
      authorizationRef: { type: "disabled" },
    })
  }
  return storage.ontology.materializations.begin(header)
}

describe("in-memory ontology materialization finalization", () => {
  test("rejects ontology sessions inherited from a completed transaction", async () => {
    const storage = new InMemoryStorage()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let inheritedBegin: Promise<MaterializationSession> | undefined

    await storage.transaction(() => {
      inheritedBegin = gate.then(() =>
        beginMaterialization(storage, emptyEditHeader("stale-transaction-context"))
      )
    })
    release()

    if (!inheritedBegin) throw new Error("Expected inherited session attempt")
    await expect(inheritedBegin).rejects.toThrow("require an active storage transaction")
  })

  test("invalidates partially consumed streams when their transaction closes", async () => {
    const storage = new InMemoryStorage()
    let leaked: AsyncIterator<MaterializationStatePage> | undefined

    await expect(
      storage.transaction(async (tx) => {
        if (!tx.ontology) throw new Error("missing ontology")
        const session = await beginMaterialization(tx, emptyEditHeader("leaked-stream"))
        const requests = (async function* () {
          yield {
            objects: [
              { objectTypeId: "Device", primaryId: "one" },
              { objectTypeId: "Device", primaryId: "two" },
            ],
            links: [],
            linkScopes: [],
            incidentObjects: [],
            points: [],
          }
        })()
        leaked = tx.ontology.materializations
          .streamState({ session, requests, pageRows: 1 })
          [Symbol.asyncIterator]()
        expect((await leaked.next()).done).toBe(false)
      })
    ).rejects.toThrow("unfinished materialization session")

    if (!leaked) throw new Error("Expected leaked iterator")
    await expect(leaked.next()).rejects.toThrow("session is inactive")
  })

  test("requires telemetry classification coverage", async () => {
    const storage = new InMemoryStorage()
    const telemetryHeader: MaterializationPlanHeader = {
      commit: {
        projectId,
        id: "telemetry-classification",
        idempotencyKey: "runtime:telemetry-classification",
        requestHash: "telemetry-classification",
        executionId: "execution:telemetry-classification",
        origin: {
          kind: "telemetry",
          source: { kind: "runtime", requestId: "telemetry-classification" },
        },
        ontologyRevision,
        intent: {
          kind: "telemetry",
          pointCount: 1,
          inputPointCount: 1,
          source: { kind: "runtime" },
        },
        committedAt: "2026-01-03T00:00:00.000Z",
      },
      expected: { sources: [], objects: [], links: [], linkScopes: [], points: [] },
    }
    await expect(
      storage.transaction(async (tx) => {
        if (!tx.ontology) throw new Error("missing ontology")
        const session = await beginMaterialization(tx, telemetryHeader)
        await tx.ontology.materializations.apply({ session })
        await tx.ontology.materializations.finalize({
          session,
          result: {
            kind: "telemetry",
            commitId: telemetryHeader.commit.id,
            created: true,
            eventCount: 0,
            committedAt: telemetryHeader.commit.committedAt,
            pointsCreated: 0,
            pointsUpdated: 0,
            pointsUnchanged: 1,
            latestObjectsChanged: 0,
          },
        })
      })
    ).rejects.toThrow("point classification coverage")
  })

  test("finalizes only once the staged plan applies, and stages nothing after", async () => {
    const storage = new InMemoryStorage()
    const header = emptyEditHeader("unapplied-plan")
    await expect(
      storage.transaction(async (tx) => {
        if (!tx.ontology) throw new Error("missing ontology")
        const session = await beginMaterialization(tx, header)
        await tx.ontology.materializations.stageWork({
          session,
          records: [objectUpsertWork(header, "one", "61")],
        })
        await tx.ontology.materializations.finalize({
          session,
          result: emptyEditResult(header),
        })
      })
    ).rejects.toThrow("must apply before it finalizes")

    await expect(
      storage.transaction(async (tx) => {
        if (!tx.ontology) throw new Error("missing ontology")
        const session = await beginMaterialization(tx, header)
        await tx.ontology.materializations.apply({ session })
        await tx.ontology.materializations.stageWork({
          session,
          records: [objectUpsertWork(header, "one", "61")],
        })
      })
    ).rejects.toThrow("once vector changes stream or the plan applies")
  })

  test("applies the staged plan once, in phase order", async () => {
    const storage = new InMemoryStorage()
    const header = emptyEditHeader("ordered-plan")
    const writes: string[] = []
    getInMemoryOntologyStorageTestingAdapter(storage.ontology).setTestHooks({
      beforeWrite(boundary) {
        writes.push(boundary)
      },
    })
    const link = {
      source: { objectTypeId: "Device", primaryId: "one" },
      linkId: "parent",
      target: { objectTypeId: "Device", primaryId: "two" },
    }
    await storage.transaction(async (tx) => {
      if (!tx.ontology) throw new Error("missing ontology")
      const session = await beginMaterialization(tx, header)
      await tx.ontology.materializations.stageWork({
        session,
        records: [
          {
            kind: "plan",
            recordKey: "plan:link-upsert:61",
            applyPhase: 5,
            sortKey: "61",
            item: {
              kind: "link-upsert",
              value: {
                row: {
                  ref: link,
                  createdAt: header.commit.committedAt,
                  updatedAt: header.commit.committedAt,
                  lastCommitId: header.commit.id,
                },
                expected: { ref: link, exists: false },
              },
            },
          },
          objectUpsertWork(header, "two", "62"),
          objectUpsertWork(header, "one", "61"),
        ],
      })
      await tx.ontology.materializations.apply({ session })
      await expect(tx.ontology.materializations.apply({ session })).rejects.toThrow(
        "applies once per session"
      )
      await tx.ontology.materializations.finalize({
        session,
        result: emptyEditResult(header),
      })
    })
    expect(writes.filter((boundary) => boundary.startsWith("effective."))).toEqual([
      "effective.object.upsert",
      "effective.object.upsert",
      "effective.link.upsert",
    ])
  })
})
