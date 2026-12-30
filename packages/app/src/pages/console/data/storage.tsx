import type { GetLakeHealthResponse } from "@sixb/client"
import { getLakeHealthOptions } from "@sixb/client/hooks"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Database, HardDrive, Inbox, TriangleAlert } from "lucide-react"
import { Fragment, type ReactNode, useState } from "react"
import { Link, useNavigate } from "react-router-dom"
import { datasetHref } from "../../routes"
import { SectionPage } from "../../section-page"
import {
  Facts,
  MetaDot,
  Panel,
  PanelEmpty,
  Pill,
  SkeletonText,
  useFormat,
  useLoadFailure,
  useNumbers,
} from "../../section-ui"
import { useDataMessages } from "./messages"

type Cleanup = GetLakeHealthResponse["cleanup"]
type DatasetStorage = GetLakeHealthResponse["datasets"][number]

/** Changes that waited this long mean no flush writes them: the line turns amber. */
const STALLED_AFTER_MS = 10 * 60_000

/**
 * Console › Datasets as what each one takes in the lake, largest first, and whether the lake cleans
 * up after itself. `views` switches back to the tables.
 */
export function DatasetsStorage({ views }: { readonly views: ReactNode }) {
  const messages = useDataMessages()
  const query = useQuery({ ...getLakeHealthOptions(), retry: false })
  const failure = useLoadFailure(query.error)
  const health = query.data

  return (
    <SectionPage
      section="console"
      page="datasets"
      width="wide"
      title={messages.datasets.title}
      actions={views}
      meta={
        query.isPending ? (
          <SkeletonText className="w-72" />
        ) : health?.available ? (
          <CleanupLine cleanup={health.cleanup} />
        ) : undefined
      }
    >
      {query.isPending ? (
        <StorageTable datasets={null} />
      ) : !health ? (
        <Panel>
          <PanelEmpty
            tone="error"
            icon={HardDrive}
            title={failure.title}
            description={failure.description}
          />
        </Panel>
      ) : !health.available ? (
        <Panel>
          <PanelEmpty
            icon={HardDrive}
            title={messages.storage.unavailableTitle}
            description={messages.storage.unavailableDescription}
          />
        </Panel>
      ) : (
        <div className="flex flex-col gap-5">
          <CleanupProblem cleanup={health.cleanup} />
          {health.datasets.length === 0 ? (
            <Panel>
              <PanelEmpty
                icon={Database}
                title={messages.datasets.emptyTitle}
                description={messages.datasets.emptyDescription}
              />
            </Panel>
          ) : (
            <StorageTable datasets={health.datasets} />
          )}
        </div>
      )}
    </SectionPage>
  )
}

/** What the lake cleans up and when, from what durable state says rather than from the settings. */
function CleanupLine({ cleanup }: { readonly cleanup: Cleanup }) {
  const messages = useDataMessages().storage
  const format = useFormat()
  const settings = [
    messages.interval(format.duration(cleanup.cleanupEvery)),
    messages.keepVersionsFor(format.duration(cleanup.keepVersionsFor)),
    messages.deleteFilesAfter(format.duration(cleanup.deleteFilesAfter)),
  ]
  const facts =
    cleanup.state === "off" || cleanup.state === "idle"
      ? [messages.quiet[cleanup.state]]
      : cleanup.state === "cleaning"
        ? [messages.cleaning, ...settings]
        : [
            cleanup.lastRunAt === null
              ? messages.neverCleaned
              : messages.cleaned(format.relative(cleanup.lastRunAt)),
            ...settings,
          ]

  return (
    <span className="flex flex-wrap items-center gap-x-1.5 max-md:flex-col max-md:items-start">
      {facts.map((fact, index) => (
        <Fragment key={fact}>
          {index > 0 ? (
            <span className="max-md:hidden">
              <MetaDot />
            </span>
          ) : null}
          <span>{fact}</span>
        </Fragment>
      ))}
    </span>
  )
}

/** Why replaced versions pile up, and what is missing, when cleanup is on but does not happen. */
function CleanupProblem({ cleanup }: { readonly cleanup: Cleanup }) {
  const messages = useDataMessages().storage
  const format = useFormat()
  const { state } = cleanup
  if (state !== "not-requested" && state !== "no-worker" && state !== "failing") return null
  const problem = messages.problems[state]

  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-2.5 rounded-xl px-4 py-3 text-[0.8125rem] leading-5",
        state === "failing"
          ? "bg-destructive/10 text-red-800 dark:text-red-200"
          : "bg-amber-500/10 text-amber-800 dark:text-amber-200"
      )}
    >
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div>
        <p className="font-medium">{problem.title}</p>
        <p>{problem.note}</p>
        {cleanup.lastRequestedAt ? (
          <p className="mt-0.5 opacity-80">
            {messages.lastRequested(format.relative(cleanup.lastRequestedAt))}
          </p>
        ) : null}
      </div>
    </div>
  )
}

