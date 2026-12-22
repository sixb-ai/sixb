import { describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineSchedule,
  defineSync,
  defineWorkflow,
  defineWorkflowStep,
  events,
  prop,
  type ScheduleDefinition,
  type WorkflowDefinition,
} from "@sixb/core"
import type { ProjectionDispatchDescriptor } from "@sixb/core/internal/projections"
import { compileRoutes, compileRoutesWithDiagnostics, lanesOf } from "../src/compile-routes"
import type { CompileRoutesParams, OrchestratorRouteKey } from "../src/types"

const erpDb = defineConnector("erpDb", {
  type: "sql",
  connect() {
    return {}
  },
})

const Room = defineObjectType({
  id: "room",
  name: "Room",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
})

const daily = defineSchedule("daily").cron("0 2 * * *")
const highTemperature = defineSchedule("room.high-temperature")
  .on(events.object(Room).updated())
  .where((event) => event.object.p.temperature.gt(30))

function makeDataset(id: string) {
  return defineDataset(id, { schema: [col("id", "string", { nullable: true })] })
}

const rawRooms = makeDataset("raw.rooms")
const cleanRooms = makeDataset("clean.rooms")
const rawRoomsUpdated = defineSchedule("raw-rooms-updated").on(events.dataset(rawRooms).updated())

function makeSync(id: string, schedule?: ScheduleDefinition) {
  const builder = defineSync(id)
  const scheduled = schedule ? builder.when(schedule) : builder
  return scheduled
    .from(erpDb)
    .read(() => [])
    .intoDataset(rawRooms)
}

function makeStep(id: string) {
  return definePipelineStep(`${id}-step`)
    .inputs({ source: rawRooms })
    .output(cleanRooms)
    .run(() => {})
}

function makePipeline(id: string, schedule?: ScheduleDefinition) {
  const pipeline = definePipeline(id)
  return (schedule ? pipeline.when(schedule) : pipeline).then(makeStep(id))
}

const workflowStep = defineWorkflowStep("route-step")
  .input({})
  .output({})
  .run(() => ({}))

function makeWorkflow(id: string, schedule?: ScheduleDefinition) {
  const workflow = defineWorkflow(id).input({})
  return (schedule ? workflow.when(schedule) : workflow).then(workflowStep)
}

function compile(overrides: Partial<CompileRoutesParams> = {}) {
  return compileRoutes({
    schedules: [],
    syncs: [],
    pipelines: [],
    ...overrides,
  })
}

function dispatchesFor(overrides: Partial<CompileRoutesParams>, key: OrchestratorRouteKey) {
  return compile(overrides).get(key)?.dispatches ?? []
}

