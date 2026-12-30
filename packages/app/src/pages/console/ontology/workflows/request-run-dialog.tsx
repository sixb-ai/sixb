import {
  getWorkflowQueryKey,
  getWorkflowRunQueryKey,
  listWorkflowRunsInfiniteQueryKey,
  listWorkflowRunsQueryKey,
  listWorkflowsQueryKey,
  requestWorkflowRunMutation,
} from "@sixb/client/hooks"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@sixb/ui/components"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AlertCircle, Loader2, Play } from "lucide-react"
import { type ComponentProps, type SubmitEvent, useCallback, useState } from "react"
import { useNavigate } from "react-router-dom"
import { workflowCanvasHref } from "../../../routes"
import { notify } from "../../../section-page"
import { useWorkflowMessages } from "./messages"
import {
  buildWorkflowInput,
  createInitialWorkflowInputFormValues,
  type WorkflowInputFormErrors,
  type WorkflowInputFormValues,
  workflowInputPathKey,
  WorkflowRunInputFields,
} from "./run-input-form"
import type { WorkflowDetail } from "./utils"

export function RequestWorkflowRunDialog({
  workflow,
  trigger,
}: {
  workflow: Pick<WorkflowDetail, "id" | "input">
  /** How the button that opens it looks, where it is one of several. */
  trigger?: Pick<ComponentProps<typeof Button>, "variant" | "size">
}) {
  const workflowMessages = useWorkflowMessages()
  const messages = workflowMessages.request
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState<WorkflowInputFormValues>({})
  const [fieldErrors, setFieldErrors] = useState<WorkflowInputFormErrors>({})
  const [pendingFileUploads, setPendingFileUploads] = useState<ReadonlySet<string>>(() => new Set())

  const requestRun = useMutation({
    ...requestWorkflowRunMutation(),
    onSuccess: async (response) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: listWorkflowsQueryKey() }),
        queryClient.invalidateQueries({ queryKey: listWorkflowRunsQueryKey() }),
        queryClient.invalidateQueries({ queryKey: listWorkflowRunsInfiniteQueryKey() }),
        queryClient.invalidateQueries({
          queryKey: getWorkflowQueryKey({ path: { workflowId: workflow.id } }),
        }),
        queryClient.invalidateQueries({
          queryKey: getWorkflowRunQueryKey({ path: { runId: response.runId } }),
        }),
      ])
      setOpen(false)

      // The run shown is then one an earlier request queued, not a new one.
      if (!response.created) notify.success(workflowMessages.concurrency.joined)
      navigate(workflowCanvasHref(workflow.id, response.runId))
    },
  })

  const inputFields = workflow.input ?? {}
  const inputFieldCount = Object.keys(inputFields).length
  const apiErrorMessage = errorToMessage(requestRun.error)
  const hasPendingFileUploads = pendingFileUploads.size > 0

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && hasPendingFileUploads) return

    setOpen(nextOpen)
    setValues(nextOpen ? createInitialWorkflowInputFormValues(inputFields) : {})
    setFieldErrors({})
    setPendingFileUploads(new Set())
    requestRun.reset()
  }

  const handleFileUploadPendingChange = useCallback((key: string, pending: boolean) => {
    setPendingFileUploads((current) => {
      const hasKey = current.has(key)
      if (hasKey === pending) return current

      const next = new Set(current)
      if (pending) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  function setFieldValue(path: readonly string[], value: string) {
    const key = workflowInputPathKey(path)
    setValues((current) => ({ ...current, [key]: value }))
    setFieldErrors((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (hasPendingFileUploads) return
    requestRun.reset()

    const result = buildWorkflowInput(inputFields, values)
    setFieldErrors(result.errors)
    if (Object.keys(result.errors).length > 0) return

    requestRun.mutate({
      path: { workflowId: workflow.id },
      body: { input: result.input },
    })
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button type="button" className="shrink-0" {...trigger}>
          <Play className="h-4 w-4" />
          {messages.open}
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 max-h-[min(46rem,calc(100vh-2rem))] overflow-visible sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{messages.title}</DialogTitle>
          <DialogDescription>{messages.description(workflow.id)}</DialogDescription>
        </DialogHeader>

        <form className="min-w-0 space-y-5" onSubmit={handleSubmit}>
          <section className="min-w-0 max-h-[min(32rem,calc(100vh-16rem))] space-y-3 overflow-y-auto pr-1">
            <div className="flex min-w-0 items-center justify-between gap-3">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {messages.input}
              </p>
              <span className="text-xs tabular-nums text-muted-foreground">
                {messages.fields(inputFieldCount)}
              </span>
            </div>

            <WorkflowRunInputFields
              fields={inputFields}
              values={values}
              errors={fieldErrors}
              onChange={setFieldValue}
              onFileUploadPendingChange={handleFileUploadPendingChange}
            />
          </section>

          {apiErrorMessage ? (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>{messages.failed}</AlertTitle>
              <AlertDescription>{apiErrorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={requestRun.isPending || hasPendingFileUploads}
            >
              {messages.cancel}
            </Button>
            <Button type="submit" disabled={requestRun.isPending || hasPendingFileUploads}>
              {requestRun.isPending || hasPendingFileUploads ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              {hasPendingFileUploads
                ? messages.uploading
                : requestRun.isPending
                  ? messages.requesting
                  : messages.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function errorToMessage(error: unknown): string | null {
  if (!error) return null
  if (isRecord(error) && typeof error.error === "string") return error.error
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return "Could not request workflow run."
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
