import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import type {
  ProjectionSourceDeletion,
  ProjectionSourceEntry,
} from "@sixb/core/internal/materialization"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import { createProjectionRunId, getProjectionRegistry } from "@sixb/core/internal/projections"
import { startTestProjectionRun } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { sqliteStoragePath } from "../src/migrations"
import { cleanupSourceVersions } from "../src/ontology-storage/source-cleanup"
import { freshStorageDirectory } from "./fixtures/fresh-storage-directory"

const Device = defineObjectType({
  id: "Device",
  name: "Device",
  properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
})
const devices = defineDataset("liveness.devices", {
  primaryKey: "id",
  schema: [col("id", "string"), col("name", "string")],
})
const projection = defineProjection("liveness-devices", Device)
  .fromDataset(devices)
  .properties({ id: "id", name: "name" })

let directory: string
let storage: SqliteStorage
let db: Database

beforeEach(async () => {
  directory = await freshStorageDirectory()
  storage = new SqliteStorage({ path: directory })
  db = new Database(sqliteStoragePath(directory))
  // Records every rewrite of a root, whichever connection makes it.
  db.exec(`
    CREATE TABLE test_root_writes (root_id INTEGER NOT NULL);
    CREATE TRIGGER test_record_root_writes AFTER UPDATE ON ontology_source_roots
    BEGIN INSERT INTO test_root_writes VALUES (NEW.id); END;
  `)
})

afterEach(async () => {
  db.close()
  await storage.close()
  await rm(directory, { recursive: true, force: true })
})

// Red proof: retire the candidate's roots in SqliteOntologySourceStorage.transitionToAbandoned.
test("abandoning a candidate writes none of its roots and purging removes them", async () => {
  await abandonCandidate()
  expect(db.query("SELECT count(*) AS count FROM test_root_writes").get()).toEqual({ count: 0 })
  expect(
    db.query("SELECT count(*) AS count FROM ontology_source_roots WHERE retired_at IS NULL").get()
  ).toEqual({ count: 3 })

  await storage.ontology.sources.purgeAbandoned({ projectId: "p", limit: 100 })
  expect(db.query("SELECT count(*) AS count FROM ontology_source_roots").get()).toEqual({
    count: 0,
  })
  expect(db.query("SELECT count(*) AS count FROM ontology_sources").get()).toEqual({ count: 0 })
})

// Removal proof: drop PLAN_PURGED from purgeAbandonedSourceVersions; the purge then fails on the
// plan's foreign key instead of leaving the version for later.
test("purging keeps an abandoned version until its plan is gone", async () => {
  await abandonCandidate()
  db.run(`INSERT INTO ontology_replacement_plans (
      version_id, project_id, commit_id, committed_at, watermark
    ) SELECT version_id, project_id, 'commit', '2026-01-01T00:00:00.000Z', 0 FROM ontology_sources`)

  await storage.ontology.sources.purgeAbandoned({ projectId: "p", limit: 100 })
  expect(db.query("SELECT count(*) AS count FROM ontology_sources").get()).toEqual({ count: 1 })

  expect(await storage.ontology.replacementPlans.purge({ projectId: "p", limit: 100 })).toBe(1)
  await storage.ontology.sources.purgeAbandoned({ projectId: "p", limit: 100 })
  expect(db.query("SELECT count(*) AS count FROM ontology_sources").get()).toEqual({ count: 0 })
})

// Removal proof: select manifests by `NOT EXISTS` roots again; the plan then walks every
// superseded version, including all those that still hold live roots.
test("cleanup finds drained versions by index, not by walking superseded ones", async () => {
  const { publish, device } = await devicePublisher()
  await publish([device("a", "A")])
  await publish([device("a", "A2")])
  await storage.ontology.replacementPlans.purge({ projectId: "liveness", limit: 1_000 })
  const plans: string[] = []
  const observed = new Proxy(db, {
    get: (target, property) =>
      property === "query"
        ? (sql: string) => {
            const plan = target.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all()
            plans.push(...plan.map((row) => row.detail))
            return target.query(sql)
          }
        : Reflect.get(target, property, target),
  })

  cleanupSourceVersions(observed, {
    projectId: "liveness",
    terminalBefore: "2100-01-01T00:00:00.000Z",
    limit: 100,
  })
  expect(
    plans.filter((detail) => /^(SCAN|SEARCH) versions\b/.test(detail) && !detail.includes("rowid"))
  ).toEqual([
    "SEARCH versions USING COVERING INDEX idx_ontology_sources_drained (project_id=? AND terminal_at<?)",
  ])
  expect(db.query("SELECT status FROM ontology_sources").all()).toEqual([{ status: "active" }])
})

