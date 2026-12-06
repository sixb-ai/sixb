import type { ApiClient } from "../api-client"
import {
  enumValue,
  integerInRange,
  isHelp,
  parseCommandArgs,
  requestsHelp,
  requireOrderedRange,
  rfc3339Value,
} from "../arguments"
import { inspectGraph } from "../graph"
import { CliError, fail, writeJson, writeText } from "../output"
import { CLI_LIMITS, DEFAULT_LIST_ORDER, DEFAULT_OBJECT_ORDER_BY } from "../policies"
import {
  FACETS_EXAMPLE,
  GET_BY_HELP,
  OBJECTS_HELP,
  QUERY_EXAMPLES,
  QUERY_HELP,
  SEARCH_HELP,
} from "./metadata"
import {
  asRecord,
  normalizeWindowOptions,
  parseQueryOptions,
  readJson,
  singleFileOption,
  vectorProfileNames,
} from "./shared"

export async function objects(api: ApiClient, args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || isHelp(sub)) return writeText(OBJECTS_HELP)
  switch (sub) {
    case "inspect":
      return objectsInspect(api, rest)
    case "list":
      return objectsList(api, rest)
    case "get":
      return objectsGet(api, rest)
    case "get-by":
      return objectsGetBy(api, rest)
    case "search":
      return objectsSearch(api, rest)
    case "query":
      return objectsQuery(api, rest)
    case "count":
    case "exists":
      return objectsScalar(api, sub, rest)
    case "facets":
      return objectsFacets(api, rest)
    case "links":
      return objectsLinks(api, rest)
    default:
      fail(`Unknown objects command '${sub}'.`)
  }
}

async function objectsInspect(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(OBJECTS_HELP)
  const { positionals, options } = parseCommandArgs(
    args,
    {
      "--full": "boolean",
      "--depth": "string",
      "--max-objects": "string",
      "--max-links": "string",
    },
    "objects inspect",
    2
  )
  const objectTypeId = positionals[0] ?? ""
  const primaryId = positionals[1] ?? ""
  const depth = integerInRange(
    "--depth",
    options["--depth"] ?? String(CLI_LIMITS.inspect.depth.default),
    0,
    CLI_LIMITS.inspect.depth.maximum
  )
  const maxObjects = integerInRange(
    "--max-objects",
    options["--max-objects"] ?? String(CLI_LIMITS.inspect.objects.default),
    1,
    CLI_LIMITS.inspect.objects.maximum
  )
  const maxLinks = integerInRange(
    "--max-links",
    options["--max-links"] ?? String(CLI_LIMITS.inspect.links.default),
    1,
    CLI_LIMITS.inspect.links.maximum
  )
  const full = options["--full"] ?? false
  writeJson(
    await inspectGraph(api, objectTypeId, primaryId, {
      depth,
      maxObjects,
      maxLinks,
      full,
    })
  )
}

async function objectsList(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(OBJECTS_HELP)
  const optionNames: Record<string, string> = {
    "--type": "objectTypeId",
    "--limit": "limit",
    "--offset": "offset",
    "--order-by": "orderBy",
    "--order": "order",
    "--id-prefix": "idPrefix",
    "--id-suffix": "idSuffix",
    "--created-after": "createdAfter",
    "--created-before": "createdBefore",
    "--updated-after": "updatedAfter",
    "--updated-before": "updatedBefore",
  }
  const options = normalizeWindowOptions(parseQueryOptions(args, optionNames, "objects list"), {
    defaultLimit: CLI_LIMITS.list.default,
    maximumLimit: CLI_LIMITS.list.maximum,
    defaultOrder: DEFAULT_LIST_ORDER,
    offset: true,
  })
  options.orderBy = enumValue("--order-by", options.orderBy ?? DEFAULT_OBJECT_ORDER_BY, [
    "createdAt",
    "updatedAt",
    "primaryId",
  ])
  for (const [name, flag] of [
    ["createdAfter", "--created-after"],
    ["createdBefore", "--created-before"],
    ["updatedAfter", "--updated-after"],
    ["updatedBefore", "--updated-before"],
  ] as const) {
    if (options[name] !== undefined) options[name] = rfc3339Value(flag, options[name])
  }
  requireOrderedRange(
    "--created-after",
    options.createdAfter,
    "--created-before",
    options.createdBefore
  )
  requireOrderedRange(
    "--updated-after",
    options.updatedAfter,
    "--updated-before",
    options.updatedBefore
  )
  writeJson(await api.get("/api/objects", options))
}

