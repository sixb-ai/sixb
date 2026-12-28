import type { ApiClient } from "../api-client"
import { parseCommandArgs } from "../arguments"
import { writeJson } from "../output"
import { asRecord, asRecords, idSegment, versionOption } from "./shared"

/** A part of an artifact an address can name, and what a person would call it. */
interface Part {
  readonly address: string
  readonly name: string
}

/** How deep a document's headings are listed. */
const HEADING_DEPTH = 3

/**
 * `sixb artifacts parts`: the parts of a version an address can name, each with its address
 * written out, so that no one works out a heading's slug. The addresses follow the latest version,
 * or stay at the one --version names.
 */
export async function listParts(api: ApiClient, args: readonly string[]): Promise<void> {
  const { positionals, options } = parseCommandArgs(
    args,
    { "--version": "string" },
    "artifacts parts",
    1
  )
  const id = positionals[0]?.trim() ?? ""
  const version = versionOption(options["--version"], "artifacts parts")

  const read = asRecord(await api.get(`/api/artifacts/${idSegment(id)}/versions/${version}`))
  const address = `artifact:${id}${version === "latest" ? "" : `@${version}`}`
  const parts = partsOf(asRecord(read.outline)).map(({ part, name }): Part => ({
    address: `${address}#${escapePart(part)}`,
    name,
  }))
  return writeJson({ id, version: read.version, title: read.title, address, parts })
}

/** What each kind's outline names, as `parseArtifactAddress` in `@sixb/core` reads it. */
export function partsOf(
  outline: Readonly<Record<string, unknown>>
): { readonly part: string; readonly name: string }[] {
  const titled = (text: string, title: unknown) => (title ? `${text}: ${title}` : text)
  const seconds = (ms: unknown) => `${Number(ms) / 1000}s`

  switch (outline.kind) {
    case "document":
      return asRecords(outline.headings)
        .filter(({ depth }) => Number(depth) <= HEADING_DEPTH)
        .map(({ slug, text }) => ({ part: String(slug), name: String(text) }))
    case "sheet":
      return [
        ...asRecords(outline.sheets).map(({ name, rows, query, columns }) => ({
          part: String(name),
          // A live sheet's rows are each reader's, read by its query: it has no count.
          name: `Sheet ${name}: ${query === undefined ? `${rows} rows` : `live rows of query ${query}`}; columns ${(columns as string[]).join(", ")}`,
        })),
        ...(outline.charts as string[]).map((chart) => ({
          part: `chart=${chart}`,
          name: `Chart ${chart}`,
        })),
      ]
    case "slides":
      return asRecords(outline.slides).map(({ title }, index) => ({
        part: String(index + 1),
        name: titled(`Slide ${index + 1}`, title),
      }))
    case "canvas":
      return asRecords(outline.items).map(({ id, type, title }) => ({
        part: String(id),
        name: titled(`${type === "board" ? "Board" : "Section"} ${id}`, title),
      }))
    case "video":
      return asRecords(outline.scenes).map(({ id, startMs, durationMs, label }) => ({
        part: String(id),
        name: titled(
          `Scene ${id}, ${seconds(startMs)} to ${seconds(Number(startMs) + Number(durationMs))}`,
          label
        ),
      }))
    default:
      return []
  }
}

/** A part as an address in Markdown holds it, as `formatArtifactAddress` in `@sixb/core` does. */
export function escapePart(part: string): string {
  return encodeURI(part).replace(
    /[#()[\]<>]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )
}
