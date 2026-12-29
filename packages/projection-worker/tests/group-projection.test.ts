import { describe, expect, test } from "bun:test"
import {
  can,
  col,
  currentGroups,
  type DatasetRow,
  defineAction,
  defineDataset,
  defineGroup,
  defineObjectType,
  defineProjection,
  defineRole,
  type GroupDefinition,
  groupRef,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import {
  createProjectionRunId,
  getProjectionRegistry,
  shareProjectionRegistry,
} from "@sixb/core/internal/projections"
import { registerOntologyMutationRuntime } from "@sixb/core/internal/runtime"
import { shareDatasetVersionMarkings } from "@sixb/core/internal/security"
import { createTestSixb, queueTestProjectionRun, takeTestProjectionRun } from "@sixb/core/testing"
import { runProjectionJob } from "../src/run-projection-job"
import type { ProjectionWorkerContext } from "../src/types"

const PROJECT_ID = "group-projection"

const filterable = { query: { searchable: true, filterable: true } } as const

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("title", "string"),
    prop("team", ref.group(), { nullable: true, ...filterable }),
    prop("sharedWith", { type: "array", items: ref.group() }, filterable),
  ],
})

const tickets = defineDataset("tickets", {
  schema: [
    col("id", "string"),
    col("team_id", "string", { nullable: true }),
    col("team_ids", "json", { nullable: true }),
  ],
})

const ticketsProjection = defineProjection("tickets", Ticket)
  .fromDataset(tickets)
  .properties({
    id: "id",
    team: groupRef.fromId("team_id"),
    sharedWith: groupRef.fromId("team_ids"),
  })

const support = defineGroup("support")
const field = defineGroup("field")

const deskRole = defineRole("desk", {
  grantedTo: [support, field],
  grants: [
    can
      .view(Ticket)
      .where((ticket) =>
        ticket.or(ticket.p.team.in(currentGroups()), ticket.p.sharedWith.contains(currentGroups()))
      ),
  ],
})

const takeOver = defineAction("take-over")
  .on(Ticket)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Ticket)
      .byId(subject.primaryId)
      .update({ team: groupRef(support) })
  })

const followSource = defineAction("follow-source")
  .on(Ticket)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Ticket).byId(subject.primaryId).reset("team")
  })

function fixture() {
  const lake = new InMemoryLakeStorage()
  const storage = new InMemoryStorage()
  const broker = new InMemoryBroker()

  const deploy = (groups: readonly GroupDefinition[] = [support, field]) =>
    new SixbHost({
      id: PROJECT_ID,
      ontology: [Ticket],
      actions: [takeOver, followSource],
      datasets: [tickets],
      projections: [ticketsProjection],
      groups,
      roles: [deskRole],
      broker,
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: lake,
      storage,
    })
  const host = deploy()

  const project = async (rows: readonly DatasetRow[]) => {
    await lake.createDataset(tickets)
    const writer = await lake.beginWrite({
      dataset: tickets,
      mode: "snapshot",
      producer: { kind: "sync", id: "desk", runId: "sync-1" },
    })
    await writer.writeRows(rows)
    const version = await writer.commit({ commitMessage: "tickets" })

    const { datasetId, ...dispatch } = getProjectionRegistry(host).resolveDispatch("tickets")
    const identity = {
      ...dispatch,
      datasetVersion: {
        datasetId,
        versionId: version.versionId,
        createdAt: version.createdAt.toISOString(),
      },
    }
    if (identity.projectionKind !== "object") throw new Error("Expected an object projection")

    const id = createProjectionRunId(host.id, identity)
    await queueTestProjectionRun(storage, {
      projectId: host.id,
      id,
      identity,
      target: { objectTypeId: Ticket.id },
    })
    const run = await storage.projectionRuns.getById({ projectId: host.id, id })
    const execution = await storage.executions.getById({ projectId: host.id, id: run!.executionId })
    const bound = bindDurablePrimitiveExecution(host, {
      execution: execution!,
      primitive: { kind: "projection", id: "tickets", runId: id },
    })
    const runtime: ProjectionWorkerContext = {
      projectId: host.id,
      ontology: host.definitions.ontology,
      lakeStorage: lake,
      projectionRunsStorage: storage.projectionRuns,
      datasets: host.definitions.datasets,
      projections: host.definitions.projections,
    }
    shareProjectionRegistry(host, runtime)
    shareDatasetVersionMarkings(host, runtime)
    registerOntologyMutationRuntime(runtime, bound.ontologyMutations)

    const claim = await takeTestProjectionRun(storage.projectionRuns, { projectId: host.id, id })
    return runProjectionJob({ runtime, claim })
  }

  const ticket = async (id: string) =>
    (await createTestSixb(host).objects(Ticket).get(id))?.properties

  /** The tickets a member of `groupId` sees, in the project as `reading` defines it. */
  const seenBy = async (groupId: string, reading = host) => {
    const sixb = createTestSixb(reading, {
      authorization: resolveAuthorizationContext({
        principal: { type: "user", id: "usr_reader" },
        groupIds: ["support", groupId],
        roles: reading.definitions.security.listResolvedRoles(),
      }),
    })
    const { objects } = await sixb.objects(Ticket).list()
    return objects.map((object) => object.primaryId).sort()
  }

  return { host, deploy, project, ticket, seenBy }
}

