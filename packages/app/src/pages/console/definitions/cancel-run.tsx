import {
  cancelPipelineRun,
  cancelProjectionRun,
  cancelSyncRun,
  cancelWorkflowRun,
  isSixbApiError,
} from "@sixb/client"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from "@sixb/ui/components"
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query"
import { CircleStop, Loader2 } from "lucide-react"
import { useState } from "react"
import { notify } from "../../section-page"
import { apiErrorMessage } from "../../section-ui"
import { useDefinitionMessages } from "./messages"

export type CancellableKind = "sync" | "pipeline" | "projection" | "workflow"

const requests: Record<CancellableKind, (runId: string) => Promise<unknown>> = {
  sync: (runId) => cancelSyncRun({ path: { runId }, throwOnError: true }),
  pipeline: (runId) => cancelPipelineRun({ path: { runId }, throwOnError: true }),
  projection: (runId) => cancelProjectionRun({ path: { runId }, throwOnError: true }),
  workflow: (runId) => cancelWorkflowRun({ path: { runId }, body: {}, throwOnError: true }),
}

/** What shows how a kind's runs stand, by the ids of its queries. */
const shownBy: Record<CancellableKind, readonly string[]> = {
  sync: ["getSync", "listSyncs", "listSyncRuns", "listConnectorAccounts"],
  pipeline: ["getPipeline", "listPipelines", "listPipelineRuns", "getPipelineRun"],
  projection: ["getProjection", "listProjections", "listProjectionRuns"],
  workflow: ["getWorkflow", "listWorkflows", "listWorkflowRuns", "getWorkflowRun"],
}

/** Reads again whatever shows a kind's runs, once one of them was started or stopped. */
export async function refreshRuns(client: QueryClient, kind: CancellableKind): Promise<void> {
  await Promise.all(
    [
      { _id: "getRunDay", query: { kind } },
      ...["listActiveRuns", ...shownBy[kind]].map((_id) => ({ _id })),
    ].map((key) => client.invalidateQueries({ queryKey: [key] }))
  )
}

export function isCancellable(status: string): boolean {
  return status === "queued" || status === "running" || status === "waiting"
}

/** Cancels a run that has not ended, once its dialog has said what stays of its work. */
export function CancelRunButton({
  kind,
  runId,
  name,
  compact = false,
}: {
  readonly kind: CancellableKind
  readonly runId: string
  /** The id of what runs. */
  readonly name: string
  /** A mark alone, for a run's row. */
  readonly compact?: boolean
}) {
  const messages = useDefinitionMessages().cancel
  const queryClient = useQueryClient()
  const [asking, setAsking] = useState(false)
  const cancel = useMutation({
    mutationFn: () => requests[kind](runId),
    onSuccess: () => notify.success(messages.done),
    onError: (error) => {
      const status = isSixbApiError(error) ? error.status : undefined
      notify.error(
        status === 409
          ? messages.saving
          : status === 400
            ? messages.ended
            : apiErrorMessage(error, messages.failed)
      )
    },
    onSettled: async () => {
      setAsking(false)
      await refreshRuns(queryClient, kind)
    },
  })
  const icon = cancel.isPending ? <Loader2 className="animate-spin" /> : <CircleStop />

  return (
    <>
      {compact ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={messages.label(name)}
          title={messages.confirm}
          disabled={cancel.isPending}
          onClick={() => setAsking(true)}
          className="-mr-2 text-muted-foreground hover:text-foreground"
        >
          {icon}
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={cancel.isPending}
          onClick={() => setAsking(true)}
        >
          {icon}
          {messages.confirm}
        </Button>
      )}
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.title(name)}</AlertDialogTitle>
            <AlertDialogDescription>{messages.keeps[kind]}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancel.isPending}>{messages.dismiss}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={cancel.isPending}
              onClick={(event) => {
                // Stays open until the run is cancelled, or is found to be past it.
                event.preventDefault()
                cancel.mutate()
              }}
            >
              {cancel.isPending ? <Loader2 className="animate-spin" /> : null}
              {messages.confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
