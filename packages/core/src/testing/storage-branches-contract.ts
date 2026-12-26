import { describe, expect, test } from "bun:test"
import {
  artifactRef,
  col,
  defineDataset,
  defineMigration,
  defineObjectType,
  defineProjection,
  link,
  type MigrationDefinition,
  type ObjectTypeWithPropertyTokens,
  OntologyRegistry,
  prop,
  ref,
  SixbHost,
} from ".."
import { InMemoryBlobStorage } from "../blob-storage"
import { InMemoryBroker } from "../broker"
import { captureSixbFailure } from "../errors/internal"
import { restoreTrustedPrimitiveExecutionScope } from "../execution/durable"
import { InMemoryLakeStorage } from "../lake-storage"
import { createOntologyMaterializer, ProjectionRegistry } from "../materializer"
import type { Branches } from "../provider-branches"
import { migrateStorage } from "../storage/migrations"
import type { OntologyMigrationStorage } from "../storage/ontology/migrations"
import type { ProjectionRunClaim } from "../storage/projection-runs"
import { SYNC_RUN_FAILURE_CODES } from "../storage/sync-runs"
import type { Storage } from "../storage/types"
import { withBranchLogins } from "./branch-logins"
import { createTestSixb } from "./execution"
import { reclaimTestProjectionRun, startTestProjectionRun } from "./projection-execution"
import { startTestSyncRun } from "./sync-execution"

export interface StorageBranchesContractSuiteOptions<TStorage extends Storage> {
  /** Production's storage for one test: migrated, holding no project yet, with `branches`. */
  readonly createStorage: () => Promise<TStorage>
  /** Releases it, with every branch it still holds. */
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /** Per test. A SQL provider creates a schema and runs its migrations for each branch. */
  readonly timeoutMs?: number
}

const PROJECT = "storage-branches-contract"
const AT = new Date("2026-12-01T10:00:00.000Z")
const BRIEF = "art_k3m9q2x7tp"
const ALICE = { type: "user", id: "usr_alice" } as const
const LATER = new Date("2026-12-31T10:00:00.000Z")

const Customer = defineObjectType({
  id: "BranchCustomer",
  name: "Customer",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string"),
    prop("email", "string", { unique: true }),
  ],
})

const Invoice = defineObjectType({
  id: "BranchInvoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("amount", "double"),
    prop("brief", ref.artifact(), { nullable: true }),
  ],
  links: [link("customer", Customer, { cardinality: "one" })],
})

const Meter = defineObjectType({
  id: "BranchMeter",
  name: "Meter",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
})
const readings = defineDataset("branch.readings", {
  schema: [col("meter_id", "string"), col("at", "timestamp"), col("value", "float64")],
})
const readingsProjection = defineProjection("branch-readings", Meter.p.temperature)
  .fromDataset(readings)
  .points({ objectId: "meter_id", at: "at", value: "value" })

// The branch's code renames a customer's `name` to `fullName`, with the migration that moves it.
const RenamedCustomer = defineObjectType({
  id: Customer.id,
  name: "Customer",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("fullName", "string"),
    prop("email", "string", { unique: true }),
  ],
})

const RenamedInvoice = defineObjectType({
  id: Invoice.id,
  name: "Invoice",
  properties: Invoice.properties,
  links: [link("customer", RenamedCustomer, { cardinality: "one" })],
})

const renameName = defineMigration("customer-full-name", RenamedCustomer).renameProperty(
  "name",
  "fullName"
)

/**
 * `Storage.branches` on a storage provider: a branch holds production's data as it was at
 * `create`, without its sessions, credentials, connections, conversations or run history, and
 * nothing either one writes afterwards reaches the other.
 */
