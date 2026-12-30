import type { ListSchedulesResponse } from "@sixb/client"
import { listSchedulesOptions, runScheduleMutation } from "@sixb/client/hooks"
import { Button } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CalendarClock, Loader2, Play } from "lucide-react"
import { useContext, useMemo } from "react"
import { Link } from "react-router-dom"
import { ConsolePanelSection } from "../../../shell/console-panel"
import {
  connectorHref,
  datasetHref,
  objectTypeHref,
  pipelineHref,
  syncHref,
  workflowHref,
} from "../../routes"
import { notify } from "../../section-page"
import { apiErrorMessage, useNumbers } from "../../section-ui"
import { usePipelineLiveUpdates, useSyncLiveUpdates } from "../data/live-updates"
import { age, clockTime } from "../definitions/clock"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, OpenDefinitionContext } from "../definitions/definition-panel"
import { useDefinitionMessages } from "../definitions/messages"
import {
  DAY_REFRESH_MS,
  definitionState,
  mergeDays,
  type RunDay,
  useRunDay,
} from "../definitions/run-day"
import { useWorkflowLiveUpdates } from "../ontology/hooks/workflow-live-updates"
import { describeCron } from "./cron"
import { type ScheduleMessages, useScheduleMessages } from "./messages"

type Schedule = ListSchedulesResponse[number]
type Start = Schedule["starts"][number]
type EventTrigger = Extract<Schedule["trigger"], { type: "event" }>
type StartDays = Record<Start["kind"], RunDay>

/** Console › Schedules: what sets work off, on a clock or on an event, beside the day of that work. */
export function ConsoleSchedulesPage() {
  const messages = useScheduleMessages()
  const locale = useLocale()
  const numbers = useNumbers()
  useSyncLiveUpdates()
  usePipelineLiveUpdates()
  useWorkflowLiveUpdates()
  const days = {
    sync: useRunDay("sync"),
    pipeline: useRunDay("pipeline"),
    workflow: useRunDay("workflow"),
  }
  const { data, error, dataUpdatedAt } = useQuery({
    ...listSchedulesOptions(),
    retry: false,
    // An occurrence publishes nothing the page hears: read when the next one is, again and again.
    refetchInterval: DAY_REFRESH_MS,
  })
  const { sync, pipeline, workflow } = days
  const day = useMemo<RunDay>(
    () => ({
      behindMs: sync.behindMs,
      pending: sync.pending || pipeline.pending || workflow.pending,
      failed: sync.failed || pipeline.failed || workflow.failed,
      byId: new Map(
        data?.flatMap(({ id, starts }) => {
          const itsDay = mergeDays(
            id,
            starts.map((start) => ({ sync, pipeline, workflow })[start.kind].byId.get(start.id))
          )
          return itsDay ? [[id, itsDay] as const] : []
        })
      ),
    }),
    [data, sync, pipeline, workflow]
  )

  const items = data?.map(({ id, folder, trigger, starts, nextAt }): DefinitionItem => {
    const next = nextAt && age(new Date(nextAt).getTime() - dataUpdatedAt - day.behindMs, locale)
    return {
      id,
      folder,
      keywords: [
        ...starts.map((start) => start.id),
        ...(trigger.type === "event" ? [subjectOf(trigger)?.id ?? ""] : []),
      ],
      failing: day.byId.get(id)?.failing !== undefined,
      figures: [
        numbers.count(starts.length),
        trigger.type === "event" ? messages.onEvent : (next ?? "—"),
      ],
      brief: next && messages.nextIn(next),
      never: "",
    }
  })

  return (
    <DefinitionList
      page="schedules"
      kind="schedule"
      title={messages.title}
      columns={[messages.starts, messages.next]}
      items={items}
      error={error}
      day={day}
      views={false}
      empty={{
        icon: CalendarClock,
        title: messages.emptyTitle,
        description: messages.emptyDescription,
      }}
      panel={(id) => (
        <SchedulePanel schedule={data?.find((schedule) => schedule.id === id)} days={days} />
      )}
    />
  )
}

function SchedulePanel({
  schedule,
  days,
}: {
  readonly schedule: Schedule | undefined
  readonly days: StartDays
}) {
  const messages = useScheduleMessages()
  const locale = useLocale()
  const now = useContext(OpenDefinitionContext)?.now ?? Date.now()
  if (!schedule) return null

  const { id, trigger, starts, nextAt, canRun } = schedule
  return (
    <DefinitionPanel
      action={canRun ? <RunScheduleButton key={id} scheduleId={id} /> : undefined}
      facts={[
        ...(trigger.type === "cron"
          ? [
              {
                label: messages.when,
                value: <CronTime expression={trigger.expression} />,
              },
              { label: messages.timeZone, value: trigger.timeZone.replaceAll("_", " ") },
            ]
          : [{ label: messages.when, value: <EventCause trigger={trigger} /> }]),
        ...(nextAt
          ? [{ label: messages.next, value: clockTime(new Date(nextAt), now, locale) }]
          : []),
      ]}
    >
      <ConsolePanelSection title={messages.starts}>
        {starts.length === 0 ? (
          <p className="text-[0.8125rem] leading-5">{messages.startsNothing}</p>
        ) : (
          <ul className="-mx-2">
            {starts.map((start) => (
              <StartRow
                key={`${start.kind}:${start.id}`}
                start={start}
                day={days[start.kind]}
                now={now}
              />
            ))}
          </ul>
        )}
      </ConsolePanelSection>
    </DefinitionPanel>
  )
}

