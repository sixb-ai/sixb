import type { DomainEvent, ScheduleDefinition, ScheduleReference } from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { eventScheduleSubscribedEventTypes } from "@sixb/core/internal/schedules"
import { eventScheduleRouteKeyForSelector } from "./route-key"
import type {
  CompileRoutesDiagnostic,
  CompileRoutesParams,
  CompileRoutesResult,
  OrchestratorDispatch,
  OrchestratorEventScheduleBinding,
  OrchestratorEventScheduleTarget,
  OrchestratorLane,
  OrchestratorRouteKey,
  OrchestratorRoutes,
  ScheduleConsumerKind,
} from "./types"

type MutableOrchestratorRoute = {
  eventType: DomainEvent["type"]
  dispatches: OrchestratorDispatch[]
  eventSchedules?: Array<{
    schedule: OrchestratorEventScheduleBinding["schedule"]
    targets: OrchestratorEventScheduleTarget[]
  }>
}

type MutableOrchestratorRoutes = Map<OrchestratorRouteKey, MutableOrchestratorRoute>

/** Compiles the declarative schedule graph into event-scoped dispatch routes. */
export function compileRoutes(params: CompileRoutesParams): OrchestratorRoutes {
  return compileRoutesWithDiagnostics(params).routes
}

export function compileRoutesWithDiagnostics(params: CompileRoutesParams): CompileRoutesResult {
  const routes: MutableOrchestratorRoutes = new Map()
  const diagnostics: CompileRoutesDiagnostic[] = []
  const schedulesById = new Map(params.schedules.map((schedule) => [schedule.id, schedule]))

  for (const sync of params.syncs) {
    for (const reference of sync.triggers) {
      addScheduleTarget({
        routes,
        diagnostics,
        schedulesById,
        reference,
        consumerKind: "sync",
        consumerId: sync.id,
        target: { dispatcher: "syncs", syncId: sync.id },
      })
    }
  }

  for (const pipeline of params.pipelines) {
    for (const reference of pipeline.triggers) {
      addScheduleTarget({
        routes,
        diagnostics,
        schedulesById,
        reference,
        consumerKind: "pipeline",
        consumerId: pipeline.id,
        target: { dispatcher: "pipelines", pipelineId: pipeline.id },
      })
    }
  }

  for (const workflow of params.workflows ?? []) {
    for (const reference of workflow.triggers) {
      const inputFields = Object.keys(workflow.input)
      if (reference.mapper === undefined && inputFields.length > 0) {
        diagnostics.push({
          type: "workflow.schedule.input-required",
          workflowId: workflow.id,
          scheduleId: reference.scheduleId,
          inputFields,
        })
        continue
      }

      addScheduleTarget({
        routes,
        diagnostics,
        schedulesById,
        reference,
        consumerKind: "workflow",
        consumerId: workflow.id,
        target: {
          dispatcher: "workflows",
          workflowId: workflow.id,
          ...(reference.mapper !== undefined ? { mapper: reference.mapper } : {}),
        },
      })
    }
  }

  for (const projection of params.projections ?? []) {
    addDatasetVersionCommittedRouteDispatch(routes, projection.datasetId, {
      dispatcher: "projections",
      request: {
        type: "projection.dispatch",
        payload: projection,
      },
    })
  }

  return { routes, diagnostics }
}

/** The routes, split by what they start. */
export function lanesOf(routes: OrchestratorRoutes): readonly OrchestratorLane[] {
  const lanes = new Map<string, OrchestratorLane & { readonly routes: MutableOrchestratorRoutes }>()

  const routesTo = (item: OrchestratorDispatch | OrchestratorEventScheduleTarget) => {
    const target = targetOf(item)
    const lane = lanes.get(target) ?? { target, dispatcher: item.dispatcher, routes: new Map() }
    lanes.set(target, lane)
    return lane.routes
  }

  for (const [key, { eventType, dispatches, eventSchedules = [] }] of routes) {
    for (const dispatch of dispatches) {
      addCompiledRouteDispatch(routesTo(dispatch), { key, eventType }, dispatch)
    }
    for (const { schedule, targets } of eventSchedules) {
      for (const target of targets) {
        addCompiledEventSchedule(routesTo(target), { key, eventType }, schedule, target)
      }
    }
  }

  return [...lanes.values()]
}