export function runStorageBranchesContractSuite<TStorage extends Storage>(
  label: string,
  options: StorageBranchesContractSuiteOptions<TStorage>
): void {
  const timeout = options.timeoutMs ?? 30_000

  async function withStorage(
    run: (storage: TStorage, branches: Branches<Storage>) => Promise<void>
  ): Promise<void> {
    const storage = await options.createStorage()
    try {
      if (!storage.branches) throw new Error(`[Sixb] ${label} has no branches.`)
      await run(storage, withBranchLogins<Storage>(storage.branches))
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test(
      "a branch holds the data, its members and edits, and none of the sessions, credentials, connections, threads or runs",
      async () => {
        await withStorage(async (production, branches) => {
          const seeded = await seed(production)

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")

          expect(await objectOf(branch, Customer.id, "c1")).toMatchObject({
            properties: { id: "c1", name: "Ada", email: "ada@example.com" },
          })
          expect(await objectOf(branch, Invoice.id, "i1")).toMatchObject({
            properties: { id: "i1", amount: 10 },
          })
          expect(await linkTargets(branch, Invoice.id, "i1")).toEqual(["c1"])

          // Unique values come along: another customer cannot take Grace's email on the branch.
          const taken = await createTestSixb(host(branch))
            .objects(Customer)
            .upsert({ properties: { id: "c9", name: "Grace 2", email: "grace@example.com" } })
            .catch((error: unknown) => error)
          expect(taken).toBeInstanceOf(Error)
          expect(await objectOf(branch, Customer.id, "c9")).toBe(null)

          expect(await branch.auth?.users.getById({ projectId: PROJECT, id: "usr_alice" })).toEqual(
            expect.objectContaining({ id: "usr_alice", email: "alice@example.com" })
          )
          expect(
            await branch.auth?.groupMemberships.listForUser({
              projectId: PROJECT,
              userId: "usr_alice",
            })
          ).toEqual([expect.objectContaining({ groupId: "owners" })])

          // A service account comes along, without the session it was created in.
          const account = await branch.auth?.serviceAccounts.getById({
            projectId: PROJECT,
            id: "svc_ingest",
          })
          expect(account).toMatchObject({ name: "Ingest" })
          expect(account?.createdBySessionId).toBeUndefined()

          // A commit keeps its place and what it did; its execution is the copy's own.
          const commit = await branch.ontology.commits.getById({
            projectId: PROJECT,
            id: seeded.commitId,
          })
          expect(commit?.id).toBe(seeded.commitId)
          expect(
            await branch.executions.getById({ projectId: PROJECT, id: commit!.executionId })
          ).toMatchObject({ executor: { type: "kernel" } })

          expect(await branch.auth?.sessions.getById({ projectId: PROJECT, id: "ses_1" })).toBe(
            null
          )
          expect(await branch.auth?.accessTokens.getById({ projectId: PROJECT, id: "tok_1" })).toBe(
            null
          )
          expect(
            await branch.connectorConnections?.getConnectionRun({
              projectId: PROJECT,
              connectorId: "crm",
              runId: "run-a",
            })
          ).toBe(null)
          expect(await branch.agents?.threads.getById({ projectId: PROJECT, id: "thr_1" })).toBe(
            null
          )
          expect(
            await branch.executions.getById({ projectId: PROJECT, id: seeded.executionId })
          ).toBe(null)

          // Production keeps all of it.
          expect(
            await production.auth?.sessions.getById({ projectId: PROJECT, id: "ses_1" })
          ).not.toBe(null)
          expect(
            await production.executions.getById({ projectId: PROJECT, id: seeded.executionId })
          ).not.toBe(null)
        })
      },
      timeout
    )

    test(
      "what a branch writes stays on it, and what production writes after create never reaches it",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")

          const onBranch = createTestSixb(host(branch))
          await onBranch.objects(Customer).upsert({ properties: { id: "c1", name: "Ada B." } })
          await onBranch.objects(Customer).upsert({ properties: { id: "c3", name: "Linus" } })
          await branch.auth?.users.create({
            projectId: PROJECT,
            id: "usr_branch",
            email: "branch@example.com",
          })

          const onProduction = createTestSixb(host(production))
          await onProduction.objects(Customer).upsert({ properties: { id: "c4", name: "Edsger" } })
          await onProduction.objects(Invoice).byId("i1").unlink(Invoice.l.customer, {
            objectTypeId: Customer.id,
            primaryId: "c1",
          })

          expect(await objectOf(production, Customer.id, "c1")).toMatchObject({
            properties: { name: "Ada" },
          })
          expect(await objectOf(production, Customer.id, "c3")).toBe(null)
          expect(
            await production.auth?.users.getById({ projectId: PROJECT, id: "usr_branch" })
          ).toBe(null)

          expect(await objectOf(branch, Customer.id, "c1")).toMatchObject({
            properties: { name: "Ada B." },
          })
          expect(await objectOf(branch, Customer.id, "c4")).toBe(null)
          expect(await linkTargets(branch, Invoice.id, "i1")).toEqual(["c1"])
          expect(await linkTargets(production, Invoice.id, "i1")).toEqual([])
        })
      },
      timeout
    )

    test(
      "a branch's event log starts empty and keeps its own events, and production's are still to be read",
      async () => {
        await withStorage(async (production, branches) => {
          const log = (storage: Storage, type: string) =>
            storage.transaction((tx) =>
              tx.events.append({
                projectId: PROJECT,
                events: [{ type, key: "Order:1", event: {} }],
              })
            )
          const typesIn = async (storage: Storage) =>
            (await storage.events.read({ projectId: PROJECT, limit: 10 })).events.map(
              ({ type }) => type
            )

          // Nobody has read them when the copy is made.
          await log(production, "before")
          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")
          await log(branch, "on-branch")
          await log(production, "after")

          expect(await typesIn(branch)).toEqual(["on-branch"])
          expect(await typesIn(production)).toEqual(["before", "after"])
        })
      },
      timeout
    )

    test(
      "create refuses a name that exists, list names the branches sorted, drop deletes and can repeat",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await branches.create("feature/b")
          await branches.create("feature/a")

          const again = await branches.create("feature/b").catch((error: unknown) => error)
          expect(again).toBeInstanceOf(Error)
          expect(String(again)).toContain("exists")

          expect(await branches.list()).toEqual(["feature/a", "feature/b"])

          await branches.drop("feature/b")
          await branches.drop("feature/b")
          expect(await branches.list()).toEqual(["feature/a"])

          const dropped = await branches.open("feature/b").catch((error: unknown) => error)
          expect(dropped).toBeInstanceOf(Error)

          // The name is free again, and the new branch starts from production as it is now.
          await createTestSixb(host(production))
            .objects(Customer)
            .upsert({ properties: { id: "c5", name: "Barbara" } })
          await branches.create("feature/b")
          const recreated = await branches.open("feature/b")
          expect(await objectOf(recreated, Customer.id, "c5")).not.toBe(null)
        })
      },
      timeout
    )

    test(
      "open refuses a branch that does not exist, and a branch cannot be branched",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)

          const missing = await branches.open("nowhere").catch((error: unknown) => error)
          expect(missing).toBeInstanceOf(Error)
          expect(String(missing)).toContain("nowhere")

          // A branch has no `branches`: it is created from production only.
          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")
          expect(branch.branches).toBeUndefined()
          expect(await branches.list()).toEqual(["feature/churn"])
        })
      },
      timeout
    )

    test(
      "an artifact an object holds opens on the branch, without its comments, conversations or turns",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")
          const artifacts = branch.artifacts!

          const invoice = await objectOf(branch, Invoice.id, "i1")
          expect(invoice?.properties.brief).toEqual(artifactRef(BRIEF))

          // What a reader opens: the artifact, its version and files, and what they kept in it.
          expect(await artifacts.get({ projectId: PROJECT, id: BRIEF })).toMatchObject({
            id: BRIEF,
            kind: "document",
            owner: ALICE,
          })
          expect(
            await artifacts.getVersion({ projectId: PROJECT, artifactId: BRIEF, version: 1 })
          ).toMatchObject({ title: "Brief", entry: "brief.md" })
          expect(
            await artifacts.getState({
              projectId: PROJECT,
              artifactId: BRIEF,
              principal: ALICE,
              key: "zoom",
            })
          ).toMatchObject({ value: "2" })

          // Comments are a conversation, and conversations and Agent turns stay behind.
          expect(await artifacts.listComments({ projectId: PROJECT, id: BRIEF })).toEqual([])
          expect(await artifacts.listThreadIds({ projectId: PROJECT, id: BRIEF })).toEqual([])
          expect(
            await artifacts.listTurnWrites({ projectId: PROJECT, turnRunId: "run_1" })
          ).toEqual([])

          // A version the branch writes stays on it.
          await artifacts.publish({
            projectId: PROJECT,
            artifactId: BRIEF,
            kind: "document",
            version: briefVersion("Brief on the branch"),
          })
          expect(await production.artifacts?.get({ projectId: PROJECT, id: BRIEF })).toMatchObject({
            revision: 1,
          })
          expect(
            await production.artifacts?.listComments({ projectId: PROJECT, id: BRIEF })
          ).toEqual([expect.objectContaining({ id: "cmt_1" })])
        })
      },
      timeout
    )

    test(
      "a branch's code migrates its copy as a deploy does, and production keeps its data and shapes",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await deploy(production, [Customer, Invoice])

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")

          // The branch starts on the shapes production recorded, so it migrates only what its own
          // code changed.
          expect(await customerShape(branch)).toEqual(["email", "id", "name"])

          await deploy(branch, [RenamedCustomer, RenamedInvoice], [renameName])

          expect((await objectOf(branch, Customer.id, "c1"))?.properties).toEqual({
            id: "c1",
            fullName: "Ada",
            email: "ada@example.com",
          })
          expect(await customerShape(branch)).toEqual(["email", "fullName", "id"])
          expect(await settled(branch)).toEqual(["customer-full-name"])

          expect((await objectOf(production, Customer.id, "c1"))?.properties).toMatchObject({
            name: "Ada",
          })
          expect(await customerShape(production)).toEqual(["email", "id", "name"])
          expect(await settled(production)).toEqual([])
        })
      },
      timeout
    )

    // Reproduce, in the provider's copy: leave the telemetry runs behind, and the branch starts both
    // over, on commits it holds already. Give their commits the copy's execution, and the open run
    // fails on its first batch, which another execution made.
    test(
      "a telemetry projection goes on from production's runs, and the branch finishes an open one",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await deploy(production, [Customer, Invoice, Meter])
          await createTestSixb(host(production, [Customer, Invoice, Meter]))
            .objects(Meter)
            .upsert({ properties: { id: "m1" } })

          const ended = await startReadings(production, "v1")
          await appendReading(production, ended, { batchOrdinal: 0, last: true })
          await endReadings(production, ended)
          const open = await startReadings(production, "v2")
          const first = await appendReading(production, open, { batchOrdinal: 0, last: false })

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")
          expect(await readingsRun(branch, "v1")).toEqual(await readingsRun(production, "v1"))
          expect(await readingsRun(branch, "v2")).toMatchObject({
            status: "running",
            telemetryCheckpoint: { nextBatchOrdinal: 1 },
          })
          const execution = { projectId: PROJECT, id: open.run.executionId }
          expect(await branch.executions.getById(execution)).toEqual(
            await production.executions.getById(execution)
          )

          // The branch's worker takes the run over: the batch production wrote is done.
          const taken = await reclaimTestProjectionRun(branch.projectionRuns!, {
            projectId: PROJECT,
            execution: open.execution,
          })
          expect(await appendReading(branch, taken, { batchOrdinal: 0, last: false })).toEqual({
            ...first,
            created: false,
          })
          await appendReading(branch, taken, { batchOrdinal: 1, last: true })
          await endReadings(branch, taken)

          // Production's own goes on, where it was.
          expect(await readingsRun(production, "v2")).toMatchObject({
            status: "running",
            telemetryCheckpoint: { nextBatchOrdinal: 1 },
          })
          await appendReading(production, open, { batchOrdinal: 1, last: true })
        })
      },
      timeout
    )

    // Reproduce, in the provider's copy: leave the sync runs behind, and the branch's first run reads
    // its source from the start. Copy them all, and it goes on from a connected account's position,
    // or holds a run production still works on.
    test(
      "a sync goes on from its last run that succeeded, and brings none of the others",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await endSync(production, "tickets-1", { status: "succeeded", cursor: "a" })
          await endSync(production, "tickets-2", { status: "succeeded", cursor: "b" })
          await endSync(production, "tickets-3", { status: "failed" })
          await endSync(production, "posts-1", { status: "succeeded", cursor: "c", account: "ada" })
          await startSync(production, "tickets-4")

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")

          const { runs } = await branch.syncRuns!.list({ projectId: PROJECT })
          expect(runs).toMatchObject([
            {
              id: "tickets-2",
              syncId: "tickets",
              status: "succeeded",
              checkpoint: { cursor: "b" },
            },
          ])

          // The run is production's, its execution the copy's own.
          expect(
            await branch.executions.getById({ projectId: PROJECT, id: runs[0]!.executionId })
          ).toMatchObject({ executor: { type: "kernel" } })

          // The branch's next run is its own: production's stays where it was.
          await endSync(branch, "tickets-4", { status: "succeeded", cursor: "branch" })
          expect(
            await production.syncRuns!.getById({ projectId: PROJECT, id: "tickets-4" })
          ).toMatchObject({ status: "running" })
        })
      },
      timeout
    )

    // Reproduce: copy a migration run's `execution_id` as production's. The branch's batches then
    // cite an execution the branch doesn't hold, which PostgreSQL and SQLite refuse.
    test(
      "a migration run production left open finishes on the branch, and only there",
      async () => {
        await withStorage(async (production, branches) => {
          await seed(production)
          await deploy(production, [Customer, Invoice])

          // Production's deploy passes the point of no return, then its process dies.
          const crashed = await deploy(
            killedBeforeAnyBatch(production),
            [RenamedCustomer, RenamedInvoice],
            [renameName]
          ).catch((error: unknown) => error)
          expect(String(crashed)).toContain("the process was killed")

          await branches.create("feature/churn")
          const branch = await branches.open("feature/churn")
          expect(await branch.ontology.migrations?.getOpenRun({ projectId: PROJECT })).not.toBe(
            null
          )

          // The branch's start finishes the run on its copy.
          await deploy(branch, [RenamedCustomer, RenamedInvoice], [renameName])
          expect(await branch.ontology.migrations?.getOpenRun({ projectId: PROJECT })).toBe(null)
          expect((await objectOf(branch, Customer.id, "c2"))?.properties).toMatchObject({
            fullName: "Grace",
          })

          // Production's run is still open, and its objects untouched: its next deploy finishes it.
          expect(await production.ontology.migrations?.getOpenRun({ projectId: PROJECT })).not.toBe(
            null
          )
          expect((await objectOf(production, Customer.id, "c2"))?.properties).toMatchObject({
            name: "Grace",
          })
        })
      },
      timeout
    )
  })
}

