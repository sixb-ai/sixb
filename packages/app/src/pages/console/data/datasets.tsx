import type { ListDatasetsResponse } from "@sixb/client"
import {
  getDatasetOptions,
  listDatasetRowsOptions,
  listDatasetsOptions,
  listDatasetVersionsOptions,
  listPipelineRunsOptions,
  listSyncRunsOptions,
} from "@sixb/client/hooks"
import { fileNameFor, type FileRef, isFileRef } from "@sixb/core/blob-storage"
import {
  Button,
  DataTable,
  type DataTableColumn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { keepPreviousData, useQuery } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, Columns3, Database, Info, Search } from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import { Link, useParams, useSearchParams } from "react-router-dom"
import { folderBack } from "../../folders"
import { datasetHref, pipelineHref, projectionHref, syncHref } from "../../routes"
import { DetailFallback, SectionWorkspace, WorkspaceHeader } from "../../section-page"
import {
  apiErrorMessage,
  CopyButton,
  Facts,
  humanize,
  IconTile,
  MetaDot,
  PageTabs,
  Panel,
  PanelEmpty,
  useFormat,
  useNumbers,
} from "../../section-ui"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, PANEL_RUNS, pollRuns } from "../definitions/definition-panel"
import { useDefinitionMessages } from "../definitions/messages"
import { mergedRunDay, useRunDay } from "../definitions/run-day"
import { MetaSkeleton, SkeletonBlock } from "../skeletons"
import { useDatasetLiveUpdates, usePipelineLiveUpdates, useSyncLiveUpdates } from "./live-updates"
import { useDataMessages } from "./messages"
import { DatasetProducerLabel, DatasetVersionInputs } from "./producer"
import { SchemaPanel } from "./schema"
import { WhereItSits } from "./source-strip"
import { DatasetsStorage, DatasetStorageFacts } from "./storage"

const pageSize = 100
const numericTypes = new Set(["int64", "float64", "decimal"])

type Row = Record<string, unknown>

/** Console › Datasets: the project's versioned tables, or what they take (`?view=storage`). */
export function ConsoleDatasetsPage() {
  const messages = useDataMessages().datasets
  const [params, setParams] = useSearchParams()
  const view = params.get("view") === "storage" ? "storage" : "tables"
  const views = (
    <PageTabs
      variant="segmented"
      className="mt-0 self-center"
      label={messages.views.label}
      tabs={[
        { id: "tables", label: messages.views.tables },
        { id: "storage", label: messages.views.storage },
      ]}
      value={view}
      onChange={(next) => setParams(next === "storage" ? { view: next } : {})}
    />
  )
  return view === "storage" ? <DatasetsStorage views={views} /> : <DatasetTables views={views} />
}

function DatasetTables({ views }: { readonly views: ReactNode }) {
  const messages = useDataMessages()
  const numbers = useNumbers()
  // A dataset's day is that of the syncs and pipelines that write it.
  useDatasetLiveUpdates()
  useSyncLiveUpdates()
  usePipelineLiveUpdates()
  const syncs = useRunDay("sync")
  const pipelines = useRunDay("pipeline")
  const { data, error } = useQuery({ ...listDatasetsOptions(), retry: false })
  const day = useMemo(
    () =>
      mergedRunDay(
        [syncs, pipelines],
        (data ?? []).map(({ id, syncIds, targetPipelineIds }) => ({
          id,
          days: [
            ...syncIds.map((syncId) => syncs.byId.get(syncId)),
            ...targetPipelineIds.map((pipelineId) => pipelines.byId.get(pipelineId)),
          ],
        }))
      ),
    [data, syncs, pipelines]
  )
  const items = data?.map((dataset): DefinitionItem => {
    const { id, folder, schema, latestVersion, syncIds, targetPipelineIds } = dataset
    const writers: readonly DatasetWriter[] = [
      ...syncIds.map((syncId) => ({ kind: "sync" as const, id: syncId })),
      ...targetPipelineIds.map((pipelineId) => ({ kind: "pipeline" as const, id: pipelineId })),
    ]
    // Where one of several fails, its runs are what says why.
    const failing = writers.find(
      (writer) => (writer.kind === "sync" ? syncs : pipelines).byId.get(writer.id)?.failing
    )
    const rows = latestVersion?.rowCount
    return {
      id,
      folder,
      failing: day.byId.get(id)?.failing !== undefined,
      figures: [numbers.count(schema.columns.length), numbers.count(rows)],
      brief: latestVersion
        ? messages.common.rows(rows ?? 0, numbers.count(rows))
        : messages.datasets.declared,
      panel: <DatasetPanel dataset={dataset} writer={failing ?? writers[0]} />,
    }
  })

  return (
    <DefinitionList
      page="datasets"
      kind="dataset"
      title={messages.datasets.title}
      columns={[messages.datasets.columnsMenu, messages.storage.columns.rows]}
      items={items}
      error={error}
      day={day}
      views={views}
      empty={{
        icon: Database,
        title: messages.datasets.emptyTitle,
        description: messages.datasets.emptyDescription,
      }}
    />
  )
}

