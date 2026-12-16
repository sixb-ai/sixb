import type { DomainEvent } from "@sixb/core"
import { reportOrchestratorEventsMissed } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import type { StoredDomainEvent } from "@sixb/core/internal/events"
import { evaluateEventSchedule } from "@sixb/core/internal/schedules"
import { backoffDelay, Worker, waitUnlessAborted } from "@sixb/core/internal/workers"
import { type DispatchJob, JobDispatch } from "./job-dispatch"
import { RETRY_BACKOFF } from "./retry-backoff"
import { routeKeysForEvent } from "./route-key"
import type {
  OrchestratorDispatch,
  OrchestratorDispatchers,
  OrchestratorEventScheduleBinding,
  OrchestratorEventScheduleTarget,
  OrchestratorRoutes,
  OrchestratorRuntimeOptions,
} from "./types"

export class OrchestratorWorker extends Worker {
  private readonly options: OrchestratorRuntimeOptions

  constructor(options: OrchestratorRuntimeOptions) {
    if (!options.projectId) {
      throw createSixbError("internal.unexpected", "[SixbOrchestrator] projectId is required.")
    }
    super()
    this.options = options
    for (const key of ["syncs", "pipelines", "projections", "workflows"] as const) {
      if (hasDispatcherRoutes(options.routes, key)) requireDispatcher(options, key)
    }
  }

  /** One subscription per event type, so a job that keeps failing holds its own type at most. */
  protected async run(signal: AbortSignal): Promise<void> {
    const { directEventTypes, eventScheduleTypes } = deriveSubscribedTypes(this.options.routes)
    const consumers: Promise<void>[] = []

    for (const eventType of directEventTypes) {
      consumers.push(consumeLiveJobs(this.options, eventType, signal))
    }
    for (const eventType of eventScheduleTypes) {
      consumers.push(consumeRetainedEventSchedules(this.options, eventType, signal))
    }

    await Promise.all(consumers)
  }
}

function deriveSubscribedTypes(routes: OrchestratorRoutes): {
  readonly directEventTypes: readonly DomainEvent["type"][]
  readonly eventScheduleTypes: readonly DomainEvent["type"][]
} {
  const directEventTypes = new Set<DomainEvent["type"]>()
  const eventScheduleTypes = new Set<DomainEvent["type"]>()

  for (const route of routes.values()) {
    if (route.dispatches.length > 0) directEventTypes.add(route.eventType)
    if ((route.eventSchedules?.length ?? 0) > 0) eventScheduleTypes.add(route.eventType)
  }

  return {
    directEventTypes: [...directEventTypes],
    eventScheduleTypes: [...eventScheduleTypes],
  }
}

async function consumeLiveJobs(
  options: OrchestratorRuntimeOptions,
  eventType: DomainEvent["type"],
  signal: AbortSignal
): Promise<void> {
  await consumeBatches(
    options,
    { types: [eventType] },
    (events) => directJobs(options, events),
    signal
  )
}

async function consumeRetainedEventSchedules(
  options: OrchestratorRuntimeOptions,
  eventType: DomainEvent["type"],
  signal: AbortSignal
): Promise<void> {
  await consumeBatches(
    options,
    { types: [eventType], from: "earliest" },
    (events) => eventScheduleJobs(options, events),
    signal
  )
}

/**
 * Keep only the current batch in flight. The provider owns the unread backlog. A batch ends once
 * each of its jobs was dispatched or left to retry on its own. Events the log discarded before this
 * subscription read them are reported: what they would have started never starts.
 *
 * A subscription that stays behind retention is told again before each batch it reads. That is
 * one gap, reported once: the next is reported after a batch arrives with nothing missed before it.
 */
async function consumeBatches(
  options: OrchestratorRuntimeOptions,
  subscribed: Parameters<OrchestratorRuntimeOptions["events"]["subscribe"]>[0],
  jobsOf: (events: readonly StoredDomainEvent[]) => readonly DispatchJob[],
  signal: AbortSignal
): Promise<void> {
  let inGap = false
  let trimmedBeforeBatch = false
  const input = {
    ...subscribed,
    onTrimmed: ({ lastTrimmedCursor }: { readonly lastTrimmedCursor: string }) => {
      trimmedBeforeBatch = true
      if (inGap) return

      inGap = true
      for (const eventType of subscribed.types ?? []) {
        reportOrchestratorEventsMissed(options.reporter, {
          projectId: options.projectId,
          eventType,
          lastTrimmedCursor,
        })
      }
    },
  }
  const dispatch = new JobDispatch({
    projectId: options.projectId,
    reporter: options.reporter,
    signal,
  })

  let attempt = 0
  while (!signal.aborted) {
    let pending: Promise<void> = Promise.resolve()
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = await options.events.subscribe(input, (events) => {
        if (!trimmedBeforeBatch) inGap = false
        trimmedBeforeBatch = false
        pending = dispatch.all(jobsOf(events))
        return pending
      })
    } catch (error) {
      if (signal.aborted) return
      console.error("[SixbOrchestrator] Subscription failed; retrying:", error)
      await waitUnlessAborted(backoffDelay(attempt++, RETRY_BACKOFF), signal)
      continue
    }
    await waitForAbort(signal)
    unsubscribe()
    await pending
    await dispatch.drain()
    return
  }
}

