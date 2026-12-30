import { ActionRunFailedError, type ListActionsResponse } from "@sixb/client"
import {
  listActionRunsOptions,
  listActionsOptions,
  listObjectsInfiniteOptions,
  useActionRunMutation,
} from "@sixb/client/hooks"
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Combobox,
  type ComboboxOption,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { AlertCircle, Loader2, Play, SquareActivity } from "lucide-react"
import { type SyntheticEvent, useCallback, useMemo, useRef, useState } from "react"
import { useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { useSectionOpen } from "../../../sections/sections"
import { actionRunHref } from "../../routes"
import { notify, SectionPage } from "../../section-page"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, PANEL_RUNS, pollRuns } from "../definitions/definition-panel"
import { useDefinitionMessages } from "../definitions/messages"
import { useRunDay } from "../definitions/run-day"
import { useRunFigures } from "../definitions/run-figures"
import { useActionMessages } from "./action-messages"
import { ACTION_RUNS_HREF, ActionRuns } from "./action-runs"
import { ActionParamNullControl } from "./components/action-param-null-control"
import { ArtifactPicker } from "./components/artifact-picker"
import {
  FileRefUploadField,
  parseFileRefFormValue,
  stringifyFileRefFormValue,
} from "./components/file-ref-upload-field"
import { GroupField } from "./components/group-picker"
import { UserPicker } from "./components/user-picker"
import { useAppBranch, WritebackNotice } from "./components/writeback-notice"
import {
  type ActionParamFormValue,
  type ActionParamFormValues,
  type ActionRequestPayload,
  buildActionParams,
  describeActionParamInput,
} from "./lib/action-params"
import { humanizeIdentifier } from "./lib/labels"

type ActionCatalogItem = ListActionsResponse[number]

/** The action whose form is open, in the address. */
const REQUEST_PARAM = "request"

/**
 * Console › Actions: every action and how its day went, each opening its form; and every action
 * run (`?view=runs`), to find one that failed and open it.
 */
export function ConsoleActionsPage() {
  const messages = useActionMessages()
  const [params, setParams] = useSearchParams()
  if (params.get("view") !== "runs") return <ActionList />

  return (
    <SectionPage
      section="console"
      page="actions"
      title={messages.runsTitle}
      back={{ href: "/console/actions", label: messages.title }}
      width="wide"
    >
      <ActionRuns
        actionId={params.get("action")}
        status={params.get("status")}
        onFilter={(changes) =>
          setParams(
            (current) => {
              for (const [name, value] of Object.entries(changes)) {
                if (value) current.set(name, value)
                else current.delete(name)
              }
              return current
            },
            { replace: true }
          )
        }
      />
    </SectionPage>
  )
}

function ActionList() {
  const messages = useActionMessages()
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const day = useRunDay("action")
  const figures = useRunFigures(day)
  const { data, error } = useQuery({ ...listActionsOptions(), retry: false })

  const items = data?.map(({ id, folder, description, objectTypeId }): DefinitionItem => ({
    id,
    folder,
    keywords: [humanizeIdentifier(id), description ?? "", objectTypeId ?? "global"],
    ...figures.of(id, day.byId.get(id)?.latest ?? null),
    // Only its day is known, not whether it ran before.
    never: "",
  }))

  const requested = data?.find((action) => action.id === params.get(REQUEST_PARAM))
  // The form keeps its action while it closes.
  const shown = useRef(requested)
  if (requested) shown.current = requested

  return (
    <DefinitionList
      page="actions"
      kind="action"
      title={messages.title}
      columns={figures.columns}
      items={items}
      error={error}
      day={day}
      runsHref={ACTION_RUNS_HREF}
      empty={{
        icon: SquareActivity,
        title: messages.emptyTitle,
        description: messages.emptyDescription,
      }}
      panel={(id) => <ActionPanel action={data?.find((action) => action.id === id)} />}
    >
      {shown.current ? (
        <ActionRequestDialog
          key={shown.current.id}
          action={shown.current}
          open={requested !== undefined}
          onClose={() =>
            setParams(
              (current) => {
                current.delete(REQUEST_PARAM)
                return current
              },
              // The panel under the form still closes by going back.
              { replace: true, state: location.state }
            )
          }
        />
      ) : null}
    </DefinitionList>
  )
}

