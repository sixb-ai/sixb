import type { GetWorkflowRunResponse } from "@sixb/client"
import { listWorkflowRunsOptions } from "@sixb/client/hooks"
import { Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Link } from "react-router-dom"
import { workflowRunHref } from "../routes"
import { Pill, RunStatusPill, type Tone } from "../section-ui"
import { useConsoleMessages } from "./messages"
import { failureReason, workflowLabel } from "./ontology/workflows/labels"
import { useWorkflowMessages } from "./ontology/workflows/messages"

type Run = GetWorkflowRunResponse["run"]
type RunNode = GetWorkflowRunResponse["nodes"][number]
type ChildCounts = NonNullable<RunNode["children"]>
type ChildStatus = Exclude<keyof ChildCounts, "total">

const PAGE = 20

/** How many of a node's children have ended, whatever their outcome. */
export function childrenEnded(counts: ChildCounts): number {
  return counts.succeeded + counts.failed + counts.cancelled
}

/**
 * How many runs a node starts: its items, for a `.forEach()` still starting them, which its count
 * of children would understate.
 */
export function childrenExpected(node: RunNode): number {
  const items = node.nodeType === "forEach" ? Number(node.input.items) : 1
  return Number.isSafeInteger(items) ? items : (node.children?.total ?? 0)
}

const COUNT_TONES: Record<ChildStatus, Tone> = {
  failed: "error",
  cancelled: "muted",
  running: "warn",
  waiting: "warn",
  queued: "muted",
  succeeded: "ok",
}

/**
 * A node's children by status, the statuses it has: "3 failed · 97 succeeded". With `onSelect`,
 * each is a toggle that shows only the runs in that status.
 */
export function ChildRunCounts({
  counts,
  selected,
  onSelect,
}: {
  readonly counts: ChildCounts
  readonly selected?: ChildStatus | null
  readonly onSelect?: (status: ChildStatus | null) => void
}) {
  const messages = useWorkflowMessages().run
  const shown = (Object.keys(COUNT_TONES) as ChildStatus[]).filter((status) => counts[status] > 0)
  if (shown.length === 0) return null

  return (
    <ul className="flex flex-wrap gap-1.5">
      {shown.map((status) => {
        const pill = (
          <Pill tone={COUNT_TONES[status]}>
            <span className="tabular-nums">{counts[status]}</span>
            {messages.childStatus[status]}
          </Pill>
        )
        return (
          <li key={status}>
            {onSelect ? (
              <button
                type="button"
                aria-pressed={selected === status}
                aria-label={messages.filterBy(counts[status], messages.childStatus[status])}
                onClick={() => onSelect(selected === status ? null : status)}
                className={cn(
                  "rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                  selected === status && "ring-2 ring-foreground/30"
                )}
              >
                {pill}
              </button>
            ) : (
              pill
            )}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * The runs a node started, a page at a time, each linked to its own page and named by the object
 * it is about. A status count filters them: "3 failed" lists those three, with why each failed.
 */
export function ChildRuns({ run, node }: { readonly run: Run; readonly node: RunNode }) {
  const messages = useConsoleMessages().run
  const workflowMessages = useWorkflowMessages().run
  const [requestedOffset, setOffset] = useState(0)
  const [requestedStatus, setStatus] = useState<ChildStatus | null>(
    node.status === "failed" && node.children?.failed ? "failed" : null
  )

  // Counts move as children end: a retried `.forEach()` has no failed run left, and its "failed"
  // pill is gone. A filter whose count reached zero, or a page past the runs left, would list
  // nothing with nothing to clear it, so both follow the counts.
  const status = requestedStatus && node.children?.[requestedStatus] ? requestedStatus : null
  const matching = (status ? node.children?.[status] : node.children?.total) ?? 0
  const offset = Math.min(requestedOffset, Math.max(Math.ceil(matching / PAGE) - 1, 0) * PAGE)

  const query = useQuery(
    listWorkflowRunsOptions({
      query: {
        parentRunId: run.id,
        parentNodeRunId: node.id,
        ...(status ? { status } : {}),
        limit: String(PAGE),
        offset: String(offset),
        order: "asc",
      },
    })
  )
  const page = query.data
  if (!node.children || node.children.total === 0) return null

  const total = page?.total ?? 0
  const to = Math.min(offset + (page?.runs.length ?? 0), total)
  const select = (next: ChildStatus | null) => {
    setStatus(next)
    setOffset(0)
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[0.8125rem] font-semibold">{messages.children}</h3>
        {total > 0 ? (
          <span className="text-[0.8125rem] tabular-nums text-muted-foreground">
            {messages.childrenPage(offset + 1, to, total)}
          </span>
        ) : null}
      </div>
      <ChildRunCounts counts={node.children} selected={status} onSelect={select} />
      {page && page.runs.length > 0 ? (
        <ol className="flex flex-col divide-y divide-border/60 rounded-md border border-border/60 bg-background">
          {page.runs.map((child, index) => {
            const reason = child.status === "failed" ? failureReason(child.error) : undefined
            const name =
              child.subject?.primaryId ??
              (node.nodeType === "forEach"
                ? workflowMessages.item(offset + index + 1)
                : workflowLabel(child.workflowId))
            return (
              <li key={child.id}>
                <Link
                  to={workflowRunHref(child.id)}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm outline-none hover:bg-muted/40 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <span className="min-w-0">
                    <span className="block truncate">{name}</span>
                    {reason ? (
                      <span className="block truncate text-[0.75rem] text-muted-foreground">
                        {reason}
                      </span>
                    ) : null}
                  </span>
                  <RunStatusPill status={child.status} />
                </Link>
              </li>
            )
          })}
        </ol>
      ) : null}
      {total > PAGE ? (
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(offset - PAGE, 0))}
          >
            {messages.previous}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!page?.hasMore}
            onClick={() => setOffset(offset + PAGE)}
          >
            {messages.next}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