/** A sync or a pipeline that writes a dataset. */
interface DatasetWriter {
  readonly kind: "sync" | "pipeline"
  readonly id: string
}

function DatasetPanel({
  dataset,
  writer,
}: {
  readonly dataset: ListDatasetsResponse[number]
  /** Whose runs it shows. */
  readonly writer: DatasetWriter | undefined
}) {
  const messages = useDataMessages()
  const { open } = useDefinitionMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const syncId = writer?.kind === "sync" ? writer.id : undefined
  const pipelineId = writer?.kind === "pipeline" ? writer.id : undefined
  const shown = { retry: false, refetchInterval: pollRuns }
  const syncRuns = useQuery({
    ...listSyncRunsOptions({ query: { syncId, limit: PANEL_RUNS, order: "desc" } }),
    enabled: syncId !== undefined,
    ...shown,
  })
  const pipelineRuns = useQuery({
    ...listPipelineRunsOptions({ query: { pipelineId, limit: PANEL_RUNS, order: "desc" } }),
    enabled: pipelineId !== undefined,
    ...shown,
  })

  const { latestVersion } = dataset
  return (
    <DefinitionPanel
      open={{ label: open.dataset, href: datasetHref(dataset.id) }}
      facts={[
        ...(dataset.description
          ? [{ label: messages.common.description, value: dataset.description }]
          : []),
        {
          label: messages.storage.columns.rows,
          value: latestVersion ? numbers.count(latestVersion.rowCount) : messages.datasets.declared,
        },
        {
          label: messages.datasets.columnsMenu,
          value: numbers.count(dataset.schema.columns.length),
        },
        ...(latestVersion
          ? [{ label: messages.datasets.written, value: format.relative(latestVersion.createdAt) }]
          : []),
      ]}
      runs={syncId ? syncRuns : pipelineId ? pipelineRuns : undefined}
      runHref={pipelineId ? (runId) => pipelineHref(pipelineId, runId) : undefined}
      logs={syncId ? "sync" : "pipeline"}
    >
      <WhereItSits kind="dataset" id={dataset.id} writerId={writer?.id} inPanel />
    </DefinitionPanel>
  )
}

/** One dataset: its rows at any version, where it comes from and what reads it. */
export function ConsoleDatasetPage() {
  const datasetId = useParams().datasetId ?? ""
  // Paging, filter and hidden columns belong to one dataset; a new one starts clean.
  return <DatasetDetail key={datasetId} datasetId={datasetId} />
}

