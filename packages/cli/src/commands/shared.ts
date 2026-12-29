import { readFile } from "node:fs/promises"
import { enumValue, integerInRange, nonNegativeInteger, parseCommandArgs } from "../arguments"
import { fail } from "../output"

export type QueryOptions = Record<string, string | undefined>

/** An id as one segment of an API path: `.` or `..` would name another route. */
export function idSegment(value: string | undefined): string {
  if (!value || value === "." || value === "..") fail(`'${value ?? ""}' is not an id.`)
  return encodeURIComponent(value)
}

/** Which of an artifact's versions a command reads: --version, or the latest. */
export function versionOption(value: string | undefined, command: string): number | "latest" {
  const version = value?.trim() || "latest"
  if (version === "latest") return version
  if (/^[1-9]\d*$/.test(version)) return Number(version)
  fail(`${command} --version is a version number, or "latest".`)
}

/** Parse flag/value pairs into API query parameters. */
export function parseQueryOptions(
  args: readonly string[],
  names: Readonly<Record<string, string>>,
  command: string
): QueryOptions {
  const kinds = Object.fromEntries(Object.keys(names).map((flag) => [flag, "string" as const]))
  const { options } = parseCommandArgs(args, kinds, command)
  const query: QueryOptions = {}
  for (const [flag, value] of Object.entries(options)) {
    const name = names[flag]
    if (name) query[name] = value
  }
  return query
}

export function normalizeWindowOptions(
  options: QueryOptions,
  policy: {
    readonly defaultLimit: number
    readonly maximumLimit: number
    readonly defaultOrder: "asc" | "desc"
    readonly offset?: boolean
  }
): QueryOptions {
  const normalized: QueryOptions = {
    ...options,
    limit: String(
      integerInRange(
        "--limit",
        options.limit ?? String(policy.defaultLimit),
        1,
        policy.maximumLimit
      )
    ),
    order: enumValue("--order", options.order ?? policy.defaultOrder, ["asc", "desc"]),
  }
  if (policy.offset && options.offset !== undefined) {
    normalized.offset = String(nonNegativeInteger("--offset", options.offset))
  }
  return normalized
}

export function singleFileOption(args: readonly string[], command: string): string {
  const { options } = parseCommandArgs(args, { "--file": "string" }, command)
  if (!options["--file"]) fail(`${command} requires --file <path|->.`)
  return options["--file"]
}

export async function readJson(source: string): Promise<unknown> {
  const text = await readText(source, "JSON file")
  try {
    return JSON.parse(text)
  } catch {
    fail(
      source === "-"
        ? "Standard input is not valid JSON."
        : `JSON file '${source}' is not valid JSON.`,
      "invalid_json"
    )
  }
}

/** A file's text, or standard input's when the source is `-`. */
export async function readText(source: string, noun: string): Promise<string> {
  try {
    return source === "-" ? await readStdin() : await readFile(source, "utf8")
  } catch (error) {
    if (isFileError(error, "ENOENT")) fail(`${noun} '${source}' does not exist.`)
    throw error
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : []
}

/** Names of an object type definition's `search.vectors` profiles, in declaration order. */
export function vectorProfileNames(objectType: Record<string, unknown>): string[] {
  return Object.keys(asRecord(asRecord(objectType.search).vectors))
}

export function isFileError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}
