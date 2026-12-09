import { Card } from "@sixb/ui/components"
import { Workflow } from "lucide-react"
import { Link } from "react-router-dom"
import { workflowHref } from "../../../routes"
import { RunStatusPill } from "../../../section-ui"
import { workflowLabel } from "./labels"
import { useWorkflowMessages } from "./messages"
import { useRunTime } from "./run-time"
import type { WorkflowSummary } from "./utils"

export function WorkflowCard({ workflow }: { workflow: WorkflowSummary }) {
  const messages = useWorkflowMessages()
  const runTime = useRunTime()
  const concurrency = workflow.flow.concurrency

  return (
    <Link
      to={workflowHref(workflow.id)}
      className="group block rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <Card className="h-full gap-0 overflow-hidden p-0 transition-colors group-hover:border-foreground/20 group-hover:bg-muted/40">
        <div className="flex min-w-0 items-center gap-3 p-4">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Workflow className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-sm font-medium text-foreground">
              {workflowLabel(workflow.id)}
            </h3>
            <p className="mt-1 truncate text-sm text-muted-foreground">
              {[
                messages.card.steps(workflow.nodes.filter((node) => node.type !== "end").length),
                workflow.triggers.length > 0
                  ? messages.card.triggers(workflow.triggers.length)
                  : null,
                concurrency
                  ? messages.concurrency.limit(concurrency.limit, concurrency.keyed)
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        </div>

        <div className="flex min-h-14 items-center justify-between gap-3 border-t border-border px-4 py-3">
          {workflow.latestRun ? (
            <>
              <p className="min-w-0 truncate text-sm text-muted-foreground">
                {messages.card.latestRun(runTime(workflow.latestRun))}
              </p>
              <RunStatusPill status={workflow.latestRun.status} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{messages.card.noRuns}</p>
          )}
        </div>
      </Card>
    </Link>
  )
}
