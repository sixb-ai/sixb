import {
  getWorkflowOptions,
  getWorkflowQueryKey,
  getWorkflowRunQueryKey,
  listWorkflowInterventionsOptions,
  listWorkflowInterventionsQueryKey,
  listWorkflowRunsInfiniteQueryKey,
  listWorkflowRunsQueryKey,
  listWorkflowsQueryKey,
  submitWorkflowInterventionMutation,
} from "@sixb/client/hooks"
import { Alert, AlertDescription, AlertTitle, Button } from "@sixb/ui/components"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertCircle, Check, Loader2, Send, UserCheck, X } from "lucide-react"
import { type SubmitEvent, useCallback, useEffect, useState } from "react"
import { isUnrecorded, useFormat } from "../../../section-ui"
import { ValueTree } from "../../../values"
import { useWorkflowMessages } from "./messages"
import {
  buildWorkflowInput,
  createInitialWorkflowInputFormValues,
  type WorkflowInputFormErrors,
  type WorkflowInputFormValues,
  WorkflowRunInputFields,
  workflowInputPathKey,
} from "./run-input-form"
import type { WorkflowRunNode } from "./utils"

const emptyFields: Readonly<Record<string, unknown>> = {}

/**
 * A review a run waits on: what it asks someone to look at, then the answer. A review with one
 * yes-or-no answer is two buttons, Approve and Reject; any other is a form.
 */
