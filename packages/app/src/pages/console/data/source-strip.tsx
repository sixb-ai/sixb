import { listPipelinesOptions, listProjectionsOptions, listSyncsOptions } from "@sixb/client/hooks"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { useMemo } from "react"
import { Link } from "react-router-dom"
import { ConsolePanelSection } from "../../../shell/console-panel"
import {
  connectorHref,
  datasetHref,
  objectTypeHref,
  pipelineHref,
  projectionHref,
  syncHref,
} from "../../routes"
import { PageSection, Panel, SkeletonText, useRunStatusLabels } from "../../section-ui"
import { useDataMessages } from "./messages"
import {
  type ChainStep,
  type ChainStepKind,
  type ChainStepState,
  chainThrough,
  chainToObjectType,
  type DataFlow,
} from "./source-chain"

const hrefs: Record<ChainStepKind, (id: string) => string> = {
  connector: connectorHref,
  sync: syncHref,
  dataset: datasetHref,
  pipeline: pipelineHref,
  projection: projectionHref,
  objectType: objectTypeHref,
}

/** The steps data takes, top to bottom, each with a word when its latest run needs one. */
function SourceStrip({
  steps,
  current,
}: {
  readonly steps: readonly ChainStep[]
  /** The step whose page this is: named, not linked. */
  readonly current?: { readonly kind: ChainStepKind; readonly id: string }
}) {
  const messages = useDataMessages().flow

  return (
    <ol className="flex flex-col text-[0.8125rem] leading-5">
      {steps.map((step, index) => {
        const isCurrent = step.kind === current?.kind && step.id === current.id
        const nameClass = cn("min-w-0 truncate font-mono text-xs", isCurrent && "font-semibold")
        return (
          <li
            key={`${step.kind}:${step.id}`}
            className={cn(
              "relative grid grid-cols-[0.875rem_5.25rem_minmax(0,1fr)_auto] items-center gap-2 py-[5px]",
              // A rule from each dot to the next.
              index < steps.length - 1 &&
                "after:absolute after:top-[22px] after:left-[6.5px] after:h-[16px] after:w-px after:bg-border"
            )}
          >
            <StepDot state={step.state} />
            <span className="truncate text-xs text-muted-foreground">
              {messages.kinds[step.kind]}
            </span>
            <span className="flex min-w-0 items-baseline gap-1.5">
              {isCurrent ? (
                <span aria-current="page" className={nameClass} title={step.id}>
                  {step.id}
                </span>
              ) : (
                <Link
                  to={hrefs[step.kind](step.id)}
                  title={step.id}
                  className={cn(nameClass, "hover:underline")}
                >
                  {step.id}
                </Link>
              )}
              {step.others > 0 ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  {messages.others(step.others)}
                </span>
              ) : null}
            </span>
            <StepState state={step.state} />
          </li>
        )
      })}
    </ol>
  )
}

function StepDot({ state }: { readonly state: ChainStepState | undefined }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-[7px] justify-self-center rounded-full",
        state === "failed"
          ? "bg-red-500"
          : state === "running"
            ? "animate-pulse bg-sky-500 motion-reduce:animate-none"
            : state === "never"
              ? "border border-muted-foreground/60"
              : "bg-muted-foreground/70"
      )}
    />
  )
}

/** A word for what stands out. A run that went well has none. */
function StepState({ state }: { readonly state: ChainStepState | undefined }) {
  const labels = useRunStatusLabels()
  const { neverRun } = useDataMessages().common
  if (state === undefined || state === "succeeded" || state === "superseded") return null

  return (
    <span
      className={cn(
        "text-xs text-muted-foreground",
        state === "failed" && "text-red-700 dark:text-red-400",
        state === "running" && "text-sky-700 dark:text-sky-400"
      )}
    >
      {state === "never" ? neverRun : labels[state]}
    </span>
  )
}

/** Where a definition sits between the connector and the objects. */
export function WhereItSits({
  kind,
  id,
  inPanel = false,
}: {
  readonly kind: "sync" | "dataset" | "pipeline" | "projection"
  readonly id: string
  /** In the panel beside a list, rather than on a page. */
  readonly inPanel?: boolean
}) {
  const messages = useDataMessages().flow
  const { flow } = useDataFlow()
  const steps = useMemo(() => chainThrough(flow, kind, id), [flow, kind, id])
  // Alone, it only names the page it is on.
  if (steps.length < 2) return null

  const strip = <SourceStrip steps={steps} current={{ kind, id }} />
  if (inPanel) {
    return <ConsolePanelSection title={messages.whereItSits}>{strip}</ConsolePanelSection>
  }
  return (
    <PageSection title={messages.whereItSits}>
      <Panel>
        <div className="px-4 py-2.5">{strip}</div>
      </Panel>
    </PageSection>
  )
}

/** Where an object type's data comes from, or that no projection writes it. */
export function ObjectTypeSource({ objectTypeId }: { readonly objectTypeId: string }) {
  const messages = useDataMessages().flow
  const { flow, projectionsPending, projectionsFailed } = useDataFlow()
  const { steps, moreProjections } = useMemo(
    () => chainToObjectType(flow, objectTypeId),
    [flow, objectTypeId]
  )

  if (projectionsPending) return <SkeletonText className="w-40" />
  if (steps.length === 0) {
    return (
      <p className="text-[0.8125rem] leading-5 text-muted-foreground">
        {projectionsFailed ? messages.unavailable : messages.noProjection}
      </p>
    )
  }
  return (
    <>
      <SourceStrip steps={steps} />
      {moreProjections > 0 ? (
        <p className="pt-1 text-xs text-muted-foreground">
          {messages.moreProjections(moreProjections)}
        </p>
      ) : null}
    </>
  )
}

/** What data passes through, from the lists the Console's navigation already loads. */
function useDataFlow() {
  const syncs = useQuery({ ...listSyncsOptions(), retry: false }).data
  const pipelines = useQuery({ ...listPipelinesOptions(), retry: false }).data
  const projections = useQuery({ ...listProjectionsOptions(), retry: false })

  const flow = useMemo((): DataFlow => {
    const { objectProjections, linkProjections, telemetryProjections } = projections.data ?? {}
    return {
      syncs: syncs ?? [],
      pipelines: pipelines ?? [],
      projections: [
        ...(objectProjections ?? []),
        ...(linkProjections ?? []),
        ...(telemetryProjections ?? []),
      ],
    }
  }, [syncs, pipelines, projections.data])

  return {
    flow,
    projectionsPending: projections.isPending,
    projectionsFailed: projections.isError,
  }
}