/** What a dispatch starts. A cron schedule and an event's share a name when they start one thing. */
function targetOf(item: OrchestratorDispatch | OrchestratorEventScheduleTarget): string {
  const ids = "request" in item ? item.request.payload : item

  if ("syncId" in ids) return `sync:${ids.syncId}`
  if ("pipelineId" in ids) return `pipeline:${ids.pipelineId}`
  if ("workflowId" in ids) return `workflow:${ids.workflowId}`
  return `projection:${ids.projectionId}`
}

function addScheduleTarget(input: {
  routes: MutableOrchestratorRoutes
  diagnostics: CompileRoutesDiagnostic[]
  schedulesById: ReadonlyMap<string, ScheduleDefinition>
  reference: ScheduleReference
  consumerKind: ScheduleConsumerKind
  consumerId: string
  target: OrchestratorEventScheduleTarget
}): void {
  const schedule = input.schedulesById.get(input.reference.scheduleId)
  if (!schedule) {
    input.diagnostics.push({
      type: "schedule.reference.unknown",
      scheduleId: input.reference.scheduleId,
      consumerKind: input.consumerKind,
      consumerId: input.consumerId,
    })
    return
  }

  if (schedule.trigger.type === "cron") {
    addScheduleRouteDispatch(input.routes, schedule.id, eventScheduleTargetToDispatch(input.target))
    return
  }

  const eventSchedule = schedule as OrchestratorEventScheduleBinding["schedule"]

  for (const eventType of eventScheduleSubscribedEventTypes(eventSchedule)) {
    const key = eventScheduleRouteKeyForSelector(eventType, eventSchedule.trigger.source)
    if (!key) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbOrchestrator] Schedule '${schedule.id}' source cannot be compiled into a scoped route.`,
        {
          details: {
            scheduleId: schedule.id,
            consumerKind: input.consumerKind,
            consumerId: input.consumerId,
            eventType,
          },
        }
      )
    }
    addCompiledEventSchedule(input.routes, { key, eventType }, eventSchedule, input.target)
  }
}

function eventScheduleTargetToDispatch(
  target: OrchestratorEventScheduleTarget
): OrchestratorDispatch {
  switch (target.dispatcher) {
    case "syncs":
      return {
        dispatcher: "syncs",
        request: { type: "sync.run.requested", payload: { syncId: target.syncId } },
      }
    case "pipelines":
      return {
        dispatcher: "pipelines",
        request: { type: "pipeline.run.requested", payload: { pipelineId: target.pipelineId } },
      }
    case "workflows":
      return {
        dispatcher: "workflows",
        request: {
          type: "workflow.run.requested",
          payload: { workflowId: target.workflowId, input: {} },
        },
      }
  }
}

function addScheduleRouteDispatch(
  routes: MutableOrchestratorRoutes,
  scheduleId: string,
  dispatch: OrchestratorDispatch
): void {
  addCompiledRouteDispatch(
    routes,
    { key: `schedule.triggered:${scheduleId}`, eventType: "schedule.triggered" },
    dispatch
  )
}

function addCompiledRouteDispatch(
  routes: MutableOrchestratorRoutes,
  route: { key: OrchestratorRouteKey; eventType: DomainEvent["type"] },
  dispatch: OrchestratorDispatch
): void {
  const existing = routes.get(route.key)
  if (existing) {
    existing.dispatches.push(dispatch)
    return
  }
  routes.set(route.key, { eventType: route.eventType, dispatches: [dispatch] })
}

function addCompiledEventSchedule(
  routes: MutableOrchestratorRoutes,
  route: { key: OrchestratorRouteKey; eventType: DomainEvent["type"] },
  schedule: OrchestratorEventScheduleBinding["schedule"],
  target: OrchestratorEventScheduleTarget
): void {
  const existing = routes.get(route.key)
  if (!existing) {
    routes.set(route.key, {
      eventType: route.eventType,
      dispatches: [],
      eventSchedules: [{ schedule, targets: [target] }],
    })
    return
  }

  existing.eventSchedules ??= []
  const binding = existing.eventSchedules.find((candidate) => candidate.schedule.id === schedule.id)
  if (binding) {
    binding.targets.push(target)
    return
  }
  existing.eventSchedules.push({ schedule, targets: [target] })
}

function addDatasetVersionCommittedRouteDispatch(
  routes: MutableOrchestratorRoutes,
  datasetId: string,
  dispatch: OrchestratorDispatch
): void {
  addCompiledRouteDispatch(
    routes,
    {
      key: `dataset.version.committed:${datasetId}`,
      eventType: "dataset.version.committed",
    },
    dispatch
  )
}