const COLUMNS = ["dataset", "rows", "files", "snapshots", "size"] as const
type Column = (typeof COLUMNS)[number]

/** What a column sorts by. A dataset nobody wrote takes nothing, so it comes last. */
function figureOf(dataset: DatasetStorage, column: Exclude<Column, "dataset">): number {
  if (!dataset.materialized) return -1
  const values = {
    rows: dataset.rowCount,
    files: dataset.dataFiles,
    snapshots: dataset.retainedSnapshots,
    size: dataset.dataBytes,
  }
  return values[column]
}

const SKELETON_ROWS = ["w-44", "w-32", "w-52", "w-40", "w-36", "w-48", "w-28", "w-40"]

/** Every dataset with what it takes, `null` while they load. */
function StorageTable({ datasets }: { readonly datasets: readonly DatasetStorage[] | null }) {
  const messages = useDataMessages()
  const [sort, setSort] = useState<{ readonly column: Column; readonly descending: boolean }>({
    column: "size",
    descending: true,
  })
  const largest = Math.max(1, ...(datasets ?? []).map((dataset) => dataset.dataBytes))
  const { column, descending } = sort
  const sorted = [...(datasets ?? [])].sort((a, b) => {
    const byName = a.datasetId.localeCompare(b.datasetId)
    if (column === "dataset") return descending ? -byName : byName
    const byValue = figureOf(a, column) - figureOf(b, column)
    return (descending ? -byValue : byValue) || byName
  })

  return (
    // One table for the eye and for a screen reader; a phone keeps the name and the size, and
    // moves the rest under the name.
    <table className="w-full table-fixed border-collapse text-sm">
      <colgroup>
        <col />
        <col className="w-28 max-md:hidden" />
        <col className="w-20 max-md:hidden" />
        <col className="w-28 max-md:hidden" />
        <col className="w-24 md:w-56" />
      </colgroup>
      <thead className="max-md:sr-only">
        <tr>
          {COLUMNS.map((id) => (
            <th
              key={id}
              scope="col"
              aria-sort={column === id ? (descending ? "descending" : "ascending") : undefined}
              className="pb-2 font-normal"
            >
              <button
                type="button"
                onClick={() =>
                  setSort({
                    column: id,
                    // The most of something first, but names from A.
                    descending: column === id ? !descending : id !== "dataset",
                  })
                }
                className={cn(
                  "flex w-full items-center gap-1 rounded text-xs transition-colors hover:text-foreground",
                  id !== "dataset" && "justify-end",
                  column === id ? "font-medium text-foreground" : "text-muted-foreground"
                )}
              >
                {messages.storage.columns[id]}
                {column !== id ? null : descending ? (
                  <ArrowDown aria-hidden className="size-3" />
                ) : (
                  <ArrowUp aria-hidden className="size-3" />
                )}
              </button>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {datasets === null
          ? SKELETON_ROWS.map((width, index) => (
              <tr key={index} aria-hidden>
                <td colSpan={5} className="h-[30px] max-md:h-14">
                  <SkeletonText className={width} />
                </td>
              </tr>
            ))
          : sorted.map((dataset) => (
              <DatasetRow key={dataset.datasetId} dataset={dataset} largest={largest} />
            ))}
      </tbody>
    </table>
  )
}

function DatasetRow({
  dataset,
  largest,
}: {
  readonly dataset: DatasetStorage
  /** The most bytes any dataset takes, which its bar measures against. */
  readonly largest: number
}) {
  const messages = useDataMessages()
  const numbers = useNumbers()
  const navigate = useNavigate()
  const href = datasetHref(dataset.datasetId)
  const written = dataset.materialized
  const figureClass =
    "py-[5px] text-right align-top text-[0.8125rem] leading-5 text-muted-foreground tabular-nums max-md:hidden"

  return (
    // The name is the link; the rest of the row opens the same page for a mouse.
    <tr
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a")) return
        navigate(href)
      }}
      className="group cursor-pointer max-md:border-t max-md:border-border/60"
    >
      <td className="min-w-0 py-[5px] pr-4 align-top max-md:py-2.5">
        <Link to={href} className="block truncate leading-5 font-medium group-hover:underline">
          {dataset.datasetId}
        </Link>
        {written ? (
          <p className="text-[0.8125rem] leading-5 text-muted-foreground tabular-nums md:hidden">
            {messages.common.rows(dataset.rowCount, numbers.count(dataset.rowCount))}
            {" · "}
            {messages.storage.files(dataset.dataFiles, numbers.count(dataset.dataFiles))}
          </p>
        ) : null}
        <DatasetNotes dataset={dataset} />
      </td>
      <td className={figureClass}>{written ? numbers.count(dataset.rowCount) : null}</td>
      <td className={figureClass}>{written ? numbers.count(dataset.dataFiles) : null}</td>
      <td className={figureClass}>{written ? numbers.count(dataset.retainedSnapshots) : null}</td>
      <td className="py-[5px] pl-6 align-top max-md:py-2.5">
        {written ? (
          <div className="flex h-5 items-center gap-4">
            <span
              aria-hidden
              className="flex h-[5px] flex-1 justify-end overflow-hidden rounded-full max-md:hidden"
            >
              <span
                className="rounded-full bg-foreground/30"
                style={{ width: `max(2px, ${(dataset.dataBytes / largest) * 100}%)` }}
              />
            </span>
            <span className="w-14 shrink-0 text-right text-[0.8125rem] tabular-nums max-md:w-full">
              {numbers.bytes(dataset.dataBytes)}
            </span>
          </div>
        ) : (
          <div className="flex justify-end">
            <Pill tone="muted">{messages.storage.notWritten}</Pill>
          </div>
        )}
      </td>
    </tr>
  )
}

/** What needs someone: the lake's warnings, and ingested changes that wait or were refused. */
function DatasetNotes({ dataset }: { readonly dataset: DatasetStorage }) {
  return (
    <>
      {dataset.ingest ? <IngestWaiting waiting={dataset.ingest} /> : null}
      {dataset.warnings.map((warning) => (
        <p
          key={warning.code}
          className="mt-0.5 flex items-start gap-1.5 text-[0.8125rem] leading-5 text-amber-700 dark:text-amber-400"
        >
          <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{warning.message}</span>
        </p>
      ))}
    </>
  )
}

/** Ingested changes no flush has written yet, and how long the oldest has waited. */
function IngestWaiting({ waiting }: { readonly waiting: NonNullable<DatasetStorage["ingest"]> }) {
  const messages = useDataMessages().storage
  const numbers = useNumbers()
  const format = useFormat()
  const { oldestReceivedAt, pendingChanges, rejectedDeliveries } = waiting
  const stalled =
    oldestReceivedAt !== null && Date.now() - Date.parse(oldestReceivedAt) >= STALLED_AFTER_MS
  const needsAttention = stalled || rejectedDeliveries > 0

  return (
    <p
      className={cn(
        "mt-0.5 flex items-start gap-1.5 text-[0.8125rem] leading-5",
        needsAttention ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"
      )}
    >
      <Inbox aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {oldestReceivedAt === null ? null : (
          <>
            <span className="tabular-nums">
              {messages.waiting(pendingChanges, numbers.count(pendingChanges))}
            </span>
            {" · "}
            <span>{messages.oldest(format.relative(oldestReceivedAt))}</span>
          </>
        )}
        {oldestReceivedAt !== null && rejectedDeliveries > 0 ? " · " : null}
        {rejectedDeliveries > 0 ? (
          <span className="tabular-nums">
            {messages.rejected(rejectedDeliveries, numbers.count(rejectedDeliveries))}
          </span>
        ) : null}
      </span>
    </p>
  )
}

/**
 * How the lake stores one dataset, for its Details: its files and history, leaving out what is at
 * zero. Nothing where the lake does not say.
 */
export function DatasetStorageFacts({ datasetId }: { readonly datasetId: string }) {
  const messages = useDataMessages().storage
  const numbers = useNumbers()
  const health = useQuery({ ...getLakeHealthOptions(), retry: false }).data
  const dataset = health?.datasets.find((candidate) => candidate.datasetId === datasetId)
  if (!dataset || (!dataset.materialized && !dataset.ingest)) return null

  const { columns, facts } = messages
  const files = messages.files(dataset.dataFiles, numbers.count(dataset.dataFiles))
  const count = (value: number, label: string) =>
    value > 0 ? [{ label, value: numbers.count(value) }] : []
  const items = dataset.materialized
    ? [
        { label: columns.size, value: numbers.bytes(dataset.dataBytes) },
        {
          label: columns.files,
          value:
            dataset.smallDataFiles > 0
              ? `${files} (${messages.smallFiles(dataset.smallDataFiles, numbers.count(dataset.smallDataFiles))})`
              : files,
        },
        ...count(dataset.deleteFiles, facts.deleteFiles),
        ...count(dataset.inlinedRows, facts.inlinedRows),
        { label: columns.snapshots, value: numbers.count(dataset.retainedSnapshots) },
        ...(dataset.partitionBy.length > 0
          ? [{ label: facts.partitionedBy, value: dataset.partitionBy.join(", ") }]
          : []),
      ]
    : []

  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em]">
        {messages.title}
      </h3>
      {items.length > 0 ? (
        <Panel>
          <Facts items={items} />
        </Panel>
      ) : null}
      <DatasetNotes dataset={dataset} />
    </section>
  )
}
