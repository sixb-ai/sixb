import { reportOrchestratorEventsMissed } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import {
  type EventLane,
  ORCHESTRATOR_READER,
  readEventsAs,
  type StoredDomainEvent,
} from "@sixb/core/internal/events"
import { evaluateEventSchedule } from "@sixb/core/internal/schedules"
import { Worker } from "@sixb/core/internal/workers"
import { lanesOf } from "./compile-routes"
import { type DispatchJob, type DispatchOutcome, JobDispatch } from "./job-dispatch"
import { routeKeysForEvent } from "./route-key"
import type {
  OrchestratorDispatch,
  OrchestratorDispatchers,
  OrchestratorEventScheduleBinding,
  OrchestratorEventScheduleTarget,
  OrchestratorLane,
  OrchestratorRoutes,
  OrchestratorRuntimeOptions,
  WorkflowDispatchInput,
} from "./types"

export class OrchestratorWorker extends Worker {
  private readonly options: OrchestratorRuntimeOptions
  private readonly lanes: readonly OrchestratorLane[]
  private placed: () => void = () => {}
  private readonly reading = new Promise<void>((resolve) => {
    this.placed = resolve
  })

  constructor(options: OrchestratorRuntimeOptions) {
    if (!options.projectId) {
      throw createSixbError("internal.unexpected", "[SixbOrchestrator] projectId is required.")
    }
    super()
    this.options = options
    this.lanes = lanesOf(options.routes)
    for (const { dispatcher } of this.lanes) requireDispatcher(options, dispatcher)
  }

  /** Resolves once it has its places in the log: it starts what is logged from then on. */
  async start(): Promise<void> {
    await super.start()
    await Promise.race([this.reading, this.wait()])
  }

  /**
   * One named reader, with a lane for each thing it starts. Storage keeps their places: a restart
   * goes on from there, and reads again what the last run left unfinished.
   */
  protected async run(signal: AbortSignal): Promise<void> {
    const reader = await readEventsAs(this.options.events, {
      reader: ORCHESTRATOR_READER,
      lanes: this.lanes.map((lane) => this.eventLane(lane, signal)),
    })
    this.placed()

    await waitForAbort(signal)
    await reader.stop()
  }

  /** Dispatches what one target's events ask for, in the log's order. */
  private eventLane(lane: OrchestratorLane, signal: AbortSignal): EventLane {
    const { target, dispatcher, routes } = lane
    const { projectId, reporter } = this.options
    const missed = new MissedEvents({ projectId, reporter, target })
    const dispatch = new JobDispatch<RunJob>({
      projectId,
      reporter,
      target,
      signal,
      dispatchMany: dispatcher === "workflows" ? workflowBatches(this.options) : null,
    })

    return {
      name: target,
      types: [...new Set([...routes.values()].map((route) => route.eventType))],
      onTrimmed: ({ lastTrimmedCursor }) => missed.upTo(lastTrimmedCursor),
      handle: (events) => {
        missed.read()
        return dispatch.all(events.flatMap((event) => jobsOf(this.options, routes, event)))
      },
    }
  }
}

/**
 * Reports the events the log discarded before they were read for a target: what they would have
 * started never starts. A lane that stays behind retention is told again before each batch it reads.
 * That is one gap, reported once: the next is reported after a batch arrives with nothing missed
 * before it.
 */
class MissedEvents {
  private inGap = false
  private sinceBatch = false

  constructor(
    private readonly options: Pick<OrchestratorRuntimeOptions, "projectId" | "reporter"> & {
      readonly target: string
    }
  ) {}

  upTo(lastTrimmedCursor: string): void {
    this.sinceBatch = true
    if (this.inGap) return

    this.inGap = true
    const { projectId, reporter, target } = this.options
    reportOrchestratorEventsMissed(reporter, { projectId, target, lastTrimmedCursor })
  }

  /** A batch arrived. */
  read(): void {
    if (!this.sinceBatch) this.inGap = false
    this.sinceBatch = false
  }
}

interface RunJob extends DispatchJob {
  /** The workflow run it asks for, or null when its event matches nothing. */
  readonly workflowRun?: () => WorkflowDispatchInput | null
}

/** What an event asks of the target these routes lead to. */
function jobsOf(
  options: OrchestratorRuntimeOptions,
  routes: OrchestratorRoutes,
  event: StoredDomainEvent
): readonly RunJob[] {
  const matching = routeKeysForEvent(event).flatMap((key) => routes.get(key) ?? [])

  return [
    ...matching.flatMap(({ dispatches }) =>
      dispatches.map((item) => directJob(options, event, item))
    ),
    ...matching.flatMap(({ eventSchedules = [] }) =>
      eventSchedules.flatMap((binding) =>
        binding.targets.map((target) => eventScheduleJob(options, event, binding, target))
      )
    ),
  ]
}

function directJob(
  options: OrchestratorRuntimeOptions,
  event: StoredDomainEvent,
  item: OrchestratorDispatch
): RunJob {
  if (item.dispatcher === "workflows") {
    return workflowJob(options, event, () => cronWorkflowRun(options, event, item))
  }
  return { event, dispatch: () => dispatchDirect(options, event, item) }
}