/** Starts a run of the sync its id names, such as `tickets-1`. */
function startSync(storage: Storage, id: string, account?: string) {
  const [syncId] = id.split("-") as [string]
  return startTestSyncRun(storage, {
    projectId: PROJECT,
    id,
    syncId,
    datasetId: `branch.${syncId}`,
    mode: "append",
    ...(account === undefined ? {} : { connectionId: account }),
  })
}

async function endSync(
  storage: Storage,
  id: string,
  end: {
    readonly status: "succeeded" | "failed"
    readonly cursor?: string
    readonly account?: string
  }
): Promise<void> {
  await startSync(storage, id, end.account)

  await storage.syncRuns!.finish(
    end.status === "failed"
      ? {
          projectId: PROJECT,
          id,
          status: "failed",
          error: captureSixbFailure(new Error("The till is closed."), {
            allowedCodes: SYNC_RUN_FAILURE_CODES,
            defaultCode: "sync.execution_failed",
          }),
        }
      : {
          projectId: PROJECT,
          id,
          status: "succeeded",
          rowsRead: 1,
          output: { datasetId: `branch.${id.split("-")[0]}`, versionId: id },
          checkpoint: { cursor: end.cursor! },
        }
  )
}

const meterOntology = new OntologyRegistry({ sources: [Customer, Invoice, Meter] })
const meterProjections = new ProjectionRegistry({
  projections: [readingsProjection],
  ontology: meterOntology,
  datasetsById: new Map([[readings.id, readings]]),
})