function directJobs(
  options: OrchestratorRuntimeOptions,
  events: readonly StoredDomainEvent[]
): readonly DispatchJob[] {
  return events.flatMap((event) =>
    routeKeysForEvent(event).flatMap((key) =>
      (options.routes.get(key)?.dispatches ?? []).map((item) => ({
        event,
        target: directTarget(item),
        dispatch: () => dispatchDirect(options, event, item),
      }))
    )
  )
}

function eventScheduleJobs(
  options: OrchestratorRuntimeOptions,
  events: readonly StoredDomainEvent[]
): readonly DispatchJob[] {
  return events.flatMap((event) =>
    routeKeysForEvent(event).flatMap((key) =>
      (options.routes.get(key)?.eventSchedules ?? []).flatMap((binding) =>
        binding.targets.map((target) => ({
          event,
          target: eventScheduleTarget(target),
          dispatch: () => dispatchEventSchedule(options, event, binding, target),
        }))
      )
    )
  )
}

function directTarget(item: OrchestratorDispatch): string {
  switch (item.dispatcher) {
    case "syncs":
      return `sync:${item.request.payload.syncId}`
    case "pipelines":
      return `pipeline:${item.request.payload.pipelineId}`
    case "projections":
      return `projection:${item.request.payload.projectionId}`
    case "workflows":
      return `workflow:${item.request.payload.workflowId}`
  }
}

function eventScheduleTarget(target: OrchestratorEventScheduleTarget): string {
  switch (target.dispatcher) {
    case "syncs":
      return `sync:${target.syncId}`
    case "pipelines":
      return `pipeline:${target.pipelineId}`
    case "workflows":
      return `workflow:${target.workflowId}`
  }
}

async function dispatchEventSchedule(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  binding: OrchestratorEventScheduleBinding,
  target: OrchestratorEventScheduleTarget
): Promise<void> {
  const scheduleId = binding.schedule.id
  const match = readsEvent(options, sourceEvent, scheduleId, () =>
    evaluateEventSchedule(binding.schedule, sourceEvent)
  )
  if (!match) return

  await dispatchEventScheduleTarget(options, sourceEvent, scheduleId, match.event, target)
}

/**
 * Runs code that does nothing but read the event: a selector, or a project's mapper. Whatever it
 * throws, the same event will throw it again, so it counts as a failure of this event.
 */
function readsEvent<T>(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  scheduleId: string,
  read: () => T
): T {
  try {
    return read()
  } catch (error) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbOrchestrator] Schedule '${scheduleId}' could not read event '${sourceEvent.id}'.`,
      {
        cause: error,
        details: {
          projectId: options.projectId,
          scheduleId,
          sourceEventId: sourceEvent.id,
          sourceEventType: sourceEvent.type,
        },
      }
    )
  }
}

async function dispatchDirect(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  item: OrchestratorDispatch
): Promise<void> {
  switch (item.dispatcher) {
    case "syncs": {
      if (sourceEvent.type !== "schedule.triggered") {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Direct Sync route received unsupported event '${sourceEvent.type}'.`,
          { details: { projectId: options.projectId, sourceEventType: sourceEvent.type } }
        )
      }
      const scheduleId = sourceEvent.payload.scheduleId
      await requireDispatcher(options, "syncs").dispatch({
        syncId: item.request.payload.syncId,
        runId: scheduleConsumerRunId(
          "sync",
          item.request.payload.syncId,
          scheduleId,
          sourceEvent.id
        ),
        source: { type: "schedule", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
      })
      return
    }
    case "pipelines": {
      if (sourceEvent.type !== "schedule.triggered") {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Direct Pipeline route received unsupported event '${sourceEvent.type}'.`,
          { details: { projectId: options.projectId, sourceEventType: sourceEvent.type } }
        )
      }
      const scheduleId = sourceEvent.payload.scheduleId
      await requireDispatcher(options, "pipelines").dispatch({
        pipelineId: item.request.payload.pipelineId,
        runId: scheduleConsumerRunId(
          "pipeline",
          item.request.payload.pipelineId,
          scheduleId,
          sourceEvent.id
        ),
        source: { type: "schedule", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
      })
      return
    }
    case "projections": {
      if (sourceEvent.type !== "dataset.version.committed") {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Projections can only be dispatched from dataset.version.committed events, got '${sourceEvent.type}'.`,
          {
            details: {
              projectId: options.projectId,
              projectionId: item.request.payload.projectionId,
              sourceEventId: sourceEvent.id,
              sourceEventType: sourceEvent.type,
            },
          }
        )
      }
      if (item.request.payload.datasetId !== sourceEvent.payload.datasetId) {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Projection route for dataset '${item.request.payload.datasetId}' received dataset '${sourceEvent.payload.datasetId}'.`,
          {
            details: {
              projectId: options.projectId,
              projectionId: item.request.payload.projectionId,
              sourceEventId: sourceEvent.id,
              sourceEventType: sourceEvent.type,
              expectedDatasetId: item.request.payload.datasetId,
              actualDatasetId: sourceEvent.payload.datasetId,
            },
          }
        )
      }
      await requireDispatcher(options, "projections").dispatch({
        projectionId: item.request.payload.projectionId,
        datasetVersion: {
          datasetId: sourceEvent.payload.datasetId,
          versionId: sourceEvent.payload.versionId,
          createdAt: sourceEvent.payload.createdAt,
        },
      })
      return
    }
    case "workflows": {
      if (sourceEvent.type !== "schedule.triggered") {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Direct workflow route received unsupported event '${sourceEvent.type}'.`,
          {
            details: {
              projectId: options.projectId,
              workflowId: item.request.payload.workflowId,
              sourceEventId: sourceEvent.id,
              sourceEventType: sourceEvent.type,
            },
          }
        )
      }
      const scheduleId = sourceEvent.payload.scheduleId
      await requireDispatcher(options, "workflows").dispatch({
        workflowId: item.request.payload.workflowId,
        runId: scheduleConsumerRunId(
          "workflow",
          item.request.payload.workflowId,
          scheduleId,
          sourceEvent.id
        ),
        input: item.request.payload.input,
        scheduleId,
        source: { type: "schedule", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
      })
      return
    }
  }
}