function eventScheduleJob(
  options: OrchestratorRuntimeOptions,
  event: StoredDomainEvent,
  binding: OrchestratorEventScheduleBinding,
  target: OrchestratorEventScheduleTarget
): RunJob {
  if (target.dispatcher === "workflows") {
    return workflowJob(options, event, () =>
      workflowScheduleRequest(options, event, binding, target)
    )
  }
  return { event, dispatch: () => dispatchEventSchedule(options, event, binding, target) }
}

/** `workflowRun` reads what to ask for from the event, at each attempt. */
function workflowJob(
  options: OrchestratorRuntimeOptions,
  event: StoredDomainEvent,
  workflowRun: () => WorkflowDispatchInput | null
): RunJob {
  return {
    event,
    workflowRun,
    dispatch: async () => {
      const run = workflowRun()
      if (run) await requireDispatcher(options, "workflows").dispatch(run)
    },
  }
}

/** Queues runs of one workflow together, or null when its dispatcher takes one at a time. */
function workflowBatches(
  options: OrchestratorRuntimeOptions
): ((jobs: readonly RunJob[]) => Promise<readonly DispatchOutcome[]>) | null {
  const dispatcher = requireDispatcher(options, "workflows")
  const dispatchMany = dispatcher.dispatchMany?.bind(dispatcher)
  if (!dispatchMany) return null

  return async (jobs) => {
    const outcomes: DispatchOutcome[] = jobs.map(() => null)
    const asked: { readonly index: number; readonly run: WorkflowDispatchInput }[] = []

    for (const [index, job] of jobs.entries()) {
      try {
        const run = job.workflowRun?.()
        if (run) asked.push({ index, run })
      } catch (error) {
        outcomes[index] = { error }
      }
    }
    if (asked.length === 0) return outcomes

    const settled = await dispatchMany(asked.map(({ run }) => run))
    for (const [position, { index }] of asked.entries()) {
      const result = settled[position]
      if (result?.status === "rejected") outcomes[index] = { error: result.reason }
    }
    return outcomes
  }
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
  item: Exclude<OrchestratorDispatch, { readonly dispatcher: "workflows" }>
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
  }
}

/** The run of a workflow a cron occurrence asks for. */
function cronWorkflowRun(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  item: Extract<OrchestratorDispatch, { readonly dispatcher: "workflows" }>
): WorkflowDispatchInput {
  const { workflowId, input } = item.request.payload
  if (sourceEvent.type !== "schedule.triggered") {
    throw createSixbError(
      "internal.unexpected",
      `[SixbOrchestrator] Direct workflow route received unsupported event '${sourceEvent.type}'.`,
      {
        details: {
          projectId: options.projectId,
          workflowId,
          sourceEventId: sourceEvent.id,
          sourceEventType: sourceEvent.type,
        },
      }
    )
  }

  const { scheduleId } = sourceEvent.payload
  return {
    workflowId,
    runId: scheduleConsumerRunId("workflow", workflowId, scheduleId, sourceEvent.id),
    input,
    scheduleId,
    source: { type: "schedule", eventId: sourceEvent.id },
    correlationId: correlationIdForEvent(sourceEvent),
  }
}

async function dispatchEventSchedule(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  binding: OrchestratorEventScheduleBinding,
  target: Exclude<OrchestratorEventScheduleTarget, { readonly dispatcher: "workflows" }>
): Promise<void> {
  const scheduleId = binding.schedule.id
  const match = readsEvent(options, sourceEvent, scheduleId, () =>
    evaluateEventSchedule(binding.schedule, sourceEvent)
  )
  if (!match) return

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
  }
}

/** The workflow run a matching event asks for, or null when the event matches no schedule. */
function workflowScheduleRequest(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  binding: OrchestratorEventScheduleBinding,
  target: Extract<OrchestratorEventScheduleTarget, { readonly dispatcher: "workflows" }>
): WorkflowDispatchInput | null {
  const scheduleId = binding.schedule.id
  const match = readsEvent(options, sourceEvent, scheduleId, () =>
    evaluateEventSchedule(binding.schedule, sourceEvent)
  )
  if (!match) return null

  return workflowRunRequest(options, sourceEvent, scheduleId, match.event, target)
}

/** The run of `target` an event that matched its schedule asks for, with the mapper's input. */
function workflowRunRequest(
  options: OrchestratorRuntimeOptions,
  sourceEvent: StoredDomainEvent,
  scheduleId: string,
  event: unknown,
  target: Extract<OrchestratorEventScheduleTarget, { readonly dispatcher: "workflows" }>
): WorkflowDispatchInput {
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

  return {
    workflowId: target.workflowId,
    runId: scheduleConsumerRunId("workflow", target.workflowId, scheduleId, sourceEvent.id),
    input,
    scheduleId,
    source: { type: "event", eventId: sourceEvent.id },
    correlationId: correlationIdForEvent(sourceEvent),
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
