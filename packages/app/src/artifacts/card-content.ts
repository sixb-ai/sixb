import { type CsvTable, parseCsv, type WorkbookChart } from "@sixb/core/artifacts"
import { useMemo } from "react"
import { fileExtension } from "./card-details"
import type { FileSource } from "./file-source"
import type { ArtifactKindName } from "./kind-icon"
import { type ArtifactVersion, useArtifactTheme, useFileText } from "./queries"
import { fileSheetModel, type SheetModel } from "./renderers/sheet/model"
import { useSheetModel, useWorkbook } from "./renderers/sheet/workbook"
import { type ArtifactThemeAttributes, artifactThemeAttributes } from "./theme"

// What a card's preview and a row's thumbnail each draw at their own size.

/**
 * How much of a text a preview reads: a table's first rows, a document's opening, or a text's
 * first lines. The file itself is fetched whole, so a chart, which draws every row, reads it all.
 */
const EXCERPT_CHARACTERS = 2_000
const PREVIEW_COLUMNS = 3
/**
 * The artifact's own theme, so a dark or branded document looks small the way it opens. A file
 * artifact named `theme.json` is that file, not a theme.
 */
export function usePreviewTheme(
  version: ArtifactVersion,
  kind: ArtifactKindName
): ArtifactThemeAttributes {
  const theme = useArtifactTheme(version)
  return artifactThemeAttributes(kind === "file" ? null : theme)
}

/** A workbook by what it leads with: its first chart and that chart's sheet, else its first sheet. */
export function useWorkbookLead(version: ArtifactVersion): {
  readonly workbook: ReturnType<typeof useWorkbook>["workbook"]
  readonly chart: WorkbookChart | undefined
  /** The whole sheet, as the viewer reads it: a chart draws every row. */
  readonly model: SheetModel | null
  readonly loading: boolean
} {
  const { workbook, loading: reading } = useWorkbook(version)
  const chart = workbook?.charts[0]
  const sheets = workbook?.sheets
  const sheet = sheets?.find((entry) => entry.name === chart?.sheet) ?? sheets?.[0]
  const { model, loading } = useSheetModel(version, sheet)
  return { workbook, chart, model, loading: reading || loading }
}

/** A table file's first rows; null for one too large to read, or that did not load. */
export function useFileTable(
  source: FileSource,
  kind: "csv" | "tsv",
  maxBytes?: number
): { readonly model: SheetModel | null; readonly loading: boolean } {
  const { text, loading } = useFileText(source, maxBytes)
  const model = useMemo(() => {
    const table = text === undefined ? null : tableStart(text, kind)
    return table ? fileSheetModel(source.name, table) : null
  }, [text, kind, source.name])
  return { model, loading }
}

/** A deck's title, as publishing read it from the first slide that has one. */
export function deckTitle({ outline, title }: ArtifactVersion): string {
  const slides = outline.kind === "slides" ? outline.slides : []
  return slides.find((slide) => slide.title)?.title ?? title
}

/**
 * The columns a preview shows, in the sheet's order: the first, which usually names each row,
 * then numbers, which read at a glance where text would be cut off, then whatever is left.
 */
export function previewColumns(model: SheetModel): number[] {
  const rest = model.columns.map((_, index) => index).slice(1)
  const numeric = rest.filter((index) => model.columns[index]?.numeric)
  const others = rest.filter((index) => !model.columns[index]?.numeric)
  const chosen = [...(model.columns.length > 0 ? [0] : []), ...numeric, ...others]
  return chosen.slice(0, PREVIEW_COLUMNS).sort((a, b) => a - b)
}

/**
 * A Markdown text's opening as its document page sets it: the first `#` heading is the title,
 * and the paragraph straight after it is the lede, in plain words.
 */
export function documentOpening(markdown: string): {
  readonly title?: string
  readonly lede?: string
} {
  const lines = excerpt(markdown).split("\n")
  const titleIndex = lines.findIndex((line) => /^#\s+\S/.test(line))
  if (titleIndex === -1) return {}
  const title = plainText(lines[titleIndex]?.replace(/^#\s+/, "").replace(/\s+#+\s*$/, "") ?? "")
  let start = titleIndex + 1
  while (start < lines.length && !lines[start]?.trim()) start += 1
  const paragraph: string[] = []
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    // The lede is a paragraph: a heading, list, quote, table, fence, image, or HTML block ends it
    // before it starts. A list marker needs its space, so `**Bold**` still opens a paragraph.
    if (!line.trim()) break
    if (paragraph.length === 0 && /^\s*(#|>|\||```|~~~|[*+-]\s|\d+[.)]\s|!\[|<)/.test(line)) break
    // A hard line break, as two trailing spaces or a backslash, reads as a space.
    paragraph.push(line.trim().replace(/\\$/, ""))
  }
  const lede = plainText(paragraph.join(" "))
  return { ...(title ? { title } : {}), ...(lede ? { lede } : {}) }
}

/** Markdown inline syntax reduced to its words. */
function plainText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|_|~~|`)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!|~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * The first rows of a table, read from the start of its text. The start can end inside a quoted
 * field and read as no table, though the file itself is fine.
 */
function tableStart(text: string, kind: "csv" | "tsv"): CsvTable | null {
  return parseTable(excerpt(text), kind)
}

function parseTable(text: string, kind: "csv" | "tsv"): CsvTable | null {
  try {
    const table = parseCsv(text, { delimiter: kind === "tsv" ? "\t" : "," })
    return table.header.length > 0 ? table : null
  } catch {
    return null
  }
}

/** The start of a text, cut at a line break so no half-read construct ends it. */
export function excerpt(text: string): string {
  if (text.length <= EXCERPT_CHARACTERS) return text
  const cut = text.lastIndexOf("\n", EXCERPT_CHARACTERS)
  return text.slice(0, cut > 0 ? cut : EXCERPT_CHARACTERS)
}

// Format labels in the colors their families are known by, so a PDF reads as a PDF at a glance.
const FORMAT_COLORS: readonly [RegExp, string][] = [
  [/^pdf$/, "bg-[#e5484d]"],
  [/^(docx?|rtf|odt|pages)$/, "bg-[#3e63dd]"],
  [/^(xlsx?|ods|numbers|csv|tsv)$/, "bg-[#30a46c]"],
  [/^(pptx?|odp|key)$/, "bg-[#f76b15]"],
  [/^(html?|xml|json|ya?ml)$/, "bg-[#8e4ec6]"],
  [/^(zip|tar|gz|tgz|7z|rar)$/, "bg-[#6f6e77]"],
  [/^(mp4|m4v|mov|webm|ogv|mkv)$/, "bg-[#d6409f]"],
  [/^(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/, "bg-[#12a594]"],
]

/** A file's format as its label, in the color its family is known by. */
export function fileFormat(
  name: string
): { readonly text: string; readonly className: string } | undefined {
  const extension = fileExtension(name)
  if (!extension) return undefined
  const color =
    FORMAT_COLORS.find(([pattern]) => pattern.test(extension))?.[1] ?? "bg-foreground/50"
  return { text: extension, className: color }
}
