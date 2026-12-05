import type { GetWorkflowRunResponse } from "@sixb/client"
import { listWorkflowRunsOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { workflowRunHref } from "../routes"
import { humanize, RunStatusPill } from "../section-ui"
import { useConsoleMessages } from "./messages"

type Run = GetWorkflowRunResponse["run"]
type RunNode = GetWorkflowRunResponse["nodes"][number]

/** The run a node started, linked to its own page. */
export function ChildRuns({ run, node }: { readonly run: Run; readonly node: RunNode }) {
  const messages = useConsoleMessages().run
  const query = useQuery(
    listWorkflowRunsOptions({
      query: { parentRunId: run.id, parentNodeRunId: node.id, order: "asc" },
    })
  )
  const page = query.data
  if (!page || page.total === 0) return null

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-[0.8125rem] font-semibold">{messages.children}</h3>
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
    </div>
  )
}
