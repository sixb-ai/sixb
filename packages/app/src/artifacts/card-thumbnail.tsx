import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { type ReactNode, useMemo, useRef, useState } from "react"
import {
  deckTitle,
  documentOpening,
  fileFormat,
  previewColumns,
  useFileTable,
  usePreviewTheme,
  useWorkbookLead,
} from "./card-content"
import { VideoPicture } from "./card-preview"
import type { FileSource, ViewerFileRef } from "./file-source"
import { fileView } from "./file-view"
import type { ArtifactKindName } from "./kind-icon"
import { useNearScreen } from "./near-screen"
import { type ArtifactVersion, useFileText, versionFileSource } from "./queries"
import { useCanvasPreview } from "./renderers/canvas/renderer"
import { CanvasThumbnail } from "./renderers/canvas/thumbnail"
import { DesignedDocumentScreen, isDesignedDocument } from "./renderers/designed-document"
import { VideoPoster } from "./renderers/media"
import { PageScreen } from "./renderers/page"
import { previewFormatter } from "./renderers/sheet/format"
import { MiniChart } from "./renderers/sheet/mini-chart"
import type { SheetModel } from "./renderers/sheet/model"
import type { ArtifactThemeAttributes } from "./theme"

/** The rows a table shows, and the lines a text shows: what fits above the well's edge. */
const TABLE_ROWS = 6
const TEXT_LINES = 11

/** The largest text read for its thumbnail; a larger one shows its format. */
const MAX_TEXT_BYTES = 1024 * 1024

/** Where a thumbnail's lines of text end, in percent of its measure: a paragraph's ragged edge. */
const PARAGRAPH = [100, 92, 96, 84, 98, 70]

/**
 * An artifact at a row's size: a small page of it standing in a well, cut off by the well's edge.
 * It is drawn from the artifact itself, so a chart has its own shape and a photo is that photo. It
 * lifts when its `group`, the row's control, is hovered.
 */
export function ArtifactThumbnail({
  version,
  kind,
  loading,
}: {
  readonly version: ArtifactVersion | undefined
  readonly kind: ArtifactKindName
  readonly loading: boolean
}) {
  return (
    <Well>
      {version ? (
        <VersionThumbnail version={version} kind={kind} />
      ) : (
        <Paper>
          <Lines pulse={loading} />
        </Paper>
      )}
    </Well>
  )
}

/** A file at a row's size, as {@link ArtifactThumbnail} shows an artifact; its format, unsent. */
export function FileThumbnail({
  fileRef,
  source,
}: {
  readonly fileRef: ViewerFileRef
  readonly source: FileSource | undefined
}) {
  return (
    <Well>
      {source ? (
        <FileFace source={source} />
      ) : (
        <Paper>
          <FormatFace name={fileRef.fileName ?? ""} />
        </Paper>
      )}
    </Well>
  )
}

/** What a page stands in. It reads and draws the page once it nears the screen. */
function Well({ children }: { readonly children: ReactNode }) {
  const well = useRef<HTMLSpanElement | null>(null)
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined")
  useNearScreen(well, "400px 0px", () => setNear(true), !near)
  return (
    <span
      ref={well}
      aria-hidden="true"
      className="relative block h-12 w-14 shrink-0 overflow-hidden rounded-lg bg-foreground/[0.055] transition-colors duration-150 group-aria-pressed:bg-foreground/[0.09]"
    >
      {near ? children : null}
    </span>
  )
}

function VersionThumbnail({
  version,
  kind,
}: {
  readonly version: ArtifactVersion
  readonly kind: ArtifactKindName
}) {
  const theme = usePreviewTheme(version, kind)
  const source = versionFileSource(version, version.entry)

  if (kind === "canvas") {
    return (
      <Paper wide>
        <CanvasFace version={version} theme={theme} />
      </Paper>
    )
  }
  return (
    <span className={cn("contents", theme.className)} style={theme.style}>
      {kind === "document" ? (
        <Paper>
          {isDesignedDocument(version) ? (
            <DesignedDocumentScreen version={version} />
          ) : (
            <Titled title={documentTitle(version)} />
          )}
        </Paper>
      ) : kind === "sheet" ? (
        <Paper wide>
          <WorkbookFace version={version} />
        </Paper>
      ) : kind === "slides" ? (
        <Paper wide ground="bg-background">
          <DeckFace version={version} />
        </Paper>
      ) : kind === "page" ? (
        <Paper wide>
          <PageScreen version={version} />
        </Paper>
      ) : kind === "video" ? (
        <Paper wide>
          <Seen>
            <VideoPicture version={version} small />
          </Seen>
        </Paper>
      ) : source ? (
        <FileFace source={source} />
      ) : (
        <Paper>
          <Lines />
        </Paper>
      )}
    </span>
  )
}

