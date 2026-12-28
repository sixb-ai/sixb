import { describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { renderAgentCliCatalog, runApiCommand } from "@sixb/cli"
import { parseArtifactQuery } from "../../core/src/artifacts/queries"
import {
  ObjectQueryFacetsRequestSchema,
  ObjectQueryPredicateSchema,
  ObjectQueryRequestSchema,
  ObjectQuerySchema,
} from "../src/schemas/objects"

// The sandbox CLI's query help is hand-written for the model. These tests hold it to the schema
// the API enforces, so a shape the help teaches is a shape the API accepts.

async function cli(...args: string[]): Promise<string> {
  let output = ""
  const write = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk)
    return true
  })
  try {
    await runApiCommand(["--api-url", "http://unused.test", ...args])
  } finally {
    write.mockRestore()
  }
  return output
}

const QUERY = '{"kind":"start","objectTypeId":"Type"}'
const PREDICATE = '{"op":"eq","propertyId":"status","value":"open"}'

/** Each `{...}` shape on its own help line, with its `<query>`/`<predicate>` holes filled. */
function helpShapes(help: string): unknown[] {
  return help.split("\n").flatMap((line) => {
    const start = line.indexOf("{")
    const end = line.lastIndexOf("}")
    if (!line.startsWith("  ") || start === -1 || end < start) return []
    const shape = line
      .slice(start, end + 1)
      .replace(/<predicate>/g, PREDICATE)
      .replace(/<[a-z|]+>/g, QUERY)
    return [JSON.parse(shape)]
  })
}

describe("sixb objects query help", () => {
  test("teaches every query node and predicate in a shape the API accepts", async () => {
    // Regression proof: write `"items"` as `"predicates"` in QUERY_HELP's and line; it fails here.
    const shapes = helpShapes(await cli("objects", "query", "--help"))
    const kinds = new Set<string>()
    const ops = new Set<string>()

    for (const shape of shapes) {
      const record = shape as { kind?: string; op?: string }
      if (record.kind) {
        expect({ shape, issues: ObjectQuerySchema.safeParse(shape).error?.issues }).toEqual({
          shape,
          issues: undefined,
        })
        kinds.add(record.kind)
      } else {
        expect({
          shape,
          issues: ObjectQueryPredicateSchema.safeParse(shape).error?.issues,
        }).toEqual({
          shape,
          issues: undefined,
        })
        ops.add(String(record.op))
      }
    }

    expect([...kinds].sort()).toEqual(
      [
        "expand",
        "filter",
        "limit",
        "page",
        "project",
        "refs",
        "rerank",
        "set",
        "sort",
        "start",
        "text",
        "traverse",
        "vector",
      ].sort()
    )
    expect([...ops].sort()).toEqual(["and", "contains", "eq", "exists", "in", "not"])
    expect(shapes).toContainEqual({
      op: "eq",
      propertyId: "assignee",
      value: { type: "currentUser" },
    })
    for (const shape of [
      { op: "in", propertyId: "team", values: [{ type: "currentGroups" }] },
      { op: "contains", propertyId: "sharedWith", value: { type: "currentGroups" } },
    ]) {
      expect(shapes).toContainEqual(shape)
    }
  })

  test("ships examples the API accepts, including each composite predicate", async () => {
    const names = (await cli("objects", "query", "--example", "list")).trim().split(" ")
    expect(names).toEqual(expect.arrayContaining(["and", "not", "in", "exists", "mine", "project"]))

    for (const name of names) {
      const example: unknown = JSON.parse(await cli("objects", "query", "--example", name))
      expect({ name, issues: ObjectQuerySchema.safeParse(example).error?.issues }).toEqual({
        name,
        issues: undefined,
      })
    }
  })

  // Removal proof: drop `"limit": 10` from the facets refusal in the CLI's objects.ts; the shape
  // it names is one the API refuses.
  test("refuses a facets request with a shape the API accepts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sixb-facets-"))
    const path = join(dir, "facets.json")
    try {
      await writeFile(path, QUERY)
      const error = await runApiCommand([
        "--api-url",
        "http://unused.test",
        "objects",
        "facets",
        "--file",
        path,
      ]).catch((refusal: unknown) => refusal)
      const message = error instanceof Error ? error.message : ""
      const shape = message
        .slice(message.indexOf("{"), message.lastIndexOf("}") + 1)
        .replace("<query>", QUERY)
        .replace('"<property>"', '"status"')

      expect(ObjectQueryFacetsRequestSchema.safeParse(JSON.parse(shape)).success).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("shows the agent a query the API accepts", () => {
    const catalog = renderAgentCliCatalog({ artifacts: true, workspace: false })
    const example = catalog.split("\n").find((line) => line.startsWith('{"kind":'))

    expect(ObjectQuerySchema.safeParse(JSON.parse(example ?? "null")).error?.issues).toBeUndefined()
  })

  // Regression proof: drop `errorMap` from ObjectQueryPredicateSchema; each message is zod's
  // "Invalid input", which names no shape.
  test("refuses a predicate with the shape its op takes, one the API accepts", () => {
    const refused = (predicate: unknown) =>
      ObjectQueryPredicateSchema.safeParse(predicate).error?.issues.map((issue) => issue.message)
    const eq = JSON.parse(PREDICATE)

    const messages = [
      refused({ op: "and", children: [eq] }),
      refused({ op: "or", items: [eq, { op: "eq", propertyId: "status", values: ["open"] }] }),
      refused({ op: "not", item: { op: "in", propertyId: "status", value: "open" } }),
      refused({ op: "equals", propertyId: "status", value: "open" }),
    ]

    expect(messages).toEqual([
      [`Predicate op 'and' takes {"op":"and","items":[<predicate>, ...]}.`],
      [`items[1]: Predicate op 'eq' takes {"op":"eq","propertyId":"<property>","value":<value>}.`],
      [
        `item: Predicate op 'in' takes {"op":"in","propertyId":"<property>","values":[<value>, ...]}.`,
      ],
      [
        "A predicate's op is one of 'and', 'or', 'not', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'in', 'exists', 'contains'.",
      ],
    ])
    for (const message of messages.slice(0, 3).map((issues) => issues?.[0] ?? "")) {
      const shape = message
        .slice(message.indexOf("{"), message.lastIndexOf("}") + 1)
        .replace("<predicate>, ...", PREDICATE)
        .replace("<value>, ...", '"open"')
        .replace('"<property>"', '"status"')
        .replace("<value>", '"open"')
      expect(ObjectQueryPredicateSchema.safeParse(JSON.parse(shape)).success).toBe(true)
    }
  })
})