export function WorkflowInterventionPanel({ node }: { node: WorkflowRunNode }) {
  const messages = useWorkflowMessages().review
  const format = useFormat()
  const queryClient = useQueryClient()
  const [values, setValues] = useState<WorkflowInputFormValues>({})
  const [fieldErrors, setFieldErrors] = useState<WorkflowInputFormErrors>({})
  const [answered, setAnswered] = useState(false)
  const [initializedInterventionId, setInitializedInterventionId] = useState<string | null>(null)
  const [pendingFileUploads, setPendingFileUploads] = useState<ReadonlySet<string>>(() => new Set())

  const interventionQueryOptions = {
    query: {
      nodeRunId: node.id,
      status: "pending" as const,
      limit: "1",
      order: "desc" as const,
    },
  }
  const interventionsQuery = useQuery({
    ...listWorkflowInterventionsOptions(interventionQueryOptions),
  })
  const workflowQuery = useQuery(getWorkflowOptions({ path: { workflowId: node.workflowId } }))
  const intervention = interventionsQuery.data?.interventions[0]
  const workflowNode = workflowQuery.data?.nodes.find(
    (candidate) =>
      candidate.type === "intervention" &&
      candidate.id === node.nodeId &&
      candidate.key === node.nodeKey &&
      candidate.id === intervention?.nodeId
  )
  const responseFields = workflowNode?.type === "intervention" ? workflowNode.response : emptyFields
  const schemaReady = Boolean(workflowNode)
  const yesOrNo = singleBooleanField(responseFields)
  const apiErrorMessage = errorToMessage(interventionsQuery.error ?? workflowQuery.error)
  const hasPendingFileUploads = pendingFileUploads.size > 0

  // An answer or a refusal that ended the run: the page reads the run, and the review, again.
  const refreshRun = () =>
    Promise.all([
      queryClient.invalidateQueries({
        queryKey: listWorkflowInterventionsQueryKey(interventionQueryOptions),
      }),
      queryClient.invalidateQueries({ queryKey: listWorkflowInterventionsQueryKey() }),
      queryClient.invalidateQueries({
        queryKey: getWorkflowRunQueryKey({ path: { runId: node.workflowRunId } }),
      }),
      queryClient.invalidateQueries({ queryKey: listWorkflowRunsQueryKey() }),
      queryClient.invalidateQueries({ queryKey: listWorkflowRunsInfiniteQueryKey() }),
      queryClient.invalidateQueries({
        queryKey: getWorkflowQueryKey({ path: { workflowId: node.workflowId } }),
      }),
      queryClient.invalidateQueries({ queryKey: listWorkflowsQueryKey() }),
    ])

  const submitResponse = useMutation({
    ...submitWorkflowInterventionMutation(),
    async onSuccess() {
      setAnswered(true)
      await refreshRun()
    },
    // A deploy moved a node the run had started: the API ended the run instead of taking the
    // answer, and the run's page says why.
    async onError(error) {
      if (isDefinitionChange(error)) await refreshRun()
    },
  })

  useEffect(() => {
    if (!intervention || !schemaReady || initializedInterventionId === intervention.id) return

    setValues(createInitialWorkflowInputFormValues(responseFields, intervention.defaultResponse))
    setFieldErrors({})
    setAnswered(false)
    setPendingFileUploads(new Set())
    submitResponse.reset()
    setInitializedInterventionId(intervention.id)
  }, [initializedInterventionId, intervention, responseFields, schemaReady, submitResponse.reset])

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

  function submit(response: ReturnType<typeof buildWorkflowInput>["input"]) {
    if (!intervention) return
    submitResponse.reset()
    submitResponse.mutate({ path: { interventionId: intervention.id }, body: { response } })
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!intervention || !schemaReady || hasPendingFileUploads) return

    const result = buildWorkflowInput(responseFields, values)
    setFieldErrors(result.errors)
    if (Object.keys(result.errors).length > 0) return

    submit(result.input)
  }

  const loading = interventionsQuery.isLoading || (Boolean(intervention) && workflowQuery.isLoading)
  const canSubmit =
    intervention?.status === "pending" &&
    schemaReady &&
    !submitResponse.isPending &&
    !hasPendingFileUploads &&
    !interventionsQuery.isError

  return (
    <section
      id="review"
      aria-label={messages.title}
      className="rounded-xl border border-violet-500/30 bg-card p-4"
    >
      <div className="mb-3 flex min-w-0 items-start gap-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-300">
          <UserCheck aria-hidden className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          {/* The description is what the reviewer is asked: it wraps, whole, on any screen. */}
          {workflowNode?.type === "intervention" && workflowNode.description ? (
            <h3 className="text-sm font-medium text-pretty break-words">
              {workflowNode.description}
            </h3>
          ) : (
            <h3 className="truncate text-sm font-medium">{messages.title}</h3>
          )}
          {intervention ? (
            <p className="text-xs text-muted-foreground">
              {messages.requested(format.relative(intervention.requestedAt))}
            </p>
          ) : null}
        </div>
      </div>

      {loading ? (
        <p className="text-sm text-muted-foreground">{messages.loading}</p>
      ) : isUnrecorded(interventionsQuery.error) ? (
        // Not destructive: nothing failed. The runtime has no storage for reviews.
        <Alert>
          <UserCheck className="h-4 w-4" />
          <AlertTitle>{messages.unrecordedTitle}</AlertTitle>
          <AlertDescription>{messages.unrecorded}</AlertDescription>
        </Alert>
      ) : apiErrorMessage ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{messages.unavailable}</AlertTitle>
          <AlertDescription>{apiErrorMessage}</AlertDescription>
        </Alert>
      ) : answered ? (
        <p className="text-sm text-muted-foreground">{messages.answered}</p>
      ) : !intervention ? (
        <p className="text-sm text-muted-foreground">{messages.none}</p>
      ) : !schemaReady ? (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{messages.unavailable}</AlertTitle>
          <AlertDescription>{messages.changed}</AlertDescription>
        </Alert>
      ) : (
        <div className="flex flex-col gap-4">
          {Object.keys(intervention.input).length > 0 ? (
            <div className="rounded-lg border border-border/60 bg-background/40 px-3 py-2">
              <p className="mb-1 text-xs font-medium text-muted-foreground">{messages.toReview}</p>
              <ValueTree value={intervention.input} emptyLabel="" />
            </div>
          ) : null}

          {submitResponse.isError ? (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>{messages.failed}</AlertTitle>
              <AlertDescription>
                {errorToMessage(submitResponse.error) ?? messages.failed}
              </AlertDescription>
            </Alert>
          ) : null}

          {yesOrNo ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={!canSubmit}
                onClick={() => submit({ [yesOrNo]: true })}
              >
                {submitResponse.isPending ? <Loader2 className="animate-spin" /> : <Check />}
                {messages.approve}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!canSubmit}
                onClick={() => submit({ [yesOrNo]: false })}
              >
                <X />
                {messages.reject}
              </Button>
            </div>
          ) : (
            <form className="space-y-4" onSubmit={handleSubmit}>
              <WorkflowRunInputFields
                fields={responseFields}
                values={values}
                errors={fieldErrors}
                emptyLabel={messages.noFields}
                onChange={setFieldValue}
                onFileUploadPendingChange={handleFileUploadPendingChange}
              />
              <div className="flex justify-end">
                <Button type="submit" disabled={!canSubmit}>
                  {submitResponse.isPending || hasPendingFileUploads ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  {hasPendingFileUploads
                    ? messages.uploading
                    : submitResponse.isPending
                      ? messages.sending
                      : messages.send}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </section>
  )
}

/** The one field of a yes-or-no review, which two buttons answer; null for any other. */
function singleBooleanField(fields: Readonly<Record<string, unknown>>): string | null {
  const entries = Object.entries(fields)
  if (entries.length !== 1) return null

  const [name, field] = entries[0] ?? []
  const schema = isRecord(field) && "schema" in field ? field.schema : field
  return schema === "boolean" && typeof name === "string" ? name : null
}

function errorToMessage(error: unknown): string | null {
  if (!error) return null
  if (isRecord(error) && typeof error.error === "string") return error.error
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return null
}

function isDefinitionChange(error: unknown): boolean {
  return isRecord(error) && error.code === "workflow.definition_changed"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