/** The page itself, standing on the well's lower edge: as narrow as a letter, or `wide`. */
function Paper({
  wide = false,
  ground = "sixb-paper",
  children,
}: {
  readonly wide?: boolean
  readonly ground?: string
  readonly children: ReactNode
}) {
  return (
    <span
      className={cn(
        "absolute top-2 left-1/2 block h-12 -translate-x-1/2 overflow-hidden rounded-t-[3px] text-foreground shadow-[0_0_0_0.5px_rgb(0_0_0/0.12),0_2px_6px_rgb(0_0_0/0.1)] transition-transform duration-[220ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] group-hover:-translate-y-[3px] motion-reduce:transition-none motion-reduce:group-hover:translate-y-0 dark:shadow-[0_0_0_0.5px_rgb(255_255_255/0.1),0_2px_6px_rgb(0_0_0/0.3)]",
        wide ? "w-11" : "w-9",
        ground
      )}
    >
      {children}
    </span>
  )
}

/** The part of a page the well shows, for what sits in the middle of it. */
function Seen({ children }: { readonly children: ReactNode }) {
  return <span className="absolute inset-x-0 top-0 block h-10 overflow-hidden">{children}</span>
}

/** A document's own title, as publishing read it, so its row does not fetch the document. */
function documentTitle(version: ArtifactVersion): string {
  const headings = version.outline.kind === "document" ? version.outline.headings : []
  return headings.find((heading) => heading.depth === 1)?.text ?? version.title
}

function Titled({ title }: { readonly title: string }) {
  return (
    <span className="flex flex-col gap-[3px] px-[4.5px] pt-[5px]">
      <span className="line-clamp-3 font-serif text-[4.6px] leading-[1.12] font-bold tracking-[-0.01em]">
        {title}
      </span>
      <TextLines widths={PARAGRAPH} />
    </span>
  )
}

/** Lines alone: a page not read yet, while it `pulse`s, or one that did not load. */
function Lines({ pulse = false }: { readonly pulse?: boolean }) {
  return (
    <span className={cn("block px-[4.5px] pt-[6px]", pulse && "animate-pulse")}>
      <TextLines widths={PARAGRAPH} />
    </span>
  )
}

function TextLines({ widths }: { readonly widths: readonly number[] }) {
  return (
    <span className="flex flex-col gap-[2px]">
      {widths.map((width, index) => (
        <span key={index} className="h-px bg-foreground/30" style={{ width: `${width}%` }} />
      ))}
    </span>
  )
}

/** A deck's first slide, from the title publishing read of it. */
function DeckFace({ version }: { readonly version: ArtifactVersion }) {
  return (
    <span className="flex h-10 flex-col justify-center gap-[3px] px-[5px] pb-1">
      <span className="line-clamp-3 text-[5.2px] leading-[1.12] font-semibold tracking-[-0.01em]">
        {deckTitle(version)}
      </span>
      <span className="h-[1.5px] w-3/5 rounded-full bg-foreground/25" />
    </span>
  )
}

/** A canvas on the app's ground: its theme is its boards'. */
function CanvasFace({
  version,
  theme,
}: {
  readonly version: ArtifactVersion
  readonly theme: ArtifactThemeAttributes
}) {
  const { canvas, pictures } = useCanvasPreview(version)
  if (!canvas) return <Lines pulse={canvas === undefined} />
  return (
    <Seen>
      <CanvasThumbnail canvas={canvas} pictures={pictures} theme={theme} weight={4} />
    </Seen>
  )
}

/** A workbook's first chart, or its first sheet's first rows. */
function WorkbookFace({ version }: { readonly version: ArtifactVersion }) {
  const { chart, model, loading } = useWorkbookLead(version)
  if (!model) return <Lines pulse={loading} />
  if (!chart) return <TableFace model={model} />
  return (
    <span className="absolute inset-x-[5px] top-[6px] flex h-7 justify-center">
      <MiniChart chart={chart} model={model} legend={false} />
    </span>
  )
}