async function objectsGet(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText("Usage: sixb objects get <object-type> <primary-id>...")
  const { positionals } = parseCommandArgs(args, {}, "objects get", [2, Number.POSITIVE_INFINITY])
  const objectTypeId = positionals[0] ?? ""
  writeJson(
    await api.post("/api/objects/query", {
      query: {
        kind: "refs",
        refs: positionals.slice(1).map((primaryId) => ({ objectTypeId, primaryId })),
      },
      includeTotal: false,
    })
  )
}

/** Prints the object holding the value, or `null` when none does or its type is not visible. */
async function objectsGetBy(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(GET_BY_HELP)
  const { positionals, options } = parseCommandArgs(
    args,
    { "--json": "boolean" },
    "objects get-by",
    3
  )
  const [objectTypeId = "", propertyId = "", text = ""] = positionals
  const value = options["--json"] ? parseJsonValue(text) : text

  const path = `/api/objects/${encodeURIComponent(objectTypeId)}/by/${encodeURIComponent(propertyId)}`
  try {
    writeJson(await api.post(path, { value }))
  } catch (error) {
    if (!isObjectNotFound(error)) throw error
    writeJson(null)
  }
}

function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    fail('--json needs the value as JSON, such as 42 or \'{"type":"user","id":"usr_1"}\'.')
  }
}

/** The route's own answer when no visible object holds the value. */
function isObjectNotFound(error: unknown): boolean {
  return (
    error instanceof CliError && error.body.status === 404 && error.body.code === "object.not_found"
  )
}

async function objectsSearch(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(SEARCH_HELP)
  const { positionals, options } = parseCommandArgs(
    args,
    { "--limit": "string", "--type": "string", "--vector-profile": "string" },
    "objects search",
    1
  )
  const text = positionals[0] ?? ""
  const limit = integerInRange(
    "--limit",
    options["--limit"] ?? String(CLI_LIMITS.search.default),
    1,
    CLI_LIMITS.search.maximum
  )
  const objectTypeId = options["--type"]
  if (!objectTypeId) {
    if (options["--vector-profile"]) fail("--vector-profile requires --type.")
    return writeJson(await api.get("/api/objects/search", { q: text, limit: String(limit) }))
  }
  if (!text.trim() || text.length > CLI_LIMITS.vectorSearchText.maximum) {
    fail(
      `Semantic search text must be nonempty and at most ${CLI_LIMITS.vectorSearchText.maximum} characters.`
    )
  }
  const objectType = asRecord(
    await api.get(`/api/object-types/${encodeURIComponent(objectTypeId)}`)
  )
  // A type with no vector profile is still searched, by its full-text fields.
  if (vectorProfileNames(objectType).length === 0 && !options["--vector-profile"]) {
    return writeJson(
      await api.post("/api/objects/query", {
        query: {
          kind: "limit",
          input: { kind: "text", input: { kind: "start", objectTypeId }, query: text },
          limit,
        },
        includeTotal: false,
      })
    )
  }
  const profile = selectVectorProfile(objectTypeId, objectType, options["--vector-profile"])
  writeJson(
    await api.post("/api/objects/query", {
      query: {
        kind: "vector",
        input: { kind: "start", objectTypeId },
        vector: text,
        profile,
        k: limit,
      },
      includeTotal: false,
    })
  )
}

/** Profiles are chosen by name, so a type with several must never be searched by guesswork. */
function selectVectorProfile(
  objectTypeId: string,
  objectType: Record<string, unknown>,
  requested: string | undefined
): string {
  const profiles = vectorProfileNames(objectType)
  if (profiles.length === 0)
    fail(`${objectTypeId} has no vector profile to pass --vector-profile for.`)
  if (requested !== undefined) {
    if (!profiles.includes(requested)) {
      fail(`${objectTypeId} has no vector profile '${requested}'. Use ${profiles.join(", ")}.`)
    }
    return requested
  }
  if (profiles.length > 1) {
    fail(
      `${objectTypeId} has vector profiles ${profiles.join(", ")}. Pass --vector-profile <name>.`
    )
  }
  return profiles[0] ?? ""
}