// Core reads an artifact's query files without the API's schema. These hold the two to the same
// shapes: what the help teaches reads, and what the API refuses is refused.
describe("an artifact's query file", () => {
  const parse = (value: unknown) => parseArtifactQuery("queries/q.json", JSON.stringify(value))

  test("reads every node and predicate the help teaches, but those it refuses", async () => {
    // Regression proof: add "expand" to REFUSED_NODES in core's queries.ts; it fails here.
    const shapes = helpShapes(await cli("objects", "query", "--help"))

    for (const shape of shapes) {
      const record = shape as { kind?: string }
      const node = record.kind
        ? shape
        : { kind: "filter", input: JSON.parse(QUERY), predicate: shape }
      const parsed = parse(node)

      if (record.kind === "page" || record.kind === "vector" || record.kind === "rerank") {
        expect(parsed).toEqual({
          error: expect.stringContaining(`"${record.kind}" is not allowed in an artifact's query`),
        })
      } else {
        expect({ node, parsed }).toEqual({ node, parsed: expect.objectContaining({ at: "$" }) })
      }
    }
  })

  // Regression proof: return early from `only` in core's queries.ts; the forged fields read.
  test("reads the requests the API takes, and refuses what it refuses", () => {
    const query = JSON.parse(QUERY)
    const accepted = [
      { query },
      { query, includeTotal: false },
      { query, facets: [{ propertyId: "status", limit: 10 }] },
    ]
    for (const request of accepted) {
      const schema = "facets" in request ? ObjectQueryFacetsRequestSchema : ObjectQueryRequestSchema
      expect(schema.safeParse(request).success).toBe(true)
      expect(parse(request)).toMatchObject({ at: "$.query" })
    }

    const refused = [
      { query, facets: [{ propertyId: "status", limit: 0 }] },
      { query, facets: [] },
      { query, includeTotal: true, facets: [{ propertyId: "status", limit: 1 }] },
      { query: { ...query, fieldsByObjectType: {} } },
      {
        query: {
          kind: "filter",
          input: query,
          predicate: { ...JSON.parse(PREDICATE), scalarKind: "string" },
        },
      },
      { query: { kind: "limit", input: query, limit: -1 } },
      { query: { kind: "traverse", input: query, linkId: "owner", direction: "sideways" } },
    ]
    for (const request of refused) {
      const schema = "facets" in request ? ObjectQueryFacetsRequestSchema : ObjectQueryRequestSchema
      expect({ request, accepted: schema.safeParse(request).success }).toEqual({
        request,
        accepted: false,
      })
      expect(parse(request)).toEqual({ error: expect.any(String) })
    }
  })
})