function ActionPanel({ action }: { action: ActionCatalogItem | undefined }) {
  const [, setParams] = useSearchParams()
  const location = useLocation()
  const { allRuns } = useDefinitionMessages()
  const messages = useActionMessages()
  const actionId = action?.id ?? ""
  const runs = useQuery({
    ...listActionRunsOptions({ query: { actionId, limit: PANEL_RUNS, order: "desc" } }),
    enabled: action !== undefined,
    retry: false,
    refetchInterval: pollRuns,
  })
  if (!action) return null

  const request = () =>
    setParams(
      (current) => {
        current.set(REQUEST_PARAM, action.id)
        return current
      },
      { replace: true, state: location.state }
    )
  return (
    <DefinitionPanel
      open={{
        label: allRuns,
        href: `${ACTION_RUNS_HREF}&action=${encodeURIComponent(action.id)}`,
      }}
      action={
        <Button type="button" variant="outline" size="sm" onClick={request}>
          <Play />
          {messages.request}
        </Button>
      }
      facts={[
        ...(action.description ? [{ label: messages.description, value: action.description }] : []),
        { label: messages.objectType, value: action.objectTypeId ?? messages.noObjectType },
      ]}
      runs={runs}
      runHref={actionRunHref}
      logs="action"
    />
  )
}

