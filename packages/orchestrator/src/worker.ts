import { reportOrchestratorEventsMissed } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import {
  ORCHESTRATOR_READER,
  readEventsAs,
  type StoredDomainEvent,
} from "@sixb/core/internal/events"
import { evaluateEventSchedule } from "@sixb/core/internal/schedules"
import { Worker } from "@sixb/core/internal/workers"
import {
  type DispatchBatch,
  type DispatchJob,
  type DispatchOutcome,
  JobDispatch,
} from "./job-dispatch"
import { routeKeysForEvent } from "./route-key"
import type {
  OrchestratorDispatch,
  OrchestratorDispatchers,
  OrchestratorEventScheduleBinding,
  OrchestratorEventScheduleTarget,
  OrchestratorRoutes,
  OrchestratorRuntimeOptions,
  WorkflowDispatcherPort,
  WorkflowDispatchInput,
} from "./types"

export class OrchestratorWorker extends Worker {
  private readonly options: OrchestratorRuntimeOptions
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
    for (const key of ["syncs", "pipelines", "projections", "workflows"] as const) {
      if (hasDispatcherRoutes(options.routes, key)) requireDispatcher(options, key)
    }
  }

  /** Resolves once it has its place in the log: it starts what is logged from then on. */
  async start(): Promise<void> {
    await super.start()
    await Promise.race([this.reading, this.wait()])
  }

  /**
   * One named reader, whose place storage keeps: a restart goes on from there, and reads again what
   * the last run left unfinished. It keeps up with the log even with nothing to start, so a schedule
   * a deploy adds starts with the next event.
   */
  protected async run(signal: AbortSignal): Promise<void> {
    const { events, projectId, reporter, routes } = this.options
    const dispatch = new JobDispatch({ projectId, reporter, signal })
    const missed = new MissedEvents(this.options)

    const reader = await readEventsAs(
      events,
      {
        reader: ORCHESTRATOR_READER,
        types: [...new Set([...routes.values()].map((route) => route.eventType))],
        onTrimmed: ({ lastTrimmedCursor }) => missed.upTo(lastTrimmedCursor),
      },
      (batch) => {
        missed.read()
        return dispatch.all(jobsOf(this.options, batch))
      }
    )
    this.placed()

    await waitForAbort(signal)
    await dispatch.drain()
    await reader.stop()
  }
}

/**
 * Reports the events the log discarded before they were read: what they would have started never
 * starts. A reader that stays behind retention is told again before each batch it reads. That is one
 * gap, reported once: the next is reported after a batch arrives with nothing missed before it.
 */
class MissedEvents {
  private inGap = false
  private sinceBatch = false

  constructor(
    private readonly options: Pick<OrchestratorRuntimeOptions, "projectId" | "reporter">
  ) {}

  upTo(lastTrimmedCursor: string): void {
    this.sinceBatch = true
    if (this.inGap) return

    this.inGap = true
    const { projectId, reporter } = this.options
    reportOrchestratorEventsMissed(reporter, { projectId, lastTrimmedCursor })
  }

  /** A batch arrived. */
  read(): void {
    if (!this.sinceBatch) this.inGap = false
    this.sinceBatch = false
  }
}

/** What each event starts, in the order of the events. */
function jobsOf(
  options: OrchestratorRuntimeOptions,
  events: readonly StoredDomainEvent[]
): readonly DispatchJob[] {
  const admissions = new Map<string, WorkflowAdmissions>()

  return events.flatMap((event) => [
    ...directJobs(options, event),
    ...eventScheduleJobs(options, event, admissions),
  ])
}

function directJobs(
  options: OrchestratorRuntimeOptions,
  event: StoredDomainEvent
): readonly DispatchJob[] {
  return routeKeysForEvent(event).flatMap((key) =>
    (options.routes.get(key)?.dispatches ?? []).map((item) => ({
      event,
      target: directTarget(item),
      dispatch: () => dispatchDirect(options, event, item),
    }))
  )
}

/**
 * One job per event and target. The runs a batch starts of one workflow are admitted together, when
 * its dispatcher can: whichever schedule starts them, the runs of one key keep the events' order.
 */
function eventScheduleJobs(
  options: OrchestratorRuntimeOptions,
  event: StoredDomainEvent,
  admissions: Map<string, WorkflowAdmissions>
): readonly DispatchJob[] {
  return routeKeysForEvent(event).flatMap((key) =>
    (options.routes.get(key)?.eventSchedules ?? []).flatMap((binding) =>
      binding.targets.map((target) => {
        const job: DispatchJob = {
          event,
          target: eventScheduleTarget(target),
          dispatch: () => dispatchEventSchedule(options, event, binding, target),
        }
        if (target.dispatcher !== "workflows") return job

        const dispatcher = options.dispatchers.workflows
        if (!dispatcher?.dispatchMany) return job

        let batch = admissions.get(target.workflowId)
        if (!batch) {
          batch = new WorkflowAdmissions(dispatcher)
          admissions.set(target.workflowId, batch)
        }
        return batch.add(job, () => workflowScheduleRequest(options, event, binding, target))
      })
    )
  )
}

/**
 * The runs of one workflow that one batch of events starts. Each job's request
 * is read from its event as the batch goes out, as a job that goes alone reads it.
 */
class WorkflowAdmissions implements DispatchBatch {
  private readonly requests = new Map<DispatchJob, () => WorkflowDispatchInput | null>()

  constructor(private readonly dispatcher: WorkflowDispatcherPort) {}

  /** `job`, admitted with this batch: `request` reads what it asks for, or null when it matches nothing. */
  add(job: Omit<DispatchJob, "batch">, request: () => WorkflowDispatchInput | null): DispatchJob {
    const batched: DispatchJob = { ...job, batch: this }
    this.requests.set(batched, request)
    return batched
  }

  async admit(jobs: readonly DispatchJob[]): Promise<readonly DispatchOutcome[]> {
    const outcomes: DispatchOutcome[] = jobs.map(() => null)
    const asked: { readonly index: number; readonly request: WorkflowDispatchInput }[] = []

    for (const [index, job] of jobs.entries()) {
      try {
        const request = this.requests.get(job)
        if (!request) {
          throw new Error(
            `[SixbOrchestrator] Job for event '${job.event.id}' is not in this batch.`
          )
        }

        const asks = request()
        if (asks) asked.push({ index, request: asks })
      } catch (error) {
        outcomes[index] = { error }
      }
    }

    if (asked.length === 0) return outcomes
    if (!this.dispatcher.dispatchMany) {
      throw new Error("[SixbOrchestrator] The workflow dispatcher cannot admit a batch.")
    }

    const settled = await this.dispatcher.dispatchMany(asked.map(({ request }) => request))
    for (const [position, { index }] of asked.entries()) {
      const result = settled[position]
      if (result?.status === "rejected") outcomes[index] = { error: result.reason }
    }
    return outcomes
  }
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
    case "workflows":
      await requireDispatcher(options, "workflows").dispatch(
        workflowRunRequest(options, sourceEvent, scheduleId, event, target)
      )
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
