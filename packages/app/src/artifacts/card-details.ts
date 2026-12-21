import { formatFileSize } from "./file-size"
import type { ArtifactMessages } from "./messages"
import { formatClock } from "./playback"
import type { ArtifactVersion } from "./queries"

/**
 * What a card says about a version beside its title, from what publishing read: a workbook's
 * sheets and charts, a document's sections, a deck's slides, a video's length and scenes, or a
 * file's format and size.
 */
export function versionSummary(
  version: ArtifactVersion,
  messages: ArtifactMessages,
  locale: string
): string {
  const { outline } = version
  const details: string[] = []
  switch (outline.kind) {
    case "sheet": {
      details.push(sheetAmount(outline.sheets, messages))
      if (outline.charts.length > 0) details.push(messages.card.charts(outline.charts.length))
      break
    }
    case "document": {
      const sections = outline.headings.filter((heading) => heading.depth === 2).length
      if (sections > 0) details.push(messages.card.sections(sections))
      break
    }
    case "slides":
      details.push(messages.card.slides(outline.slides.length))
      break
    case "canvas": {
      const boards = boardCount(outline.items)
      if (boards > 0) details.push(messages.card.boards(boards))
      break
    }
    case "video":
      details.push(
        formatClock(outline.durationMs / 1000),
        messages.card.scenes(outline.scenes.length)
      )
      break
    case "file": {
      // A file reads as its format, which says more than "File".
      const file = version.files.find((candidate) => candidate.path === version.entry)
      const format = fileExtension(version.entry)?.toUpperCase()
      return [
        format ?? messages.kinds.file,
        ...(file ? [formatFileSize(file.file.sizeBytes, locale, messages.files)] : []),
      ].join(" · ")
    }
  }
  return [messages.kinds[outline.kind], ...details].join(" · ")
}

/**
 * The one thing a row says about a version, short enough to read past: its format, or its kind and
 * how much of it there is. {@link versionSummary} says it in full.
 */
export function versionGlance(version: ArtifactVersion, messages: ArtifactMessages): string {
  const { outline } = version
  const { card } = messages
  const kind = messages.kinds[outline.kind]
  switch (outline.kind) {
    case "sheet": {
      const charts = outline.charts.length
      const amount = charts > 0 ? card.charts(charts) : sheetAmount(outline.sheets, messages)
      return `${kind} · ${amount}`
    }
    case "slides":
      return `${kind} · ${card.slides(outline.slides.length)}`
    case "canvas": {
      const boards = boardCount(outline.items)
      return boards > 0 ? `${kind} · ${card.boards(boards)}` : kind
    }
    case "video":
      return `${kind} · ${formatClock(outline.durationMs / 1000)}`
    case "file":
      return fileExtension(version.entry)?.toUpperCase() ?? kind
    default:
      return kind
  }
}

type Outline<Kind extends ArtifactVersion["outline"]["kind"]> = Extract<
  ArtifactVersion["outline"],
  { readonly kind: Kind }
>

/** One sheet by its rows, and more by how many there are. */
function sheetAmount(sheets: Outline<"sheet">["sheets"], { card }: ArtifactMessages): string {
  const [only] = sheets
  if (sheets.length !== 1 || !only) return card.sheets(sheets.length)
  // A live sheet's rows are each reader's: it has no count of its own.
  return only.query ? card.live : card.rows(only.rows)
}

function boardCount(items: Outline<"canvas">["items"]): number {
  return items.filter((item) => item.type === "board").length
}

/** A file name's extension, lowercased, when it has one short enough to name a format. */
export function fileExtension(name: string): string | undefined {
  return /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase()
}

/**
 * What a version changed in its artifact's structure: the sheets, charts, or sections it added and
 * removed. Edits within them leave no trace in the structure, so they say nothing here.
 */
export function versionChanges(
  previous: Pick<ArtifactVersion, "outline">,
  current: Pick<ArtifactVersion, "outline">,
  messages: ArtifactMessages
): string[] {
  const { card } = messages
  const before = previous.outline
  const after = current.outline
  const changes: string[] = []
  const compare = (
    earlier: readonly string[],
    later: readonly string[],
    added: (count: number) => string,
    removed: (count: number) => string,
    named: boolean
  ) => {
    const gone = earlier.filter((name) => !later.includes(name))
    const fresh = later.filter((name) => !earlier.includes(name))
    if (fresh.length > 0) {
      changes.push(named && fresh.length === 1 ? card.added(fresh[0] ?? "") : added(fresh.length))
    }
    if (gone.length > 0) {
      changes.push(named && gone.length === 1 ? card.removed(gone[0] ?? "") : removed(gone.length))
    }
  }
  if (before.kind === "sheet" && after.kind === "sheet") {
    const names = (outline: typeof before) => outline.sheets.map((sheet) => sheet.name)
    compare(names(before), names(after), card.addedSheets, card.removedSheets, true)
    compare(before.charts, after.charts, card.addedCharts, card.removedCharts, false)
  } else if (before.kind === "document" && after.kind === "document") {
    const sections = (outline: typeof before) =>
      outline.headings.filter((heading) => heading.depth === 2).map((heading) => heading.text)
    compare(sections(before), sections(after), card.addedSections, card.removedSections, true)
  }
  return changes
}