function ActionRequestDialog({
  action,
  open,
  onClose,
}: {
  action: ActionCatalogItem
  open: boolean
  onClose: () => void
}) {
  const navigate = useNavigate()
  const runsOpen = useSectionOpen("console")
  const [values, setValues] = useState<ActionParamFormValues>({})
  const [subjectPrimaryId, setSubjectPrimaryId] = useState("")
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [pendingFileUploads, setPendingFileUploads] = useState<ReadonlySet<string>>(() => new Set())
  // On a branch, the writeback is simulated: the form says so.
  const branch = useAppBranch()
  const simulatesWriteback = branch !== null && action.phases.writeback
  const requestAction = useActionRunMutation({
    invalidateOnCommit: true,
    onSuccess: (run) => {
      close()
      // The run's page is in the Console; without it, the list shows the outcome.
      if (runsOpen) navigate(actionRunHref(run.id))
      else notify.success(`${humanizeIdentifier(action.id)} ran.`)
    },
  })

  const apiErrorMessage = errorToMessage(requestAction.error)
  const hasPendingFileUploads = pendingFileUploads.size > 0
  const subject =
    action.objectTypeId && subjectPrimaryId
      ? { kind: "object" as const, objectTypeId: action.objectTypeId, primaryId: subjectPrimaryId }
      : undefined

  function handleSubjectPrimaryIdChange(value: string) {
    setSubjectPrimaryId(value)
    setFieldErrors(({ __subject: _subject, ...rest }) => rest)
    requestAction.reset()
  }

  function handleParamChange(paramId: string, value: ActionParamFormValue) {
    setValues((current) => ({ ...current, [paramId]: value }))
    setFieldErrors(({ [paramId]: _param, ...rest }) => rest)
    requestAction.reset()
  }

  function close() {
    if (hasPendingFileUploads) return

    onClose()
    setValues({})
    setFieldErrors({})
    setPendingFileUploads(new Set())
    requestAction.reset()
    setSubjectPrimaryId("")
  }

  const handleFileUploadPendingChange = useCallback((paramId: string, pending: boolean) => {
    setPendingFileUploads((current) => {
      const hasParam = current.has(paramId)
      if (hasParam === pending) return current

      const next = new Set(current)
      if (pending) next.add(paramId)
      else next.delete(paramId)
      return next
    })
  }, [])

  function buildRequestPayload(options: { updateErrors: boolean }): ActionRequestPayload | null {
    const paramsResult = buildActionParams(action, values)
    const errors = { ...paramsResult.errors }
    if (action.objectTypeId && !subject) {
      errors.__subject = "Target object id is required."
    }
    if (options.updateErrors) {
      setFieldErrors(errors)
    }
    if (Object.keys(errors).length > 0) {
      return null
    }
    return {
      path: { actionId: action.id },
      body: {
        ...(subject ? { subject } : {}),
        params: paramsResult.params,
      },
    }
  }

  function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault()
    if (hasPendingFileUploads) return
    requestAction.reset()
    const payload = buildRequestPayload({ updateErrors: true })
    if (!payload) return
    requestAction.mutate(payload)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent className="max-h-[min(48rem,calc(100vh-2rem))] sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Request action</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{action.id}</span>
          </DialogDescription>
        </DialogHeader>

        <form className="space-y-5" onSubmit={handleSubmit}>
          {/* p-1 insets the fields so focus rings (drawn outside the input) aren't
              clipped by the scroll container's overflow. The writeback notice below them takes
              room of its own. */}
          <section
            className={cn(
              "space-y-4 overflow-y-auto p-1",
              simulatesWriteback
                ? "max-h-[min(33rem,calc(100vh-23rem))]"
                : "max-h-[min(33rem,calc(100vh-17rem))]"
            )}
          >
            {action.objectTypeId ? (
              <div className="space-y-1.5">
                <Label htmlFor={`action-${action.id}-subject`} className="text-xs">
                  Target {action.objectTypeId}
                </Label>
                <ObjectRefField
                  objectTypeId={action.objectTypeId}
                  value={subjectPrimaryId}
                  onChange={handleSubjectPrimaryIdChange}
                  fieldId={`action-${action.id}-subject`}
                />
                {fieldErrors.__subject ? (
                  <p className="text-xs text-destructive">{fieldErrors.__subject}</p>
                ) : null}
              </div>
            ) : null}

            <ActionParamFields
              action={action}
              values={values}
              errors={fieldErrors}
              pendingFileUploads={pendingFileUploads}
              onChange={handleParamChange}
              onFileUploadPendingChange={handleFileUploadPendingChange}
            />
          </section>

          {simulatesWriteback ? <WritebackNotice branch={branch} /> : null}

          {apiErrorMessage ? (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>
                {isActionRejection(requestAction.error)
                  ? "Action rejected"
                  : "Action request failed"}
              </AlertTitle>
              <AlertDescription>{apiErrorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={close}
              disabled={requestAction.isPending || hasPendingFileUploads}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={requestAction.isPending || hasPendingFileUploads}>
              {requestAction.isPending || hasPendingFileUploads ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : null}
              {hasPendingFileUploads
                ? "Uploading..."
                : requestAction.isPending
                  ? "Running action..."
                  : "Request action"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function ActionParamFields({
  action,
  values,
  errors,
  pendingFileUploads,
  onChange,
  onFileUploadPendingChange,
}: {
  action: ActionCatalogItem
  values: ActionParamFormValues
  errors: Record<string, string>
  pendingFileUploads: ReadonlySet<string>
  onChange: (paramId: string, value: ActionParamFormValue) => void
  onFileUploadPendingChange?: (paramId: string, pending: boolean) => void
}) {
  if (action.params.length === 0) {
    return <p className="text-sm text-muted-foreground">This action does not require params.</p>
  }

  return (
    <div className="space-y-3">
      {action.params.map((param) => {
        const input = describeActionParamInput(param.schema)
        const formValue = values[param.id]
        const isNull = formValue === null
        const value = typeof formValue === "string" ? formValue : ""
        const fieldId = `action-${action.id}-${param.id}`
        const fieldDisabled = isNull
        const fieldRequired = Boolean(param.required && !isNull)

        return (
          <div key={param.id} className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <Label htmlFor={fieldId} className="text-xs">
                {param.id}
              </Label>
              {param.required ? (
                <Badge variant="outline" className="h-4 px-1 py-0 text-[8px] uppercase">
                  Required
                </Badge>
              ) : null}
              {param.nullable ? (
                <ActionParamNullControl
                  paramName={param.id}
                  isNull={isNull}
                  disabled={pendingFileUploads.has(param.id)}
                  onNullChange={(nextIsNull) => onChange(param.id, nextIsNull ? null : "")}
                />
              ) : null}
            </div>
            {param.description ? (
              <p className="text-[11px] text-muted-foreground">{param.description}</p>
            ) : null}

            {input.kind === "objectRef" ? (
              <ObjectRefField
                objectTypeId={input.objectTypeId}
                value={value}
                onChange={(next) => onChange(param.id, next)}
                fieldId={fieldId}
                disabled={fieldDisabled}
              />
            ) : input.kind === "fileRef" ? (
              <FileRefUploadField
                key={`${param.id}:${isNull ? "null" : "value"}`}
                id={fieldId}
                value={parseFileRefFormValue(value)}
                onChange={(fileRef) =>
                  onChange(param.id, fileRef ? stringifyFileRefFormValue(fileRef) : "")
                }
                errorId={errors[param.id] ? `${fieldId}-error` : undefined}
                logicalPathPrefix={`actions/${action.id}/${param.id}`}
                disabled={fieldDisabled}
                onPendingChange={(pending) => onFileUploadPendingChange?.(param.id, pending)}
              />
            ) : input.kind === "enum" ? (
              <Select
                value={value}
                onValueChange={(next) => onChange(param.id, next)}
                required={fieldRequired}
                disabled={fieldDisabled}
              >
                <SelectTrigger id={fieldId} className="w-full">
                  <SelectValue placeholder="Select..." />
                </SelectTrigger>
                <SelectContent>
                  {input.values.map((option) => (
                    <SelectItem key={String(option)} value={String(option)}>
                      {String(option)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : input.kind === "boolean" ? (
              <Select
                value={value}
                onValueChange={(next) => onChange(param.id, next)}
                required={fieldRequired}
                disabled={fieldDisabled}
              >
                <SelectTrigger id={fieldId} className="w-full">
                  <SelectValue placeholder="Select..." />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">true</SelectItem>
                  <SelectItem value="false">false</SelectItem>
                </SelectContent>
              </Select>
            ) : input.kind === "json" ? (
              <Textarea
                id={fieldId}
                value={value}
                onChange={(event) => onChange(param.id, event.target.value)}
                required={fieldRequired}
                disabled={fieldDisabled}
                placeholder='{"objectTypeId":"Customer","primaryId":"cus_1"}'
                className="min-h-24 font-mono text-xs"
              />
            ) : input.kind === "artifactRef" ? (
              <ArtifactPicker
                id={fieldId}
                value={value}
                onChange={(artifactId) => onChange(param.id, artifactId)}
                required={fieldRequired}
                disabled={fieldDisabled}
                aria-describedby={errors[param.id] ? `${fieldId}-error` : undefined}
              />
            ) : input.kind === "groupRef" || input.kind === "groupRefs" ? (
              <GroupField
                many={input.kind === "groupRefs"}
                aria-label={param.name}
                id={fieldId}
                value={value}
                onChange={(groups) => onChange(param.id, groups)}
                required={fieldRequired}
                disabled={fieldDisabled}
                aria-describedby={errors[param.id] ? `${fieldId}-error` : undefined}
              />
            ) : input.kind === "userRef" ? (
              <UserPicker
                id={fieldId}
                value={value}
                onChange={(userId) => onChange(param.id, userId)}
                required={fieldRequired}
                disabled={fieldDisabled}
                aria-describedby={errors[param.id] ? `${fieldId}-error` : undefined}
              />
            ) : (
              <Input
                id={fieldId}
                type={input.kind === "number" ? "number" : "text"}
                value={value}
                onChange={(event) => onChange(param.id, event.target.value)}
                required={fieldRequired}
                disabled={fieldDisabled}
              />
            )}

            {errors[param.id] ? (
              <p id={`${fieldId}-error`} className="text-xs text-destructive">
                {errors[param.id]}
              </p>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function ObjectRefField({
  objectTypeId,
  value,
  onChange,
  fieldId,
  disabled,
}: {
  objectTypeId: string
  value: string
  onChange: (value: string) => void
  fieldId: string
  disabled?: boolean
}) {
  const objectsQuery = useInfiniteQuery(
    listObjectsInfiniteOptions({
      query: { objectTypeId, limit: "50", orderBy: "primaryId", order: "asc" },
    })
  )

  const options = useMemo<ComboboxOption[]>(
    () =>
      (objectsQuery.data?.pages ?? []).flatMap((page) =>
        page.objects.map((object) => {
          const hasName = Boolean(object.name) && object.name !== object.primaryId
          return {
            value: object.primaryId,
            label: hasName ? object.name : object.primaryId,
            description: hasName ? object.primaryId : undefined,
          }
        })
      ),
    [objectsQuery.data]
  )

  if (objectsQuery.isError) {
    return (
      <Input
        id={fieldId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={`${objectTypeId} id`}
        disabled={disabled}
      />
    )
  }

  const isEmpty = !objectsQuery.isLoading && options.length === 0

  return (
    <Combobox
      id={fieldId}
      value={value}
      options={options}
      onValueChange={onChange}
      disabled={disabled || isEmpty}
      placeholder={
        objectsQuery.isLoading
          ? "Loading..."
          : isEmpty
            ? `No ${objectTypeId} found`
            : `Select ${objectTypeId}...`
      }
      searchPlaceholder={`Search ${objectTypeId}...`}
      emptyLabel={`No matching ${objectTypeId} found.`}
      hasMore={objectsQuery.hasNextPage}
      loadingMore={objectsQuery.isFetchingNextPage}
      onLoadMore={() => {
        void objectsQuery.fetchNextPage()
      }}
    />
  )
}

/** A validator declined the request, with a message written for the requester. */
function isActionRejection(error: unknown): boolean {
  return error instanceof ActionRunFailedError && error.error?.code === "action.rejected"
}

function errorToMessage(error: unknown): string | null {
  if (!error) return null
  if (isRecord(error) && typeof error.error === "string") return error.error
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  return "Could not request action."
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