const startHrefs: Record<Start["kind"], (id: string) => string> = {
  sync: syncHref,
  pipeline: (id) => pipelineHref(id),
  workflow: workflowHref,
}

/** Something the schedule starts, with a word when its latest run needs one. */
function StartRow({
  start: { kind, id },
  day,
  now,
}: {
  readonly start: Start
  readonly day: RunDay
  readonly now: number
}) {
  const { kinds } = useScheduleMessages()
  const messages = useDefinitionMessages()
  const itsDay = day.byId.get(id)
  const { failing, active } = definitionState(itsDay, itsDay?.failing !== undefined, now)
  const [dot, word] = failing
    ? ["bg-red-600 dark:bg-red-400", messages.failing]
    : active?.status === "running"
      ? ["bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400", messages.running]
      : ["bg-foreground/35", undefined]

  return (
    <li>
      <Link
        to={startHrefs[kind](id)}
        title={id}
        className="grid h-8 grid-cols-[7px_4rem_minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 text-[0.8125rem] outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring max-md:h-10"
      >
        <i aria-hidden className={cn("size-[7px] rounded-full", dot)} />
        <span className="truncate text-xs text-muted-foreground">{kinds[kind]}</span>
        <span className="truncate font-mono text-xs">{id}</span>
        {word ? (
          <span
            className={cn(
              "text-xs",
              failing ? "text-red-600 dark:text-red-400" : "text-blue-600 dark:text-blue-400"
            )}
          >
            {word}
          </span>
        ) : null}
      </Link>
    </li>
  )
}

function CronTime({ expression }: { readonly expression: string }) {
  const words = describeCron(expression, useLocale(), useScheduleMessages().cron)
  return (
    <>
      {words ? <span className="block">{words}</span> : null}
      <span className={cn("font-mono text-xs", words && "text-muted-foreground")}>
        {expression}
      </span>
    </>
  )
}

/** What has to happen, such as "raw.orders has a new version". */
function EventCause({ trigger }: { readonly trigger: EventTrigger }) {
  const messages = useScheduleMessages()
  const subject = subjectOf(trigger)
  return (
    <>
      {subject ? (
        <>
          <Link to={subject.href} className="font-mono text-xs hover:underline">
            {subject.id}
          </Link>
          {whatHappens(trigger, messages.happens)}
        </>
      ) : (
        <span className="font-mono text-xs">{trigger.eventTypes.join(", ") || trigger.topic}</span>
      )}
      {trigger.conditional ? (
        <span className="block text-muted-foreground">{messages.conditional}</span>
      ) : null}
    </>
  )
}

/** What the event is about, when it has a page. */
function subjectOf(trigger: EventTrigger): { readonly id: string; readonly href: string } | null {
  const { datasetId, syncId, pipelineId, connectorId, objectTypeId, primaryId } = trigger
  if (datasetId) return { id: datasetId, href: datasetHref(datasetId) }
  if (syncId) return { id: syncId, href: syncHref(syncId) }
  if (pipelineId) return { id: pipelineId, href: pipelineHref(pipelineId) }
  if (connectorId) return { id: connectorId, href: connectorHref(connectorId) }
  if (!objectTypeId) return null

  const path = [objectTypeId, primaryId, trigger.linkId, trigger.propertyId].filter(Boolean)
  return { id: path.join("."), href: objectTypeHref(objectTypeId) }
}

function whatHappens(
  { syncId, pipelineId, runStatus, propertyId, eventTypes }: EventTrigger,
  happens: ScheduleMessages["happens"]
): string {
  if (syncId || pipelineId) return runStatus ? happens[runStatus] : happens.ends
  if (propertyId) return happens.changes

  // "object.created" and "link.created" say the same of what they name.
  const verbs = eventTypes.map((type) => type.slice(type.lastIndexOf(".") + 1))
  if (verbs.length === 2 && verbs.includes("created") && verbs.includes("updated")) {
    return happens.createdOrUpdated
  }
  switch (verbs.length === 1 ? verbs[0] : undefined) {
    case "committed":
      return happens.newVersion
    case "created":
      return happens.created
    case "updated":
      return happens.updated
    case "deleted":
      return happens.deleted
    case "connected":
      return happens.connected
    case "disconnected":
      return happens.disconnected
    default:
      return happens.changes
  }
}

/** Starts a cron schedule now, as its next occurrence would. */
function RunScheduleButton({ scheduleId }: { readonly scheduleId: string }) {
  const messages = useScheduleMessages()
  const queryClient = useQueryClient()
  const run = useMutation({
    ...runScheduleMutation(),
    onSuccess: async () => {
      notify.success(messages.started)
      await queryClient.invalidateQueries({ queryKey: [{ _id: "getRunDay" }] })
    },
    onError: (error) => notify.error(apiErrorMessage(error, messages.runFailed)),
  })

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={run.isPending}
      onClick={() => run.mutate({ path: { scheduleId } })}
    >
      {run.isPending ? <Loader2 className="animate-spin" /> : <Play />}
      {messages.runNow}
    </Button>
  )
}