function DatasetDetail({ datasetId }: { readonly datasetId: string }) {
  const messages = useDataMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const [searchParams, setSearchParams] = useSearchParams()
  const versionParam = searchParams.get("version") ?? undefined
  const [offset, setOffset] = useState(0)
  const [filter, setFilter] = useState("")
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set())
  const [cell, setCell] = useState<CellDetail | null>(null)
  useDatasetLiveUpdates({ datasetId })

  const datasetQuery = useQuery({ ...getDatasetOptions({ path: { datasetId } }), retry: false })
  const versionsQuery = useQuery({
    ...listDatasetVersionsOptions({ path: { datasetId } }),
    retry: false,
  })
  const hasVersion = Boolean(datasetQuery.data?.latestVersion)
  const rowsQuery = useQuery({
    ...listDatasetRowsOptions({
      path: { datasetId },
      query: { versionId: versionParam, limit: String(pageSize), offset: String(offset) },
    }),
    enabled: hasVersion,
    retry: false,
    placeholderData: keepPreviousData,
  })

  const dataset = datasetQuery.data
  const page = rowsQuery.data
  const schemaColumns = useMemo(
    () => page?.version.schema.columns ?? dataset?.schema.columns ?? [],
    [page, dataset]
  )
  const columnTypes = useMemo(
    () => new Map(schemaColumns.map((column) => [column.name, column.type])),
    [schemaColumns]
  )
  const allColumns = useMemo(() => datasetColumnNames(schemaColumns, page), [page, schemaColumns])
  const visibleColumns = useMemo(
    () => allColumns.filter((column) => !hidden.has(column)),
    [allColumns, hidden]
  )
  const redactions = page?.redactions
  const hiddenLabel = messages.datasets.hidden

  const gridColumns = useMemo(
    () => datasetGridColumns(visibleColumns, columnTypes, redactions, hiddenLabel),
    [visibleColumns, columnTypes, redactions, hiddenLabel]
  )

  const allRows = useMemo(() => page?.rows ?? [], [page])
  // A row keeps its number in the version while the filter hides the rows around it.
  const rowNumbers = useMemo(
    () => new Map(allRows.map((row, index) => [row, offset + index + 1])),
    [allRows, offset]
  )
  const query = filter.trim().toLowerCase()
  const rows = query
    ? allRows.filter((row) =>
        visibleColumns.some((column) => formatCell(row[column]).toLowerCase().includes(query))
      )
    : allRows

  const back = folderBack(
    { href: "/console/datasets", label: messages.datasets.title },
    dataset?.folder
  )

  if (!dataset) {
    return (
      <DetailFallback
        section="console"
        page="datasets"
        back={back}
        name={datasetId}
        id={datasetId}
        icon={Database}
        error={datasetQuery.error}
        workspace={
          <>
            <WorkspaceHeader
              back={back}
              icon={<IconTile icon={Database} />}
              title={<span className="font-mono">{datasetId}</span>}
              meta={<MetaSkeleton pill={false} />}
              actions={
                <>
                  <SkeletonBlock className="h-8 w-36 sm:w-44" />
                  <SkeletonBlock className="h-8 w-8 sm:w-20" />
                </>
              }
            />
            <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3 md:px-4">
              <SkeletonBlock className="h-8 w-full max-w-72" />
              <SkeletonBlock className="ml-auto h-8 w-8 sm:w-24" />
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <DataTable columns={[]} data={[]} isLoading />
            </div>
            <footer className="h-10 shrink-0 border-t border-border" />
          </>
        }
      />
    )
  }

  const listed = versionsQuery.data?.versions ?? []
  // A link may name a version older than the list reaches; it still gets its entry in the picker.
  const versions =
    page &&
    versionParam === page.version.versionId &&
    !listed.some((v) => v.versionId === versionParam)
      ? [...listed, page.version]
      : listed
  const shownVersion = page?.version ?? null
  const latestVersionId = dataset.latestVersion?.versionId
  const total = page?.total
  const lastRow = offset + allRows.length

  const selectVersion = (versionId: string) => {
    setOffset(0)
    setSearchParams(
      (params) => {
        if (versionId === "latest") params.delete("version")
        else params.set("version", versionId)
        return params
      },
      { replace: true }
    )
  }

  // A pipeline's target is the dataset it writes; a dataset it reads is one of its sources.
  const writtenBy = [
    ...dataset.syncIds.map((id) => ({ id, href: syncHref(id) })),
    ...dataset.targetPipelineIds.map((id) => ({ id, href: pipelineHref(id) })),
  ]
  const readBy = [
    ...dataset.sourcePipelineIds.map((id) => ({ id, href: pipelineHref(id) })),
    ...dataset.projectionIds.map((id) => ({ id, href: projectionHref(id) })),
  ]
  const facts = [
    ...(dataset.description
      ? [{ label: messages.common.description, value: dataset.description }]
      : []),
    {
      label: messages.datasets.writtenBy,
      value: <LinkList items={writtenBy} empty={messages.datasets.nobody} />,
    },
    {
      label: messages.datasets.readBy,
      value: <LinkList items={readBy} empty={messages.datasets.nobody} />,
    },
    ...(shownVersion
      ? [
          {
            label: messages.datasets.version,
            value: (
              <span className="flex flex-col">
                <span className="font-mono text-xs break-all">{shownVersion.versionId}</span>
                <span className="text-muted-foreground">
                  {messages.common.modes[shownVersion.mode]} ·{" "}
                  {format.dateTime(shownVersion.createdAt)}
                </span>
              </span>
            ),
          },
        ]
      : []),
    // What wrote the shown version and what it read, as far as this person may see them.
    ...(shownVersion?.producer
      ? [
          {
            label: messages.datasets.producedBy,
            value: <DatasetProducerLabel producer={shownVersion.producer} />,
          },
        ]
      : []),
    ...(shownVersion?.inputs?.length
      ? [
          {
            label: messages.datasets.computedFrom,
            value: <DatasetVersionInputs inputs={shownVersion.inputs} />,
          },
        ]
      : []),
    ...(shownVersion?.sizeBytes !== undefined
      ? [{ label: messages.datasets.size, value: numbers.bytes(shownVersion.sizeBytes) }]
      : []),
  ]
  const rowCount = shownVersion?.rowCount ?? dataset.latestVersion?.rowCount

  return (
    <SectionWorkspace section="console" page="datasets">
      <WorkspaceHeader
        back={back}
        icon={<IconTile icon={Database} />}
        title={<span className="font-mono">{dataset.id}</span>}
        meta={
          <>
            {rowCount !== undefined ? (
              <>
                <span className="tabular-nums">
                  {messages.common.rows(rowCount, numbers.count(rowCount))}
                </span>
                <MetaDot />
              </>
            ) : null}
            <span>{messages.common.columns(dataset.schema.columns.length)}</span>
            {shownVersion ? (
              <>
                <MetaDot />
                <span className="truncate">
                  {messages.datasets.updated(format.relative(shownVersion.createdAt))}
                </span>
              </>
            ) : null}
          </>
        }
        actions={
          <>
            {versions.length > 0 ? (
              <Select value={versionParam ?? "latest"} onValueChange={selectVersion}>
                <SelectTrigger
                  size="sm"
                  className="w-36 text-xs sm:w-44"
                  aria-label={messages.datasets.version}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" align="end" className="max-w-80">
                  <SelectItem value="latest" className="text-xs">
                    {messages.datasets.latest}
                  </SelectItem>
                  {versions.map((version) => (
                    <SelectItem
                      key={version.versionId}
                      value={version.versionId}
                      className="text-xs"
                    >
                      <span className="font-mono">{version.versionId.slice(0, 12)}</span>
                      <span className="text-muted-foreground">
                        {version.versionId === latestVersionId
                          ? messages.datasets.latest
                          : format.relative(version.createdAt)}
                        {" · "}
                        {messages.common.modes[version.mode]}
                        {version.rowCount !== undefined
                          ? ` · ${messages.common.rows(version.rowCount, numbers.count(version.rowCount))}`
                          : null}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            <Sheet>
              <SheetTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="text-muted-foreground">
                  <Info />
                  <span className="hidden sm:inline">{messages.common.details}</span>
                </Button>
              </SheetTrigger>
              <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-md">
                <SheetHeader className="border-b border-border">
                  <SheetTitle className="font-mono text-sm">{dataset.id}</SheetTitle>
                  <SheetDescription>{messages.common.details}</SheetDescription>
                </SheetHeader>
                <div className="flex flex-col gap-8 p-4">
                  <Panel>
                    <Facts items={facts} />
                  </Panel>
                  <WhereItSits kind="dataset" id={dataset.id} />
                  <DatasetStorageFacts datasetId={dataset.id} />
                  <SchemaPanel dataset={dataset} />
                </div>
              </SheetContent>
            </Sheet>
          </>
        }
      />

      {!hasVersion ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <PanelEmpty
            icon={Database}
            title={messages.datasets.noVersionsTitle}
            description={messages.datasets.noVersionsDescription}
          />
        </div>
      ) : (
        <>
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3 md:px-4">
            <div className="relative w-full max-w-72">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder={messages.datasets.filter}
                className="h-8 pl-8 text-xs"
              />
            </div>
            {query ? (
              <span className="hidden text-xs whitespace-nowrap text-muted-foreground tabular-nums sm:inline">
                {messages.datasets.filtered(
                  numbers.count(rows.length),
                  numbers.count(allRows.length)
                )}
              </span>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="sm" className="ml-auto text-xs">
                  <Columns3 />
                  <span className="hidden sm:inline">
                    {hidden.size > 0
                      ? messages.datasets.columnsShown(visibleColumns.length, allColumns.length)
                      : messages.datasets.columnsMenu}
                  </span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-80 w-60 overflow-y-auto">
                <DropdownMenuLabel>{messages.datasets.columnsMenu}</DropdownMenuLabel>
                {hidden.size > 0 ? (
                  <DropdownMenuItem onSelect={() => setHidden(new Set())}>
                    {messages.datasets.showAllColumns}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                {allColumns.map((column) => (
                  <DropdownMenuCheckboxItem
                    key={column}
                    checked={!hidden.has(column)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) =>
                      setHidden((current) => {
                        const next = new Set(current)
                        if (checked) next.delete(column)
                        // One column always stays.
                        else if (allColumns.length - next.size > 1) next.add(column)
                        return next
                      })
                    }
                    className="font-mono text-xs"
                  >
                    {column}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            {rowsQuery.isError ? (
              <PanelEmpty
                tone="error"
                icon={Database}
                title={messages.datasets.rowsUnavailable}
                description={apiErrorMessage(rowsQuery.error, messages.common.loadFailed)}
              />
            ) : (
              <DataTable
                columns={gridColumns}
                data={rows}
                showRowIndex
                rowNumber={(row) => rowNumbers.get(row) ?? 0}
                isLoading={rowsQuery.isPending}
                empty={
                  <PanelEmpty
                    icon={Database}
                    title={messages.datasets.noRowsTitle}
                    description={
                      query && allRows.length > 0
                        ? messages.datasets.noRowsMatch
                        : messages.datasets.noRowsDescription
                    }
                  />
                }
                onCellClick={({ columnId, value, row }) =>
                  redactions?.[columnId]
                    ? undefined
                    : setCell({
                        column: columnId,
                        rowNumber: rowNumbers.get(row) ?? 0,
                        value,
                        file:
                          columnTypes.get(columnId) === "fileRef" && isFileRef(value)
                            ? value
                            : null,
                      })
                }
              />
            )}
          </div>

          <footer className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-border px-3 md:px-4">
            <span className="text-xs text-muted-foreground tabular-nums">
              {allRows.length === 0
                ? null
                : total !== undefined
                  ? messages.datasets.range(
                      numbers.count(offset + 1),
                      numbers.count(lastRow),
                      numbers.count(total)
                    )
                  : messages.datasets.rangeOpen(numbers.count(offset + 1), numbers.count(lastRow))}
            </span>
            <div className="flex items-center">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={messages.datasets.previous}
                disabled={offset === 0 || rowsQuery.isFetching}
                onClick={() => setOffset((current) => Math.max(0, current - pageSize))}
              >
                <ChevronLeft />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={messages.datasets.next}
                disabled={!page?.hasMore || rowsQuery.isFetching}
                onClick={() => setOffset((current) => current + pageSize)}
              >
                <ChevronRight />
              </Button>
            </div>
          </footer>
        </>
      )}

      <CellDialog cell={cell} onClose={() => setCell(null)} />
    </SectionWorkspace>
  )
}

/**
 * The grid's columns, in schema order. Rows leave out the columns this person may not see and name
 * them in `redactions`; those keep their place, marked hidden, so nothing silently goes missing.
 */
export function datasetColumnNames(
  schema: readonly { readonly name: string }[],
  page?: {
    readonly columns: readonly string[]
    readonly redactions?: Readonly<Record<string, unknown>>
  }
): string[] {
  const names = schema.map((column) => column.name)
  if (!page) return names
  const read = new Set(page.columns)
  return names.filter((name) => read.has(name) || page.redactions?.[name] !== undefined)
}

/** Grid columns for a dataset's rows: typed headers, numbers to the right, withheld ones marked. */
export function datasetGridColumns(
  names: readonly string[],
  types: ReadonlyMap<string, string>,
  redactions: Readonly<Record<string, unknown>> | undefined,
  hiddenLabel: string
): DataTableColumn<Row>[] {
  return names.map((name) => {
    const type = types.get(name) ?? ""
    const redacted = Boolean(redactions?.[name])
    return {
      id: name,
      header: name,
      typeLabel: redacted ? `${type} · ${hiddenLabel}` : type,
      accessor: (row) => row[name],
      align: numericTypes.has(type) ? "right" : "left",
      size: columnWidth(type),
      cell: (value) => (
        <DatasetCell type={type} value={value} hiddenLabel={redacted ? hiddenLabel : null} />
      ),
    }
  })
}

/**
 * One grid cell. A value is a file only in a column declared `fileRef`: a `json` column holding a
 * record shaped like one holds a record.
 */
export function DatasetCell({
  type,
  value,
  hiddenLabel,
}: {
  readonly type: string
  readonly value: unknown
  /** Set when the column is withheld from this person. */
  readonly hiddenLabel: string | null
}) {
  if (hiddenLabel !== null) {
    return <span className="block truncate text-muted-foreground/60 italic">{hiddenLabel}</span>
  }
  const file = type === "fileRef" && isFileRef(value) ? value : null
  const text = file ? fileNameFor(file) : formatCell(value)
  return (
    <span
      title={text}
      className={cn(
        "block truncate font-mono",
        value === null || value === undefined
          ? "text-muted-foreground/50 italic"
          : "text-foreground"
      )}
    >
      {text}
    </span>
  )
}

function LinkList({
  items,
  empty,
}: {
  readonly items: readonly { readonly id: string; readonly href: string }[]
  readonly empty: string
}) {
  if (items.length === 0) return <span className="text-muted-foreground">{empty}</span>
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1">
      {items.map((item) => (
        <Link key={item.href} to={item.href} className="hover:underline">
          {humanize(item.id)}
        </Link>
      ))}
    </span>
  )
}

interface CellDetail {
  readonly column: string
  readonly rowNumber: number
  readonly value: unknown
  readonly file: FileRef | null
}

// Dataset rows are raw lake data, not grant-scoped objects, so a file cell shows what the file is
// and never links to its content: blob reads go through the object file route, which checks grants.
function CellDialog({
  cell,
  onClose,
}: {
  readonly cell: CellDetail | null
  readonly onClose: () => void
}) {
  const messages = useDataMessages().datasets
  const numbers = useNumbers()
  const text = cell ? prettyValue(cell.value) : ""
  const file = cell?.file ?? null
  const fileFacts: readonly { readonly label: string; readonly value: ReactNode }[] = file
    ? [
        { label: messages.fileName, value: fileNameFor(file) },
        ...(file.mediaType ? [{ label: messages.mediaType, value: file.mediaType }] : []),
        { label: messages.size, value: numbers.bytes(file.sizeBytes) },
      ]
    : []

  return (
    <Dialog open={cell !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="gap-4 sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm">{cell?.column}</DialogTitle>
          <DialogDescription>
            {cell ? messages.row(numbers.count(cell.rowNumber)) : null}
          </DialogDescription>
        </DialogHeader>
        {file ? (
          <div className="overflow-hidden rounded-lg border border-border">
            <Facts items={fileFacts} />
          </div>
        ) : (
          <pre className="max-h-[55dvh] overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
            {text}
          </pre>
        )}
        <div className="flex justify-end">
          <CopyButton value={text} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function columnWidth(type: string): number {
  switch (type) {
    case "boolean":
      return 110
    case "int64":
    case "float64":
    case "decimal":
      return 140
    case "date":
      return 150
    case "timestamp":
      return 200
    case "json":
    case "fileRef":
      return 280
    default:
      return 220
  }
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function prettyValue(value: unknown): string {
  if (value === undefined) return "undefined"
  if (value === null) return "null"
  if (typeof value === "object") return JSON.stringify(value, null, 2)
  return String(value)
}