/** A table's first rows: each value a mark as long as it is written, numbers to the right. */
function TableFace({ model }: { readonly model: SheetModel }) {
  const locale = useLocale()
  const columns = useMemo(
    () =>
      previewColumns(model).flatMap((index) => {
        const column = model.columns[index]
        if (!column) return []
        const format = previewFormatter(column, locale)
        const values = model.rows
          .slice(0, TABLE_ROWS)
          .map((row) => format(row[index] ?? "").text.length)
        return [{ numeric: column.numeric, cells: [column.name.length, ...values] }]
      }),
    [model, locale]
  )
  return (
    <span className="absolute inset-0 flex">
      <span className="absolute inset-x-0 top-0 h-[6px] bg-foreground/[0.08]" />
      {columns.map((column, position) => (
        <span key={position} className="relative flex min-w-0 flex-1 flex-col px-[2.5px]">
          {column.cells.map((length, row) => (
            <span
              key={row}
              className={cn("flex h-[6px] shrink-0 items-center", column.numeric && "justify-end")}
            >
              <span
                className={cn("h-px", row === 0 ? "bg-foreground/50" : "bg-foreground/30")}
                style={{ width: `${Math.min(100, length * 9)}%` }}
              />
            </span>
          ))}
        </span>
      ))}
    </span>
  )
}

function FileFace({ source }: { readonly source: FileSource }) {
  const view = fileView(source.fileRef)
  if (view === "image") {
    return (
      <Paper wide>
        <img
          src={source.inlineUrl}
          alt=""
          decoding="async"
          className="block h-10 w-full object-cover"
        />
      </Paper>
    )
  }
  if (view === "video") {
    return (
      <Paper wide>
        <Seen>
          <VideoPoster source={source} fallback={<FormatFace name={source.name} />} small />
        </Seen>
      </Paper>
    )
  }
  if (view === "csv" || view === "tsv") {
    return (
      <Paper wide>
        <FileTableFace source={source} kind={view} />
      </Paper>
    )
  }
  return (
    <Paper>
      {view === "markdown" || view === "text" ? (
        <TextFace source={source} markdown={view === "markdown"} />
      ) : (
        <FormatFace name={source.name} />
      )}
    </Paper>
  )
}

function FileTableFace({
  source,
  kind,
}: {
  readonly source: FileSource
  readonly kind: "csv" | "tsv"
}) {
  const { model, loading } = useFileTable(source, kind, MAX_TEXT_BYTES)
  if (model) return <TableFace model={model} />
  return loading ? <Lines pulse /> : <FormatFace name={source.name} />
}

/** A text's first lines, each as long and as far in as it is written, or a Markdown text's title. */
function TextFace({
  source,
  markdown,
}: {
  readonly source: FileSource
  readonly markdown: boolean
}) {
  const { text, loading } = useFileText(source, MAX_TEXT_BYTES)
  const title = useMemo(
    () => (markdown && text !== undefined ? documentOpening(text).title : undefined),
    [markdown, text]
  )
  if (text === undefined) return loading ? <Lines pulse /> : <FormatFace name={source.name} />
  if (title) return <Titled title={title} />
  return (
    <span className="flex flex-col gap-[2px] px-[4.5px] pt-[6px]">
      {text
        .split("\n", TEXT_LINES)
        .map((line) => ({
          indent: Math.min(40, (line.length - line.trimStart().length) * 4),
          width: Math.min(100, line.trim().length * 3),
        }))
        .map(({ indent, width }, index) => (
          <span
            key={index}
            className="h-px shrink-0 bg-foreground/30"
            style={{ marginLeft: `${indent}%`, width: `${Math.min(width, 100 - indent)}%` }}
          />
        ))}
    </span>
  )
}

/** A file that does not show in place: a page with its format on it. */
function FormatFace({ name }: { readonly name: string }) {
  const format = fileFormat(name)
  return (
    <span className="sixb-paper absolute inset-0 block">
      <span className="block px-[4.5px] pt-[6px]">
        <TextLines widths={[100, 92, 60]} />
      </span>
      {format ? (
        <span
          className={cn(
            "absolute top-[23px] left-[4px] rounded-[2.5px] px-[3px] py-[2px] text-[7.5px] leading-none font-semibold tracking-wide text-white uppercase",
            format.className
          )}
        >
          {format.text}
        </span>
      ) : null}
    </span>
  )
}