async function dispatchEventScheduleTarget(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  scheduleId: string,
  event: unknown,
  target: OrchestratorEventScheduleTarget
): Promise<void> {
  switch (target.dispatcher) {
    case "syncs":
      await requireDispatcher(options, "syncs").dispatch({
        syncId: target.syncId,
        runId: scheduleConsumerRunId("sync", target.syncId, scheduleId, sourceEvent.id),
        source: { type: "event", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
        // A connection that just became usable runs alone, so its backfill waits on no one.
        ...(sourceEvent.type === "connector.connection.connected"
          ? {
              connection: {
                id: sourceEvent.payload.connection.id,
                connectorId: sourceEvent.payload.connectorId,
              },
            }
          : {}),
      })
      return
    case "pipelines":
      await requireDispatcher(options, "pipelines").dispatch({
        pipelineId: target.pipelineId,
        runId: scheduleConsumerRunId("pipeline", target.pipelineId, scheduleId, sourceEvent.id),
        source: { type: "event", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
      })
      return
    case "workflows": {
      const input = readsEvent(options, sourceEvent, scheduleId, () =>
        target.mapper ? target.mapper({ event } as never) : {}
      )
      if (!isRecord(input)) {
        throw createSixbError(
          "internal.unexpected",
          `[SixbOrchestrator] Workflow '${target.workflowId}' schedule mapper must return an input object.`,
          {
            details: {
              projectId: options.projectId,
              workflowId: target.workflowId,
              scheduleId,
              sourceEventId: sourceEvent.id,
              sourceEventType: sourceEvent.type,
            },
          }
        )
      }
      await requireDispatcher(options, "workflows").dispatch({
        workflowId: target.workflowId,
        runId: scheduleConsumerRunId("workflow", target.workflowId, scheduleId, sourceEvent.id),
        input,
        scheduleId,
        source: { type: "event", eventId: sourceEvent.id },
        correlationId: correlationIdForEvent(sourceEvent),
      })
      return
    }
  }
}

function scheduleConsumerRunId(
  kind: "sync" | "pipeline" | "workflow",
  consumerId: string,
  scheduleId: string,
  eventId: string
): string {
  return `${kind}:${consumerId}:schedule:${scheduleId}:event:${eventId}`
}

function correlationIdForEvent(event: StoredDomainEvent): string {
  if (
    "correlationId" in event &&
    typeof event.correlationId === "string" &&
    event.correlationId.trim()
  ) {
    return event.correlationId
  }
  return event.id
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasDispatcherRoutes(
  routes: OrchestratorRoutes,
  key: keyof OrchestratorDispatchers
): boolean {
  for (const route of routes.values()) {
    if (route.dispatches.some((item) => item.dispatcher === key)) return true
    if (
      route.eventSchedules?.some((binding) =>
        binding.targets.some((target) => target.dispatcher === key)
      )
    ) {
      return true
    }
  }
  return false
}

export function requireDispatcher<TKey extends keyof OrchestratorDispatchers>(
  options: Pick<OrchestratorRuntimeOptions, "projectId" | "dispatchers">,
  key: TKey
): NonNullable<OrchestratorDispatchers[TKey]> {
  const dispatcher = options.dispatchers[key]
  if (!dispatcher) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbOrchestrator] Routes require the '${key}' dispatcher.`,
      { details: { projectId: options.projectId, dispatcher: key } }
    )
  }
  return dispatcher
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}
