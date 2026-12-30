import { assertAuthorized, type AuthzRequest, isRuntimeAllowed } from "../authorization"
import { branchRefusals } from "../branch-mode/refusals"
import { isOAuthConnectorDefinition } from "../connectors"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { isCronSchedule, triggerScheduleNow } from "../maintenance/passes/cron-pass"
import type { DefinitionCatalog, SixbDefinitions } from "../runtime/definitions"
import type { SixbRuntimeContext } from "../runtime/types"
import { SchedulerValidationError } from "../scheduler/errors"
import type { SyncDefinition } from "../syncs/types"
import type { ScheduleDefinition } from "./types"

/** A cron schedule run now: the occurrence it appended. */
export interface ScheduleRunResult {
  readonly scheduleId: string
  readonly occurrenceKey: string
  readonly triggeredAt: string
}

/** Something a schedule starts. */
export interface ScheduleStart {
  readonly kind: "sync" | "pipeline" | "workflow"
  readonly id: string
}

/** A schedule, what it starts, and whether the caller may run it now. */
export interface ScheduleStarts {
  readonly schedule: ScheduleDefinition
  /** Only what the caller may run. */
  readonly starts: readonly ScheduleStart[]
  /** Whether the caller may see what its event is about, such as the dataset. */
  readonly canViewSource: boolean
  readonly canRun: boolean
}

/** Schedule definitions visible to an execution; process lifecycle remains on the host. */
export interface SchedulesRuntime extends DefinitionCatalog<ScheduleDefinition> {
  /**
   * Each schedule with what it starts, of which the caller sees what they may run. One that starts
   * nothing they may run is left out, unless they hold `can.manage(project.source)`.
   */
  listStarts(): readonly ScheduleStarts[]
  /**
   * Run a cron schedule now, as its next occurrence would: what it starts runs as on any
   * occurrence, not as the caller. So it takes `can.manage(project.source)`, as changing the
   * schedule in code would, and the run grant of every sync, pipeline and workflow it starts. This
   * is how a cron schedule runs on a branch, where none runs on its own clock, and where one that
   * starts a sync of connected accounts is refused: those stay in production.
   */
  run(scheduleId: string): Promise<ScheduleRunResult>
}

export function createSchedulesRuntime(
  runtime: SixbRuntimeContext,
  definitions: Pick<SixbDefinitions, "schedules" | "syncs" | "pipelines" | "workflows">
): SchedulesRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)
  const { schedules } = definitions

  return {
    list: () => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return []
        case "principal":
        case "unrestricted":
          return schedules.list()
      }
    },
    getById: (scheduleId) => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return null
        case "principal":
        case "unrestricted":
          return schedules.getById(scheduleId)
      }
    },
    listStarts: () => {
      if (authority.type === "denied" || authority.type === "delegated") return []

      const managesSource = isRuntimeAllowed(runtime, { kind: "source.manage" })
      return schedules.list().flatMap((schedule): ScheduleStarts[] => {
        const all = startedBy(definitions, schedule.id)
        const starts = all.filter((start) => isRuntimeAllowed(runtime, runGrant(start)))
        if (starts.length === 0 && !managesSource) return []

        // As `run` decides it below.
        const canRun =
          isCronSchedule(schedule) &&
          managesSource &&
          all.length > 0 &&
          starts.length === all.length &&
          !(runtime.branch && accountSyncStartedBy(definitions, schedule.id))
        const canViewSource = managesSource || isSourceVisible(runtime, schedule)
        return [{ schedule, starts, canViewSource, canRun }]
      })
    },
    run: async (scheduleId) => {
      const schedule = schedules.getById(scheduleId)
      if (!schedule) {
        throw new SchedulerValidationError(
          `[Sixb] Unknown schedule '${scheduleId}'. Add it to 'schedules/', or pass it to ` +
            "createSixb({ schedules })."
        )
      }

      if (!isCronSchedule(schedule)) {
        throw new SchedulerValidationError(
          `[Sixb] Schedule '${schedule.id}' runs when its event happens, not on a clock, so it ` +
            "cannot be run now. Make the event happen instead."
        )
      }

      const starts = startedBy(definitions, schedule.id)
      if (starts.length === 0) {
        throw new SchedulerValidationError(
          `[Sixb] Schedule '${schedule.id}' starts nothing: attach it to a sync, a pipeline or a ` +
            "workflow with `.when(...)` before running it."
        )
      }

      // What it starts runs as the schedule, not as the caller: only someone who could change the
      // schedule in code may fire it.
      assertAuthorized(runtime, { kind: "source.manage" })
      for (const start of starts) assertAuthorized(runtime, runGrant(start))

      // Refused here rather than by the sync's dispatch, which would answer after the run was
      // accepted, where the caller never sees it.
      const sync = accountSyncStartedBy(definitions, schedule.id)
      if (runtime.branch && sync) {
        throw branchRefusals.scheduledAccountSync(runtime.branch, schedule.id, sync)
      }

      return triggerScheduleNow(runtime.events, schedule)
    },
  }
}