describe("compileRoutes", () => {
  test("definitions without schedules produce no routes", () => {
    expect(
      compile({
        syncs: [makeSync("sync-rooms")],
        pipelines: [makePipeline("clean-rooms")],
        workflows: [makeWorkflow("inspect-rooms")],
      }).size
    ).toBe(0)
  })

  test("one cron schedule fans out to sync, pipeline, and workflow queues", () => {
    const routes = compile({
      schedules: [daily],
      syncs: [makeSync("sync-rooms", daily)],
      pipelines: [makePipeline("clean-rooms", daily)],
      workflows: [makeWorkflow("inspect-rooms", daily)],
    })

    expect(routes.get("schedule.triggered:daily")?.dispatches).toEqual([
      {
        dispatcher: "syncs",
        request: { type: "sync.run.requested", payload: { syncId: "sync-rooms" } },
      },
      {
        dispatcher: "pipelines",
        request: { type: "pipeline.run.requested", payload: { pipelineId: "clean-rooms" } },
      },
      {
        dispatcher: "workflows",
        request: {
          type: "workflow.run.requested",
          payload: { workflowId: "inspect-rooms", input: {} },
        },
      },
    ])
  })

  test("an event schedule is compiled once with all workflow consumers", () => {
    const first: WorkflowDefinition = defineWorkflow("first-alert")
      .input({ roomId: "string" })
      .when(highTemperature, ({ event }) => ({ roomId: event.object.primaryId }))
      .then(workflowStep)
    const second: WorkflowDefinition = defineWorkflow("second-alert")
      .input({ roomId: "string" })
      .when(highTemperature, ({ event }) => ({ roomId: event.object.primaryId }))
      .then(workflowStep)

    const route = compile({
      schedules: [highTemperature],
      workflows: [first, second],
    }).get("event-schedule:object.updated:room")

    expect(route?.eventType).toBe("object.updated")
    expect(route?.eventSchedules).toHaveLength(1)
    expect(route?.eventSchedules?.[0]?.schedule.id).toBe(highTemperature.id)
    expect(route?.eventSchedules?.[0]?.targets.map((target) => target.dispatcher)).toEqual([
      "workflows",
      "workflows",
    ])
  })

  test("dataset, sync, and pipeline event schedules use source-scoped routes", () => {
    const upstreamSync = makeSync("upstream-sync")
    const upstreamPipeline = makePipeline("upstream-pipeline")
    const syncSucceeded = defineSchedule("upstream-sync-succeeded").on(
      events.sync(upstreamSync).succeeded()
    )
    const pipelineSucceeded = defineSchedule("upstream-pipeline-succeeded").on(
      events.pipeline(upstreamPipeline).succeeded()
    )

    const routes = compile({
      schedules: [rawRoomsUpdated, syncSucceeded, pipelineSucceeded],
      syncs: [makeSync("from-dataset", rawRoomsUpdated)],
      pipelines: [makePipeline("from-sync", syncSucceeded)],
      workflows: [makeWorkflow("from-pipeline", pipelineSucceeded)],
    })

    expect(routes.has("event-schedule:dataset.version.committed:raw.rooms")).toBe(true)
    expect(routes.has("event-schedule:sync.run.finished:upstream-sync")).toBe(true)
    expect(routes.has("event-schedule:pipeline.run.finished:upstream-pipeline")).toBe(true)
  })

  test("member event schedules start workflows", () => {
    const memberJoined = defineSchedule("member-joined").on(events.users().joined())

    const routes = compile({
      schedules: [memberJoined],
      workflows: [makeWorkflow("welcome-member", memberJoined)],
    })

    expect(routes.has("event-schedule:user.joined:users")).toBe(true)
  })

  test("unknown schedule references produce one consumer-aware diagnostic", () => {
    const unknown = defineSchedule("missing").cron("0 * * * *")
    const result = compileRoutesWithDiagnostics({
      schedules: [],
      syncs: [makeSync("sync-rooms", unknown)],
      pipelines: [],
    })

    expect(result.routes.size).toBe(0)
    expect(result.diagnostics).toEqual([
      {
        type: "schedule.reference.unknown",
        scheduleId: "missing",
        consumerKind: "sync",
        consumerId: "sync-rooms",
      },
    ])
  })

  test("required workflow input without an event mapper is diagnosed", () => {
    const workflow = defineWorkflow("invalid-input")
      .input({ roomId: "string" })
      .when(highTemperature as never)
      .then(workflowStep)
    const result = compileRoutesWithDiagnostics({
      schedules: [highTemperature],
      syncs: [],
      pipelines: [],
      workflows: [workflow],
    })

    expect(result.diagnostics).toEqual([
      {
        type: "workflow.schedule.input-required",
        workflowId: "invalid-input",
        scheduleId: "room.high-temperature",
        inputFields: ["roomId"],
      },
    ])
  })

  test("dataset projections keep their direct version-scoped route", () => {
    const descriptor: ProjectionDispatchDescriptor = {
      projectionId: "rooms-projection",
      projectionKind: "object",
      protocol: "replacement",
      datasetId: rawRooms.id,
      ontologyRevision: "ontology-1",
      projectionRevision: "rooms-projection-revision",
      ownershipHash: "rooms-projection-ownership",
    }

    expect(
      dispatchesFor({ projections: [descriptor] }, "dataset.version.committed:raw.rooms")
    ).toEqual([
      {
        dispatcher: "projections",
        request: {
          type: "projection.dispatch",
          payload: descriptor,
        },
      },
    ])
  })
})

describe("lanesOf", () => {
  // Reproduce: name a lane after its schedule, or its event type; what one target is asked for is
  // then read in several lanes, in no order.
  test("gives each target one lane, with every route to it and to nothing else", () => {
    const workflow = defineWorkflow("inspect-rooms")
      .input({})
      .when(daily)
      .when(highTemperature)
      .then(workflowStep)
    const routes = compile({
      schedules: [daily, highTemperature],
      syncs: [makeSync("sync-rooms", daily)],
      pipelines: [makePipeline("clean-rooms", highTemperature)],
      workflows: [workflow],
    })

    const lanes = lanesOf(routes)

    expect(
      lanes.map(({ target, dispatcher, routes }) => ({
        target,
        dispatcher,
        keys: [...routes.keys()],
      }))
    ).toEqual([
      { target: "sync:sync-rooms", dispatcher: "syncs", keys: ["schedule.triggered:daily"] },
      {
        target: "workflow:inspect-rooms",
        dispatcher: "workflows",
        keys: ["schedule.triggered:daily", "event-schedule:object.updated:room"],
      },
      {
        target: "pipeline:clean-rooms",
        dispatcher: "pipelines",
        keys: ["event-schedule:object.updated:room"],
      },
    ])

    const [ofSync, , ofPipeline] = lanes
    expect(ofSync?.routes.get("schedule.triggered:daily")?.dispatches).toHaveLength(1)
    expect(
      ofPipeline?.routes.get("event-schedule:object.updated:room")?.eventSchedules
    ).toMatchObject([{ targets: [{ pipelineId: "clean-rooms" }] }])
  })
})