describe("groupRef.fromId", () => {
  // Red proof: skip the `propertyPlan.groups` branch in `collectProperties`; the run fails on the
  // bare ids, which a groupRef schema cannot hold.
  test("stores the groups each row's ids name, and none for blank ones", async () => {
    const f = fixture()

    const result = await f.project([
      { id: "t1", team_id: "support", team_ids: ["field", "support", "field"] },
      { id: "t2", team_id: " ", team_ids: [null, ""] },
      { id: "t3", team_id: null, team_ids: null },
    ])

    expect(result.run.status).toBe("succeeded")
    expect(await f.ticket("t1")).toMatchObject({
      team: groupRef(support),
      sharedWith: [groupRef(field), groupRef(support)],
    })
    expect(await f.ticket("t2")).toEqual({ id: "t2", sharedWith: [] })
    expect(await f.ticket("t3")).toEqual({ id: "t3" })
  })

  // Red proof: drop unknown ids in `projectGroupIds`; the group's members see nothing once defined.
  test("keeps an id the project does not define, which shows to its members once it does", async () => {
    const f = fixture()
    await f.project([
      { id: "t1", team_id: "support", team_ids: null },
      { id: "t2", team_id: "billing", team_ids: null },
      { id: "t3", team_id: null, team_ids: ["billing"] },
    ])

    expect(await f.ticket("t2")).toMatchObject({ team: groupRef("billing") })
    expect(await f.seenBy("billing")).toEqual(["t1"])

    const later = f.deploy([support, field, defineGroup("billing")])
    expect(await f.seenBy("billing", later)).toEqual(["t1", "t2", "t3"])
  })

  // Red proof: pass only the effective object to `assertIntroducedGroupsDefined`; the reset is
  // refused, and the ticket can never follow its source again.
  test("an edit can be reset to a source that names an undefined group", async () => {
    const f = fixture()
    await f.project([{ id: "t1", team_id: "billing", team_ids: null }])
    const sixb = createTestSixb(f.host)

    await sixb.objects(Ticket).requestAction({ id: "t1", action: takeOver, params: {} })
    expect(await f.ticket("t1")).toMatchObject({ team: groupRef(support) })

    await sixb.objects(Ticket).requestAction({ id: "t1", action: followSource, params: {} })
    expect(await f.ticket("t1")).toMatchObject({ team: groupRef("billing") })
  })

  test("fails the run on a list that does not hold ids", async () => {
    const problem = async (team_ids: DatasetRow[string]) => {
      const error = await fixture()
        .project([{ id: "t1", team_id: null, team_ids }])
        .catch((caught) => caught)
      return String(error)
    }

    expect(await problem("support")).toContain(
      "Projection 'tickets' property 'sharedWith' from dataset column 'team_ids' (json) must hold an array of group ids."
    )
    expect(await problem([{ id: "support" }])).toContain(
      "must hold an array of group ids, each a string."
    )
  })
})