function readingsVersion(versionId: string) {
  return {
    datasetId: readings.id,
    versionId,
    createdAt: `2026-12-01T10:0${versionId.at(-1)}:00.000Z`,
  }
}

/** Takes a run of the readings' projection on a version of its dataset. */
function startReadings(storage: Storage, versionId: string): Promise<ProjectionRunClaim> {
  const resolved = meterProjections.resolveTelemetry(readingsProjection.id)
  return startTestProjectionRun(storage, {
    projectId: PROJECT,
    id: `readings-${versionId}`,
    identity: {
      projectionId: readingsProjection.id,
      projectionKind: "telemetry",
      protocol: "telemetry",
      datasetVersion: readingsVersion(versionId),
      ontologyRevision: resolved.ontologyRevision,
      projectionRevision: resolved.projectionRevision,
      ownershipHash: resolved.ownershipHash,
    },
    target: { objectTypeId: Meter.id },
    fixedBatchSize: 1,
  })
}

/** Commits a batch of the run, one reading of `m1`. */
async function appendReading(
  storage: Storage,
  claim: ProjectionRunClaim,
  batch: { readonly batchOrdinal: number; readonly last: boolean }
) {
  const { run } = claim
  const execution = await storage.executions.getById({ projectId: PROJECT, id: run.executionId })
  const materializer = createOntologyMaterializer({
    projectId: PROJECT,
    ontology: meterOntology,
    projections: meterProjections,
    storage,
  }).withScope(
    restoreTrustedPrimitiveExecutionScope({
      execution: execution!,
      primitive: { kind: "projection", id: readingsProjection.id, runId: run.id },
    })
  )

  return materializer.telemetry.append({
    source: {
      kind: "projection",
      projection: { projectionId: readingsProjection.id },
      datasetVersion: run.identity.datasetVersion,
      execution: claim.execution,
      batchOrdinal: batch.batchOrdinal,
      sourceRowCount: 1,
      sourceRowsSkipped: 0,
      inputExhausted: batch.last,
    },
    points: [
      {
        series: { object: { objectTypeId: Meter.id, primaryId: "m1" }, propertyId: "temperature" },
        value: 20 + batch.batchOrdinal,
        at: run.identity.datasetVersion.createdAt,
      },
    ],
  })
}