/** A candidate staged with three roots, then abandoned. */
async function abandonCandidate(): Promise<void> {
  const identity = {
    projectionId: "source",
    projectionKind: "object" as const,
    protocol: "replacement" as const,
    datasetVersion: {
      datasetId: "dataset",
      versionId: "v1",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    projectionRevision: "projection",
    ontologyRevision: "ontology",
    ownershipHash: "ownership",
  }
  const run = await startTestProjectionRun(storage, {
    projectId: "p",
    id: "run",
    identity,
    target: { objectTypeId: "Device" },
  })
  const input = {
    projectId: "p",
    source: { projectionId: "source" },
    materializationId: "candidate",
    execution: run.execution,
  }
  await storage.ontology.sources.beginMaterialization({
    ...input,
    ...identity,
    assertionRevision: "assertion",
    createdAt: identity.datasetVersion.createdAt,
  })
  await storage.ontology.sources.stageRows({
    ...input,
    rows: ["a", "b", "c"].map((primaryId, stagingOrdinal) => {
      const root = { kind: "object" as const, ref: { objectTypeId: "Device", primaryId } }
      return { root, stagingOrdinal, assertion: { ...root, properties: { id: primaryId } } }
    }),
  })

  await storage.ontology.sources.abandon({
    kind: "candidate",
    ...input,
    abandonedAt: "2026-01-01T00:01:00.000Z",
  })
}

/** Publishes the device projection the way a projection worker does, one dataset version a call. */
async function devicePublisher() {
  const host = new SixbHost({
    id: "liveness",
    ontology: [Device],
    datasets: [devices],
    projections: [projection],
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
  })
  await host.closeBroker()
  const source = { projectionId: projection.id }
  let published = 0
  // What a projection worker does once it has read its dataset: claim the run, replace, finish.
  const publish = async (
    entries: readonly (ProjectionSourceEntry | ProjectionSourceDeletion)[],
    delta = false
  ) => {
    const version = ++published
    const dispatch = getProjectionRegistry(host).resolveDispatch(projection.id)
    const datasetVersion = {
      datasetId: dispatch.datasetId,
      versionId: `v${version}`,
      createdAt: `2026-01-0${version}T00:00:00.000Z`,
    }
    const identity = {
      projectionId: projection.id,
      projectionKind: "object" as const,
      protocol: "replacement" as const,
      datasetVersion,
      ontologyRevision: dispatch.ontologyRevision,
      projectionRevision: dispatch.projectionRevision,
      ownershipHash: dispatch.ownershipHash,
    }
    const id = createProjectionRunId(host.id, identity)
    const claim = await startTestProjectionRun(storage, {
      projectId: host.id,
      id,
      identity,
      target: { objectTypeId: Device.id },
    })
    const execution = await storage.executions.getById({
      projectId: host.id,
      id: claim.run.executionId,
    })
    const { ontologyMutations } = bindDurablePrimitiveExecution(host, {
      execution: execution!,
      primitive: { kind: "projection", id: projection.id, runId: id },
    })
    const active = delta ? await ontologyMutations.getProjectionSource?.(source) : null
    await ontologyMutations.replaceProjection({
      source,
      datasetVersion,
      execution: claim.execution,
      entries: (async function* () {
        yield* entries
      })(),
      ...(active?.lastCommitId
        ? {
            base: {
              materializationId: active.materializationId,
              lastCommitId: active.lastCommitId,
            },
          }
        : {}),
    })
    // The run ends, so the next version's run may start.
    await ontologyMutations.finishProjection({
      source,
      datasetVersion,
      execution: claim.execution,
      protocol: "replacement",
      status: "succeeded",
    })
  }
  const device = (id: string, name: string): ProjectionSourceEntry => {
    const ref = { objectTypeId: Device.id, primaryId: id }
    return {
      root: { kind: "object", ref },
      assertions: [{ kind: "object", ref, properties: { id, name } }],
    }
  }
  return { publish, device }
}
