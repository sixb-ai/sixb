import type { GetWorkflowRunResponse } from "@sixb/client"
import { listWorkflowRunsOptions } from "@sixb/client/hooks"
import { Button } from "@sixb/ui/components"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Link } from "react-router-dom"
import { workflowRunHref } from "../routes"
import { humanize, RunStatusPill } from "../section-ui"
import { useConsoleMessages } from "./messages"

type Run = GetWorkflowRunResponse["run"]
type RunNode = GetWorkflowRunResponse["nodes"][number]
type ChildCounts = NonNullable<RunNode["children"]>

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

/**
 * The runs a node started, in item order, a page at a time, each linked to its own page. The
 * counts by status are on the node's line; this lists who they are.
 */
export function ChildRuns({ run, node }: { readonly run: Run; readonly node: RunNode }) {
  const messages = useConsoleMessages().run
  const [offset, setOffset] = useState(0)
  const query = useQuery(
    listWorkflowRunsOptions({
      query: {
        parentRunId: run.id,
        parentNodeRunId: node.id,
        limit: String(PAGE),
        offset: String(offset),
        order: "asc",
      },
    })
  )
  const page = query.data
  if (!page || page.total === 0) return null

  const to = Math.min(offset + page.runs.length, page.total)

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[0.8125rem] font-semibold">{messages.children}</h3>
        <span className="text-[0.8125rem] tabular-nums text-muted-foreground">
          {messages.childrenPage(offset + 1, to, page.total)}
        </span>
      </div>
      <ol className="flex flex-col divide-y divide-border/60 rounded-md border border-border/60 bg-background">
        {page.runs.map((child) => (
          <li key={child.id}>
            <Link
              to={workflowRunHref(child.id)}
              className="flex items-center justify-between gap-3 px-3 py-2 text-sm outline-none hover:bg-muted/40 focus-visible:bg-muted/60"
            >
              <span className="min-w-0 truncate">
                {humanize(child.workflowId)}
                <span className="ml-2 font-mono text-[0.75rem] text-muted-foreground">
                  {child.id.slice(run.id.length + 1)}
                </span>
              </span>
              <RunStatusPill status={child.status} />
            </Link>
          </li>
        ))}
      </ol>
      {page.total > PAGE ? (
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
            disabled={!page.hasMore}
            onClick={() => setOffset(offset + PAGE)}
          >
            {messages.next}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