async function endReadings(storage: Storage, claim: ProjectionRunClaim): Promise<void> {
  await storage.projectionRuns?.finish({
    projectId: PROJECT,
    id: claim.run.id,
    identity: claim.run.identity,
    executionToken: claim.execution.executionToken,
    protocol: "telemetry",
    status: "succeeded",
    inputExhausted: true,
  })
}

function readingsRun(storage: Storage, versionId: string) {
  return storage.projectionRuns!.getById({ projectId: PROJECT, id: `readings-${versionId}` })
}

/** Two customers, an invoice linked to one, a member, and what a branch leaves behind. */
async function seed(
  storage: Storage
): Promise<{ readonly commitId: string; readonly executionId: string }> {
  await migrateStorage(storage, {
    projectId: PROJECT,
    ontology: new OntologyRegistry({ sources: [Customer, Invoice] }),
  })
  const sixb = createTestSixb(host(storage))

  for (const [id, name] of [
    ["c1", "Ada"],
    ["c2", "Grace"],
  ] as const) {
    await sixb
      .objects(Customer)
      .upsert({ properties: { id, name, email: `${name.toLowerCase()}@example.com` } })
  }
  await sixb.objects(Invoice).upsert({ properties: { id: "i1", amount: 10 } })
  await sixb
    .objects(Invoice)
    .byId("i1")
    .link(Invoice.l.customer, { objectTypeId: Customer.id, primaryId: "c1" })

  await storage.auth?.users.create({
    projectId: PROJECT,
    id: "usr_alice",
    email: "alice@example.com",
  })
  await storage.auth?.groupMemberships.upsert({
    projectId: PROJECT,
    userId: "usr_alice",
    groupId: "owners",
    source: "manual",
  })
  await storage.auth?.sessions.create({
    id: "ses_1",
    projectId: PROJECT,
    userId: "usr_alice",
    strategyId: "magic-link",
    tokenHash: "session-hash",
    createdAt: AT,
    expiresAt: LATER,
  })
  await storage.auth?.serviceAccounts.create({
    id: "svc_ingest",
    projectId: PROJECT,
    name: "Ingest",
    createdByPrincipal: { type: "user", id: "usr_alice" },
    createdBySessionId: "ses_1",
    createdAt: AT,
  })
  await storage.auth?.accessTokens.create({
    id: "tok_1",
    projectId: PROJECT,
    name: "CLI",
    kind: "personal",
    subject: { type: "user", id: "usr_alice" },
    tokenHash: "token-hash",
    groupIds: [],
    createdAt: AT,
    expiresAt: LATER,
  })
  await storage.connectorConnections?.createConnectionRun({
    id: "run-a",
    projectId: PROJECT,
    connectorId: "crm",
    kind: "connect",
    owner: { type: "project" },
    slot: "default",
    initiatedByExecutionId: "execution-a",
    ttlMs: 60_000,
  })
  await storage.agents?.threads.create({
    id: "thr_1",
    projectId: PROJECT,
    ownerPrincipal: { type: "user", id: "usr_alice" },
    createdAt: AT,
  })

  // An artifact the invoice holds, written by a turn in thr_1, which Alice read and commented on.
  await storage.artifacts?.create({
    projectId: PROJECT,
    id: BRIEF,
    kind: "document",
    owner: ALICE,
    version: briefVersion("Brief"),
    turnRunId: "run_1",
  })
  await storage.artifacts?.setState({
    projectId: PROJECT,
    artifactId: BRIEF,
    principal: ALICE,
    key: "zoom",
    value: "2",
    updatedAt: AT,
  })
  await storage.artifacts?.createComment({
    projectId: PROJECT,
    artifactId: BRIEF,
    id: "cmt_1",
    anchor: { revision: 1 },
    body: "Shorter, please",
    author: ALICE,
    createdAt: AT,
  })
  await sixb
    .objects(Invoice)
    .upsert({ properties: { id: "i1", amount: 10, brief: artifactRef(BRIEF) } })

  const { commits } = await storage.ontology.commits.list({ projectId: PROJECT, limit: 1 })
  const commit = commits[0]
  if (!commit) throw new Error("[Sixb] The seed made no commit.")
  return { commitId: commit.id, executionId: commit.executionId }
}