async function objectsQuery(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(QUERY_HELP)
  const { options } = parseCommandArgs(
    args,
    {
      "--example": "string",
      "--file": "string",
      "--include-total": "boolean",
      "--no-total": "boolean",
    },
    "objects query"
  )
  if (options["--include-total"] && options["--no-total"])
    fail("--include-total and --no-total cannot be used together.")
  if (options["--example"]) {
    if (Object.keys(options).length !== 1) fail("--example cannot be combined with query options.")
    const name = options["--example"]
    if (name === "list") return writeText(Object.keys(QUERY_EXAMPLES).join(" "))
    const example = QUERY_EXAMPLES[name]
    if (!example) fail(`Unknown query example '${name}'. Run 'sixb objects query --example list'.`)
    return writeText(example)
  }
  const source = options["--file"]
  const includeTotal = options["--include-total"] ?? false
  if (!source) fail("objects query requires --file <path|->.")
  const input = await readJson(source)
  const record = asRecord(input)
  const body = isQueryRequest(record)
    ? { ...record, ...(Object.hasOwn(record, "includeTotal") ? {} : { includeTotal }) }
    : { query: input, includeTotal }
  writeJson(await api.post("/api/objects/query", body))
}

/**
 * A file holds either a query or a request around one ({ query, includeTotal }). Every query node
 * has a kind and a request has none: a text query's own `query` is its search text.
 */
function isQueryRequest(record: Record<string, unknown>): boolean {
  return Object.hasOwn(record, "query") && !Object.hasOwn(record, "kind")
}

async function objectsScalar(
  api: ApiClient,
  operation: "count" | "exists",
  args: readonly string[]
): Promise<void> {
  if (requestsHelp(args)) return writeText(`Usage: sixb objects ${operation} --file <path|->`)
  const source = singleFileOption(args, `objects ${operation}`)
  const input = await readJson(source)
  const record = asRecord(input)
  writeJson(
    await api.post(`/api/objects/query/${operation}`, {
      query: isQueryRequest(record) ? record.query : input,
    })
  )
}

async function objectsFacets(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) {
    return writeText(
      "Usage: sixb objects facets --file <path|->\n       sixb objects facets --example"
    )
  }
  const { options } = parseCommandArgs(
    args,
    { "--file": "string", "--example": "boolean" },
    "objects facets"
  )
  if (options["--example"]) {
    if (options["--file"]) fail("--example cannot be combined with --file.")
    return writeText(FACETS_EXAMPLE)
  }
  if (!options["--file"]) fail("objects facets requires --file <path|->.")
  const body = await readJson(options["--file"])
  const record = asRecord(body)
  if (!Object.hasOwn(record, "query") || !Object.hasOwn(record, "facets")) {
    fail(
      'objects facets reads {"query": <query>, "facets": [{"propertyId": "<property>", "limit": 10}]}.',
      "invalid_arguments",
      "Run `sixb objects facets --example`."
    )
  }
  writeJson(await api.post("/api/objects/query/facets", body))
}

async function objectsLinks(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(OBJECTS_HELP)
  const { positionals, options } = parseCommandArgs(
    args,
    {
      "--link": "string",
      "--direction": "string",
      "--page-size": "string",
      "--page-token": "string",
      "--include-objects": "boolean",
    },
    "objects links",
    2
  )
  const objectTypeId = positionals[0] ?? ""
  const primaryId = positionals[1] ?? ""
  const linkId = options["--link"]
  const direction = enumValue("--direction", options["--direction"] ?? "both", [
    "outgoing",
    "incoming",
    "both",
  ])
  const pageSize = integerInRange(
    "--page-size",
    options["--page-size"] ?? String(CLI_LIMITS.linkPage.default),
    1,
    CLI_LIMITS.linkPage.maximum
  )
  const pageToken = options["--page-token"]
  const includeObjects = options["--include-objects"] ?? false
  writeJson(
    await api.post("/api/objects/query/links", {
      query: { kind: "refs", refs: [{ objectTypeId, primaryId }] },
      direction,
      includeObjects,
      pageSize,
      ...(linkId ? { linkId } : {}),
      ...(pageToken ? { pageToken } : {}),
    })
  )
}