function startedBy(
  definitions: Pick<SixbDefinitions, "syncs" | "pipelines" | "workflows">,
  scheduleId: string
): readonly ScheduleStart[] {
  const idsStarted = (
    all: readonly { readonly id: string; readonly triggers: readonly ScheduleTriggerRef[] }[]
  ) => all.filter(({ triggers }) => isStartedBy(triggers, scheduleId)).map(({ id }) => id)

  return [
    ...idsStarted(definitions.syncs.list()).map((id) => ({ kind: "sync" as const, id })),
    ...idsStarted(definitions.pipelines.list()).map((id) => ({ kind: "pipeline" as const, id })),
    ...idsStarted(definitions.workflows.list()).map((id) => ({ kind: "workflow" as const, id })),
  ]
}

/** The grant that starting it by hand takes. */
function runGrant({ kind, id }: ScheduleStart) {
  switch (kind) {
    case "sync":
      return { kind: "sync.run", syncId: id } as const
    case "pipeline":
      return { kind: "pipeline.run", pipelineId: id } as const
    case "workflow":
      return { kind: "workflow.run", workflowId: id } as const
  }
}

/** Whether an event's subject is one the caller finds elsewhere: a single object never is. */
function isSourceVisible(runtime: SixbRuntimeContext, { trigger }: ScheduleDefinition): boolean {
  if (trigger.type === "cron") return true

  const { objectTypeId, primaryId, datasetId, syncId, pipelineId } = trigger.source
  if (primaryId !== undefined) return false
  const requests: readonly AuthzRequest[] = [
    ...(objectTypeId === undefined ? [] : [{ kind: "object.view" as const, objectTypeId }]),
    ...(datasetId === undefined ? [] : [{ kind: "dataset.view" as const, datasetId }]),
    ...(syncId === undefined ? [] : [{ kind: "sync.run" as const, syncId }]),
    ...(pipelineId === undefined ? [] : [{ kind: "pipeline.run" as const, pipelineId }]),
  ]
  return requests.every((request) => isRuntimeAllowed(runtime, request))
}

/** A sync the schedule starts that reads connected accounts: what a branch has none of. */
export function accountSyncStartedBy(
  definitions: Pick<SixbDefinitions, "syncs">,
  scheduleId: string
): SyncDefinition | undefined {
  return definitions.syncs
    .list()
    .find(
      (sync) => isStartedBy(sync.triggers, scheduleId) && isOAuthConnectorDefinition(sync.connector)
    )
}

interface ScheduleTriggerRef {
  readonly scheduleId: string
}

function isStartedBy(triggers: readonly ScheduleTriggerRef[], scheduleId: string): boolean {
  return triggers.some((trigger) => trigger.scheduleId === scheduleId)
}