function briefVersion(title: string) {
  const digest = "b".repeat(64)
  return {
    title,
    entry: "brief.md",
    files: [
      {
        path: "brief.md",
        file: {
          blobId: `blob_${digest}`,
          digest: `sha256:${digest}`,
          sizeBytes: 42,
          fileName: "brief.md",
          mediaType: "text/markdown",
        },
      },
    ],
    outline: { kind: "document", headings: [] },
    references: [],
    author: ALICE,
    origin: { threadId: "thr_1", runId: "run_1" },
    updatedAt: AT,
  } as const
}

function host(
  storage: Storage,
  ontology: readonly ObjectTypeWithPropertyTokens[] = [Customer, Invoice]
): SixbHost {
  return new SixbHost({
    id: PROJECT,
    ontology,
    blobStorage: new InMemoryBlobStorage(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    storage,
  })
}

async function objectOf(storage: Storage, objectTypeId: string, primaryId: string) {
  return storage.objects.getByPrimaryId({ projectId: PROJECT, objectTypeId, primaryId })
}

async function linkTargets(
  storage: Storage,
  objectTypeId: string,
  objectId: string
): Promise<readonly string[]> {
  const links = await storage.objects.listLinks({ projectId: PROJECT, objectTypeId, objectId })
  return links.map((row) => row.targetId).sort()
}

/** Checks and records the code's shapes, and runs its migrations, as `sixb db migrate` does. */
async function deploy(
  storage: Storage,
  sources: readonly ObjectTypeWithPropertyTokens[],
  migrations: readonly MigrationDefinition[] = []
): Promise<void> {
  await migrateStorage(storage, {
    projectId: PROJECT,
    ontology: new OntologyRegistry({ sources }),
    migrations,
    ontologyShapes: "deploy",
  })
}

/** The properties of the customer shape the storage recorded. */
async function customerShape(storage: Storage): Promise<readonly string[]> {
  const shapes = await storage.ontology.typeShapes.list({ projectId: PROJECT })
  const customer = shapes.find((row) => row.objectTypeId === Customer.id)
  return Object.keys(customer?.shape.properties ?? {}).sort()
}

async function settled(storage: Storage): Promise<readonly string[]> {
  const rows = (await storage.ontology.migrations?.listSettled({ projectId: PROJECT })) ?? []
  return rows.map((row) => row.migrationId)
}

/** The storage, as a process that dies once a migration run is past its point of no return. */
function killedBeforeAnyBatch<TStorage extends Storage>(storage: TStorage): TStorage {
  const migrations = storage.ontology.migrations
  if (!migrations) throw new Error("[Sixb] This storage applies no ontology migration.")

  const killed: OntologyMigrationStorage = {
    parallelism: migrations.parallelism,
    getOpenRun: (input) => migrations.getOpenRun(input),
    listSettled: (input) => migrations.listSettled(input),
    settle: (input) => migrations.settle(input),
    values: migrations.values,
    startRun: (input) => migrations.startRun(input),
    finishRun: (input) => migrations.finishRun(input),
    applyBatch: async () => {
      throw new Error("the process was killed")
    },
  }

  const ontology = new Proxy(storage.ontology, {
    get: (target, key) => (key === "migrations" ? killed : Reflect.get(target, key)),
  })
  return new Proxy(storage, {
    get(target, key) {
      if (key === "ontology") return ontology
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
