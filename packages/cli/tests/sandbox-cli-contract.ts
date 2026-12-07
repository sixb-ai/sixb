import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { INSTANCE_CLI_VERSION } from "../src/output"

export interface SandboxCliContractImplementation {
  readonly name: string
  readonly version: string
  readonly runtime: "bun" | "node"
  run(args: readonly string[], env: Readonly<Record<string, string>>): Promise<CliResult>
}

/** A runtime that runs the CLI as a child process: `[...command, ...args]`. */
export interface SandboxCliProcess {
  readonly runtime: "bun" | "node"
  readonly command: readonly string[]
  readonly version: string
  /** Reach the API at a `unix:` address, as through a sandbox's credential forwarder. */
  readonly overUnixSocket?: boolean
}

export interface CliResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

interface RecordedRequest {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly body: unknown
}

interface TestApi {
  readonly baseUrl: string
  readonly requests: RecordedRequest[]
  close(): void
}

type TestApiHandler = (
  request: RecordedRequest
) => Response | undefined | Promise<Response | undefined>

const objectTypes = [
  {
    id: "BuildingAlarm",
    name: "Building alarm",
    description: "An alarm",
    properties: [{ id: "alarmId", name: "Alarm id", primary: true, schema: "string" }],
    links: [],
    actions: [],
  },
  {
    id: "Customer",
    name: "Customer",
    description: "A customer",
    properties: [{ id: "customerId", name: "Customer id", primary: true, schema: "string" }],
    links: [],
    actions: [],
  },
  {
    id: "RepositoryIssue",
    name: "Repository issue",
    description: "A GitHub issue",
    properties: [{ id: "id", name: "Id", primary: true, schema: "string" }],
    links: [],
    actions: [],
  },
  {
    id: "ServiceCase",
    name: "Service case",
    description: "An incident",
    properties: [{ id: "caseId", name: "Case id", primary: true, schema: "string" }],
    links: [
      {
        id: "customer",
        name: "Customer",
        targetObjectTypeId: "Customer",
        cardinality: "one",
      },
      {
        id: "originatingAlarms",
        name: "Originating alarms",
        targetObjectTypeId: "BuildingAlarm",
        cardinality: "many",
      },
    ],
    actions: [
      {
        id: "dispatch-work-order",
        name: "Dispatch work order",
        description: "Dispatch field work",
      },
    ],
  },
  {
    id: "WorkOrder",
    name: "Work order",
    description: "Dispatched work",
    properties: [{ id: "workOrderId", name: "Work order id", primary: true, schema: "string" }],
    links: [
      {
        id: "case",
        name: "Case",
        targetObjectTypeId: "ServiceCase",
        cardinality: "one",
      },
    ],
    actions: [],
  },
  {
    id: "Product",
    name: "Product",
    description: "A catalog product",
    properties: [{ id: "sku", name: "SKU", primary: true, schema: "string" }],
    search: { vectors: { content: vectorProfile(["title", "description"]) } },
    links: [],
    actions: [],
  },
  {
    id: "SupportArticle",
    name: "Support article",
    description: "A help center article",
    properties: [{ id: "slug", name: "Slug", primary: true, schema: "string" }],
    search: {
      vectors: { body: vectorProfile(["body"]), title: vectorProfile(["title"]) },
    },
    links: [],
    actions: [],
  },
] as const

const objects = [
  object("BuildingAlarm", "alarm-broad", { alarmId: "alarm-broad", category: "Broad" }),
  object("Customer", "customer-1", { customerId: "customer-1", name: "Northline" }),
  object("RepositoryIssue", "github:issue:sixb-ai/sixb#297", {
    id: "github:issue:sixb-ai/sixb#297",
    title: "Opaque identifiers",
  }),
  object("ServiceCase", "case-1", { caseId: "case-1", summary: "No cooling" }),
  object("WorkOrder", "wo-1040", {
    workOrderId: "wo-1040",
    status: "dispatched",
    priority: "urgent",
  }),
] as const

const links = [
  edge("ServiceCase", "case-1", "customer", "Customer", "customer-1"),
  edge("ServiceCase", "case-1", "originatingAlarms", "BuildingAlarm", "alarm-broad"),
  edge("WorkOrder", "wo-1040", "case", "ServiceCase", "case-1"),
] as const

export function runSandboxCliContractSuite(given: SandboxCliContractImplementation): void {
  const configHome = mkdtempSync(join(tmpdir(), "sixb-sandbox-cli-config-"))
  afterAll(() => rmSync(configHome, { recursive: true, force: true }))
  const implementation: SandboxCliContractImplementation = {
    ...given,
    run: (args, env) => given.run(args, withoutLocalConnection(configHome, env)),
  }

  describe.serial(`Sixb sandbox CLI contract (${implementation.name})`, () => {
    test("exposes the frozen command hierarchy and help without an API runtime", async () => {
      const commands = [
        ["--help"],
        ["status", "--help"],
        ["project", "--help"],
        ["project", "show", "--help"],
        ["ontology", "--help"],
        ["objects", "--help"],
        ["objects", "inspect", "--help"],
        ["objects", "query", "--help"],
        ["objects", "search", "--help"],
        ["telemetry", "--help"],
        ["actions", "--help"],
        ["actions", "get", "opaque/action", "--help"],
        ["action-runs", "--help"],
        ["files", "--help"],
        ["workflows", "--help"],
        ["workflow-runs", "--help"],
        ["threads", "--help"],
        ["threads", "search", "--help"],
        ["memory", "--help"],
      ] as const

      for (const args of commands) {
        const result = await runCli(implementation, args)
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toContain("Usage:")
        expect(result.stderr).toBe("")
      }

      const mainHelp = await runCli(implementation, ["--help"])
      expect(mainHelp.stdout).toContain("Downloads write to --output")
      expect(mainHelp.stdout).toContain("emit a JSON receipt")

      const queryHelp = await runCli(implementation, ["objects", "query", "--help"])
      expect(queryHelp.stdout).toContain('"kind":"refs"')
      expect(queryHelp.stdout).toContain("directions are outgoing or incoming")
      expect(queryHelp.stdout).toContain('"op":"eq"')
      expect(queryHelp.stdout).toContain("sourceObjectTypeId")
      expect(queryHelp.stdout).toContain('"kind":"vector"')
      const searchHelp = await runCli(implementation, ["objects", "search", "--help"])
      expect(searchHelp.stdout).toContain("--vector-profile <name>")

      const actionsHelp = await runCli(implementation, ["actions", "--help"])
      expect(actionsHelp.stdout).toContain("--file <path|->")
      expect(actionsHelp.stdout).not.toContain("--params-file")
      const workflowsHelp = await runCli(implementation, ["workflows", "--help"])
      expect(workflowsHelp.stdout).toContain("--file <path|->")
      expect(workflowsHelp.stdout).not.toContain("--input-file")

      const pageExample = await runCli(implementation, ["objects", "query", "--example", "page"])
      expect(JSON.parse(pageExample.stdout)).toEqual({
        kind: "page",
        input: { kind: "start", objectTypeId: "Customer" },
        pageSize: 20,
      })
      const vectorExample = await runCli(implementation, [
        "objects",
        "query",
        "--example",
        "vector",
      ])
      expect(JSON.parse(vectorExample.stdout)).toMatchObject({
        kind: "vector",
        input: { kind: "filter", input: { kind: "start", objectTypeId: "Product" } },
        vector: "waterproof trail shoes",
        profile: "content",
        k: 20,
      })
      const facetsExample = await runCli(implementation, ["objects", "facets", "--example"])
      expect(JSON.parse(facetsExample.stdout)).toEqual({
        query: { kind: "start", objectTypeId: "WorkOrder" },
        facets: [{ propertyId: "status", limit: 10 }],
      })
      const mixedExample = await runCli(implementation, [
        "objects",
        "query",
        "--example",
        "page",
        "--include-total",
      ])
      expect(mixedExample.exitCode).toBe(2)

      const version = await runCli(implementation, ["--version"])
      expect(version).toEqual({ exitCode: 0, stdout: `${implementation.version}\n`, stderr: "" })
    })

    test("reports one compact, stable status contract", async () => {
      const api = startGraphApi()
      try {
        const result = await runCli(implementation, ["status"], apiEnv(api))
        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        const report = JSON.parse(result.stdout)
        expect(report).toEqual({
          ok: true,
          connected: true,
          apiUrl: api.baseUrl.startsWith("unix:") ? "http://localhost" : api.baseUrl,
          source: "environment",
          // The contract's version, not the package's.
          cli: { version: INSTANCE_CLI_VERSION },
          runtime: {
            name: implementation.runtime,
            version: expect.stringMatching(/^\d+\.\d+(?:\.\d+)?/),
          },
          project: { id: "contract-project" },
        })
        expect(report.project.name).toBeUndefined()
        expect(api.requests.map((request) => request.url.pathname)).toEqual(["/api/project"])

        // --json, which people's `sixb status` takes, is accepted and changes nothing.
        const json = await runCli(implementation, ["status", "--json"], apiEnv(api))
        expect({ exitCode: json.exitCode, report: JSON.parse(json.stdout) }).toEqual({
          exitCode: 0,
          report,
        })
      } finally {
        api.close()
      }
    })

    test("uses stable JSON errors and exit codes for local and API failures", async () => {
      const invalid = await runCli(implementation, [
        "objects",
        "inspect",
        "Customer",
        "customer-1",
        "--depth",
        "9",
      ])
      expect(invalid.exitCode).toBe(2)
      expect(invalid.stdout).toBe("")
      expect(JSON.parse(invalid.stderr)).toEqual({
        error: {
          code: "invalid_arguments",
          message: "--depth must be an integer from 0 through 3.",
        },
      })

      const api = startTestApi((request) => {
        if (request.url.pathname === "/api/project") {
          return json(
            {
              error: "The project is not visible.",
              code: "project_forbidden",
              hint: "Use the current run-scoped project.",
              issues: [{ path: "$", code: "forbidden", message: "Project is not visible." }],
            },
            403
          )
        }
      })
      try {
        const invalidOptions = [
          {
            args: ["objects", "list", "--limit", "0"],
            message: "--limit must be an integer from 1 through 1000.",
          },
          {
            args: ["objects", "list", "--offset", "-1"],
            message: "--offset must be a non-negative integer.",
          },
          {
            args: ["objects", "list", "--order-by", "label"],
            message: "--order-by must be createdAt, updatedAt, or primaryId.",
          },
          {
            args: ["objects", "search", "customer", "--limit", "51"],
            message: "--limit must be an integer from 1 through 50.",
          },
          {
            args: ["objects", "search", "shoes", "--vector-profile", "content"],
            message: "--vector-profile requires --type.",
          },
          {
            args: ["objects", "search", "  ", "--type", "Product"],
            message: "Semantic search text must be nonempty and at most 8000 characters.",
          },
          {
            args: ["action-runs", "list", "--status", "waiting"],
            message: "--status must be succeeded or failed.",
          },
          {
            args: ["workflow-runs", "list", "--started-after", "yesterday"],
            message: "--started-after must be an RFC 3339 timestamp.",
          },
          {
            args: [
              "workflow-runs",
              "list",
              "--started-after",
              "2026-02-01T00:00:00Z",
              "--started-before",
              "2026-01-01T00:00:00Z",
            ],
            message: "--started-after must be before or equal to --started-before.",
          },
          {
            args: ["telemetry", "history", "Device", "fan-1", "rpm", "--limit", "1001"],
            message: "--limit must be an integer from 1 through 1000.",
          },
          {
            args: ["actions", "request", "update-customer", "--params-file", "params.json"],
            message: "Unknown actions request option '--params-file'.",
          },
          {
            args: ["actions", "request", "update-customer", "--wait"],
            message: "Unknown actions request option '--wait'.",
          },
          {
            args: ["workflows", "start", "review-customer", "--input-file", "input.json"],
            message: "Unknown workflows start option '--input-file'.",
          },
          {
            args: ["threads", "search", "invoices", "--since", "last week"],
            message:
              "--since must be a date (2026-11-20) or a timestamp with its offset (2026-11-20T15:04Z).",
          },
          {
            args: ["threads", "search", "invoices", "--limit", "26"],
            message: "--limit must be an integer from 1 through 25.",
          },
        ] as const
        for (const { args, message } of invalidOptions) {
          const result = await runCli(implementation, args, apiEnv(api))
          expect(result.exitCode).toBe(2)
          expect(result.stdout).toBe("")
          expect(JSON.parse(result.stderr)).toEqual({
            error: { code: "invalid_arguments", message },
          })
        }
        expect(api.requests).toHaveLength(0)

        const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-json-"))
        try {
          const invalidJsonPath = join(tempDir, "invalid.json")
          await writeFile(invalidJsonPath, "{not-json")
          const invalidJson = await runCli(
            implementation,
            ["objects", "query", "--file", invalidJsonPath],
            apiEnv(api)
          )
          expect(invalidJson.exitCode).toBe(2)
          expect(invalidJson.stdout).toBe("")
          expect(JSON.parse(invalidJson.stderr)).toEqual({
            error: {
              code: "invalid_json",
              message: `JSON file '${invalidJsonPath}' is not valid JSON.`,
            },
          })
        } finally {
          await rm(tempDir, { recursive: true, force: true })
        }

        const forbidden = await runCli(implementation, ["project", "show"], apiEnv(api))
        expect(forbidden.exitCode).toBe(3)
        expect(forbidden.stdout).toBe("")
        expect(JSON.parse(forbidden.stderr)).toEqual({
          error: {
            code: "project_forbidden",
            status: 403,
            message: "The project is not visible.",
            hint: "Use the current run-scoped project.",
            issues: [{ path: "$", code: "forbidden", message: "Project is not visible." }],
          },
        })
      } finally {
        api.close()
      }
    })

    test("looks up opaque ids with one refs request and never puts them in a URL", async () => {
      const api = startGraphApi()
      try {
        const primaryId = "github:issue:sixb-ai/sixb#297"
        const result = await runCli(
          implementation,
          ["objects", "get", "RepositoryIssue", primaryId],
          { ...apiEnv(api), SIXB_AUTH_TOKEN: "must-not-be-forwarded" }
        )

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        expect(JSON.parse(result.stdout).objects).toEqual([
          expect.objectContaining({ objectTypeId: "RepositoryIssue", primaryId }),
        ])
        expect(api.requests).toHaveLength(1)
        expect(api.requests[0]?.method).toBe("POST")
        expect(api.requests[0]?.url.pathname).toBe("/api/objects/query")
        expect(api.requests[0]?.url.href).not.toContain(encodeURIComponent(primaryId))
        expect(api.requests[0]?.headers.has("authorization")).toBe(false)
        expect(api.requests[0]?.body).toEqual({
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "RepositoryIssue", primaryId }],
          },
          includeTotal: false,
        })
      } finally {
        api.close()
      }
    })

    // Removal proof: in `objects.ts`, make `isQueryRequest` only check for `query` and run
    // `bun run generate:cli`; the text query's search string is then sent as the whole query.
    test("sends a text query as the query, though it has a query field of its own", async () => {
      const api = startGraphApi()
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-text-"))
      try {
        const text = {
          kind: "text",
          input: { kind: "start", objectTypeId: "RepositoryIssue" },
          query: "flaky",
          fields: ["title"],
        }
        const path = join(tempDir, "text.json")
        await writeFile(path, JSON.stringify(text))

        await runCli(implementation, ["objects", "query", "--file", path], apiEnv(api))
        await runCli(implementation, ["objects", "count", "--file", path], apiEnv(api))

        expect(api.requests.map((request) => request.body)).toEqual([
          { query: text, includeTotal: false },
          { query: text },
        ])

        // A facets request needs its wrapper, which the refusal spells out.
        const facets = await runCli(
          implementation,
          ["objects", "facets", "--file", path],
          apiEnv(api)
        )
        expect(facets.exitCode).toBe(2)
        expect(JSON.parse(facets.stderr).error.message).toContain('{"query": <query>, "facets":')

        // An argument a command does not take is named, with where its usage is. Reproduce:
        // put back the bare "Invalid arguments" in parseCommandArgs and regenerate the bundle.
        const extra = await runCli(
          implementation,
          ["objects", "facets", "Technician", "--file", path],
          apiEnv(api)
        )
        expect(JSON.parse(extra.stderr).error).toEqual({
          code: "invalid_arguments",
          message:
            "Invalid arguments for 'objects facets': it takes no arguments, not 1 ('Technician').",
          hint: "Run `sixb objects facets --help`.",
        })
      } finally {
        api.close()
        await rm(tempDir, { recursive: true, force: true })
      }
    })

    test("inspects a two-hop graph in two requests with compact defaults", async () => {
      const api = startGraphApi()
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        const output = JSON.parse(result.stdout)
        expect(output.object).toMatchObject({ objectTypeId: "Customer", primaryId: "customer-1" })
        expect(output.object.createdAt).toBeUndefined()
        expect(output.object.updatedAt).toBeUndefined()
        expect(output.objectTypes).toBeUndefined()
        expect(
          output.relatedObjects.map(
            (value: { objectTypeId: string; primaryId: string; distance: number }) => ({
              type: value.objectTypeId,
              id: value.primaryId,
              distance: value.distance,
            })
          )
        ).toEqual([
          { type: "ServiceCase", id: "case-1", distance: 1 },
          { type: "BuildingAlarm", id: "alarm-broad", distance: 2 },
          { type: "WorkOrder", id: "wo-1040", distance: 2 },
        ])
        expect(output.links).toHaveLength(3)
        expect(output.graph).toEqual({
          depth: 2,
          maxObjects: 20,
          maxLinks: 50,
          maxPages: 10,
          objectCount: 4,
          linkCount: 3,
          pagesRead: 2,
          linksExamined: 4,
          truncated: false,
          truncation: { objects: false, links: false, pages: false },
        })

        expect(api.requests.map((request) => request.url.pathname)).toEqual([
          "/api/objects/query/links",
          "/api/objects/query/links",
        ])
        expect(api.requests[0]?.body).toEqual({
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "Customer", primaryId: "customer-1" }],
          },
          direction: "both",
          includeObjects: true,
          pageSize: 50,
        })
        expect(api.requests[1]?.body).toEqual({
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "ServiceCase", primaryId: "case-1" }],
          },
          direction: "both",
          includeObjects: true,
          pageSize: 49,
        })
      } finally {
        api.close()
      }
    })

    test("stops graph pagination at its link budget", async () => {
      const api = startTestApi((request) => {
        if (request.method !== "POST" || request.url.pathname !== "/api/objects/query/links") {
          return undefined
        }
        return json({
          objects: [
            object("Customer", "customer-1", { customerId: "customer-1" }),
            object("ServiceCase", "case-1", { caseId: "case-1" }),
          ],
          links: [edge("ServiceCase", "case-1", "customer", "Customer", "customer-1")],
          hasMore: true,
          nextPageToken: "unread-page",
        })
      })
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1", "--depth", "1", "--max-links", "1"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(api.requests).toHaveLength(1)
        expect(api.requests[0]?.body).toMatchObject({ pageSize: 1 })
        expect(JSON.parse(result.stdout).graph).toMatchObject({
          linkCount: 1,
          pagesRead: 1,
          linksExamined: 1,
          truncated: true,
          truncation: { objects: false, links: true, pages: false },
        })
      } finally {
        api.close()
      }
    })

    test("rejects repeated graph page tokens instead of looping", async () => {
      const api = startTestApi((request) => {
        if (request.method !== "POST" || request.url.pathname !== "/api/objects/query/links") {
          return undefined
        }
        return json({
          objects: [object("Customer", "customer-1", { customerId: "customer-1" })],
          links: [],
          hasMore: true,
          nextPageToken: "repeated-token",
        })
      })
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1", "--depth", "1"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(3)
        expect(api.requests).toHaveLength(2)
        expect(JSON.parse(result.stderr)).toEqual({
          error: {
            code: "invalid_api_response",
            message: "The object-links API repeated a nextPageToken while inspecting the graph.",
          },
        })
      } finally {
        api.close()
      }
    })

    test("stops graph pagination at its request budget", async () => {
      let page = 0
      const api = startTestApi((request) => {
        if (request.method !== "POST" || request.url.pathname !== "/api/objects/query/links") {
          return undefined
        }
        page += 1
        return json({
          objects: [object("Customer", "customer-1", { customerId: "customer-1" })],
          links: [],
          hasMore: true,
          nextPageToken: `page-${page}`,
        })
      })
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1", "--depth", "1"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(api.requests).toHaveLength(10)
        expect(JSON.parse(result.stdout).graph).toMatchObject({
          pagesRead: 10,
          linksExamined: 0,
          truncated: true,
          truncation: { objects: false, links: false, pages: true },
        })
      } finally {
        api.close()
      }
    })

    test("uses an exact refs query when graph depth is zero", async () => {
      const api = startGraphApi()
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1", "--depth", "0"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(api.requests).toHaveLength(1)
        expect(api.requests[0]?.url.pathname).toBe("/api/objects/query")
        expect(JSON.parse(result.stdout).graph).toMatchObject({
          depth: 0,
          pagesRead: 0,
          linksExamined: 0,
          truncated: false,
        })
      } finally {
        api.close()
      }
    })

    test("adds timestamps and only encountered ontology definitions with --full", async () => {
      const api = startGraphApi()
      try {
        const result = await runCli(
          implementation,
          ["objects", "inspect", "Customer", "customer-1", "--full"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        const output = JSON.parse(result.stdout)
        expect(output.object.createdAt).toBe("2026-01-01T00:00:00.000Z")
        expect(output.relatedObjects[0].updatedAt).toBe("2026-01-02T00:00:00.000Z")
        expect(output.objectTypes.map((type: { id: string }) => type.id)).toEqual([
          "BuildingAlarm",
          "Customer",
          "ServiceCase",
          "WorkOrder",
        ])
        expect(
          output.objectTypes.find((type: { id: string }) => type.id === "ServiceCase").actions
        ).toEqual([
          {
            id: "dispatch-work-order",
            name: "Dispatch work order",
            description: "Dispatch field work",
          },
        ])
        expect(
          api.requests.filter((request) => request.url.pathname === "/api/object-types")
        ).toHaveLength(0)
        expect(api.requests).toHaveLength(6)
      } finally {
        api.close()
      }
    })

    test("reads links through the object-set terminal with both directions by default", async () => {
      const api = startGraphApi()
      try {
        const primaryId = "github:issue:sixb-ai/sixb#297"
        const result = await runCli(
          implementation,
          ["objects", "links", "RepositoryIssue", primaryId],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        expect(JSON.parse(result.stdout)).toEqual({ objects: [], links: [], hasMore: false })
        expect(api.requests).toHaveLength(1)
        expect(api.requests[0]?.url.pathname).toBe("/api/objects/query/links")
        expect(api.requests[0]?.url.href).not.toContain(encodeURIComponent(primaryId))
        expect(api.requests[0]?.body).toEqual({
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "RepositoryIssue", primaryId }],
          },
          direction: "both",
          includeObjects: false,
          pageSize: 100,
        })
      } finally {
        api.close()
      }
    })

    test("keeps ontology listing compact unless full definitions are requested", async () => {
      const api = startGraphApi()
      try {
        const compact = await runCli(implementation, ["ontology", "list"], apiEnv(api))
        const full = await runCli(implementation, ["ontology", "list", "--full"], apiEnv(api))

        expect(compact.exitCode).toBe(0)
        expect(full.exitCode).toBe(0)
        const compactTypes = JSON.parse(compact.stdout)
        expect(compactTypes[0]).toEqual({
          id: "BuildingAlarm",
          name: "Building alarm",
          description: "An alarm",
          primaryPropertyId: "alarmId",
          links: [],
          actions: [],
        })
        expect(compactTypes[0].properties).toBeUndefined()
        const vectorProfiles = Object.fromEntries(
          compactTypes.map((type: { id: string; vectorProfiles?: string[] }) => [
            type.id,
            type.vectorProfiles,
          ])
        )
        expect(vectorProfiles.Product).toEqual(["content"])
        expect(vectorProfiles.SupportArticle).toEqual(["body", "title"])
        expect(vectorProfiles.Customer).toBeUndefined()
        expect(JSON.parse(full.stdout)[0].properties[0]).toMatchObject({
          id: "alarmId",
          primary: true,
        })
      } finally {
        api.close()
      }
    })

    test("runs semantic search as one vector query on the type's declared profile", async () => {
      const api = startTestApi((request) => {
        if (request.method === "GET" && request.url.pathname.startsWith("/api/object-types/")) {
          const objectTypeId = decodeURIComponent(
            request.url.pathname.slice("/api/object-types/".length)
          )
          const definition = objectTypes.find((value) => value.id === objectTypeId)
          return definition ? json(definition) : json({ error: "Object type not found" }, 404)
        }
        if (request.method === "POST" && request.url.pathname === "/api/objects/query") {
          return json({
            objects: [{ ...object("Product", "sku-1", { sku: "sku-1" }), score: 0.91 }],
            hasMore: false,
          })
        }
      })
      try {
        const single = await runCli(
          implementation,
          ["objects", "search", "waterproof trail shoes", "--type", "Product", "--limit", "5"],
          apiEnv(api)
        )
        expect(single.exitCode).toBe(0)
        expect(single.stderr).toBe("")
        expect(JSON.parse(single.stdout).objects[0]).toMatchObject({
          primaryId: "sku-1",
          score: 0.91,
        })
        expect(api.requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
          "GET /api/object-types/Product",
          "POST /api/objects/query",
        ])
        expect(api.requests[1]?.body).toEqual({
          query: {
            kind: "vector",
            input: { kind: "start", objectTypeId: "Product" },
            vector: "waterproof trail shoes",
            profile: "content",
            k: 5,
          },
          includeTotal: false,
        })

        const chosen = await runCli(
          implementation,
          [
            "objects",
            "search",
            "reset password",
            "--type",
            "SupportArticle",
            "--vector-profile=title",
          ],
          apiEnv(api)
        )
        expect(chosen.exitCode).toBe(0)
        expect(asRecord(asRecord(api.requests.at(-1)?.body).query)).toMatchObject({
          profile: "title",
          k: 20,
        })

        api.requests.length = 0
        const refusals = [
          {
            args: ["objects", "search", "reset password", "--type", "SupportArticle"],
            error: {
              message:
                "SupportArticle has vector profiles body, title. Pass --vector-profile <name>.",
            },
          },
          {
            args: ["objects", "search", "shoes", "--type", "Product", "--vector-profile", "body"],
            error: { message: "Product has no vector profile 'body'. Use content." },
          },
          {
            args: ["objects", "search", "northline", "--type", "Customer", "--vector-profile=x"],
            error: { message: "Customer has no vector profile to pass --vector-profile for." },
          },
        ] as const
        for (const { args, error } of refusals) {
          const result = await runCli(implementation, args, apiEnv(api))
          expect(result.exitCode).toBe(2)
          expect(result.stdout).toBe("")
          expect(JSON.parse(result.stderr)).toEqual({
            error: { code: "invalid_arguments", ...error },
          })
        }
        // Each refusal reads the type definition and never issues a query.
        expect(api.requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET"])

        // Removal proof: fail again in objectsSearch when the type has no vector profile; the
        // search exits 2 without a query.
        api.requests.length = 0
        const textual = await runCli(
          implementation,
          ["objects", "search", "northline", "--type", "Customer"],
          apiEnv(api)
        )
        expect(textual.exitCode).toBe(0)
        expect(api.requests.at(-1)?.body).toEqual({
          query: {
            kind: "limit",
            input: {
              kind: "text",
              input: { kind: "start", objectTypeId: "Customer" },
              query: "northline",
            },
            limit: 20,
          },
          includeTotal: false,
        })
      } finally {
        api.close()
      }
    })

    test("maps the remaining high-level commands to their gateway routes", async () => {
      const api = startTestApi((request) => {
        if (request.url.pathname.endsWith("/content")) {
          return new Response("downloaded bytes")
        }
        if (request.method === "GET" && request.url.pathname === "/api/actions") {
          return json([
            { id: "customer-action", objectTypeId: "Customer" },
            { id: "other-action", objectTypeId: "Other" },
          ])
        }
        return json({ ok: true })
      })
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-surface-"))
      try {
        const queryPath = join(tempDir, "query.json")
        const facetsPath = join(tempDir, "facets.json")
        const dataPath = join(tempDir, "data.json")
        const uploadPath = join(tempDir, "upload.txt")
        const downloadPath = join(tempDir, "download.txt")
        await Promise.all([
          writeFile(queryPath, '{"kind":"start","objectTypeId":"Customer"}'),
          writeFile(facetsPath, '{"query":{"kind":"start","objectTypeId":"Customer"},"facets":[]}'),
          writeFile(dataPath, '{"value":"sent"}'),
          writeFile(uploadPath, "upload contents"),
        ])

        const commands = [
          ["objects", "list", "--type", "Customer", "--updated-after", "2026-01-01T00:00:00Z"],
          ["objects", "search", "north line", "--limit", "4"],
          ["objects", "query", "--file", queryPath, "--include-total"],
          ["objects", "count", "--file", queryPath],
          ["objects", "exists", "--file", queryPath],
          ["objects", "facets", "--file", facetsPath],
          ["telemetry", "latest", "Device", "fan/1", "rpm"],
          [
            "telemetry",
            "history",
            "Device",
            "fan/1",
            "rpm",
            "--limit",
            "5",
            "--from",
            "2026-01-01T00:00:00Z",
            "--to",
            "2026-01-02T00:00:00+00:00",
          ],
          ["telemetry", "query", "--file", dataPath],
          ["actions", "list", "--type", "Customer"],
          ["actions", "get", "dispatch/work"],
          [
            "actions",
            "request",
            "dispatch/work",
            "--subject-type",
            "Customer",
            "--subject-id",
            "customer/1",
            "--file",
            dataPath,
            "--run-id",
            "run-1",
          ],
          [
            "action-runs",
            "list",
            "--action",
            "dispatch/work",
            "--status",
            "succeeded",
            "--started-after",
            "2026-01-01T00:00:00Z",
          ],
          ["action-runs", "get", "run/1"],
          ["files", "upload", uploadPath, "--logical-path", "reports/upload.txt"],
          [
            "files",
            "download",
            "object",
            "Customer",
            "customer/1",
            "--path",
            "/properties/report",
            "--output",
            downloadPath,
          ],
          ["workflows", "list"],
          ["workflows", "get", "customer/review"],
          ["workflows", "start", "customer/review", "--file", dataPath],
          [
            "workflow-runs",
            "list",
            "--workflow",
            "customer/review",
            "--limit",
            "3",
            "--started-before",
            "2026-01-02T00:00:00Z",
          ],
          ["workflow-runs", "get", "workflow/run-1"],
          [
            "files",
            "download",
            "artifact",
            "art_1",
            "2",
            "--path",
            "media/intro.mp4",
            "--output",
            downloadPath,
          ],
        ] as const

        for (const args of commands) {
          const result = await runCli(implementation, args, apiEnv(api))
          expect(result.exitCode).toBe(0)
          expect(result.stderr).toBe("")
        }

        expect(await readFile(downloadPath, "utf8")).toBe("downloaded bytes")
        expect(api.requests.map((request) => request.url.pathname)).toEqual([
          "/api/objects",
          "/api/objects/search",
          "/api/objects/query",
          "/api/objects/query/count",
          "/api/objects/query/exists",
          "/api/objects/query/facets",
          "/api/objects/Device/fan%2F1/telemetry/rpm/latest",
          "/api/objects/Device/fan%2F1/telemetry/rpm/history",
          "/api/telemetry/history",
          "/api/actions",
          "/api/actions/dispatch%2Fwork",
          "/api/actions/dispatch%2Fwork",
          "/api/action-runs",
          "/api/action-runs/run%2F1",
          "/api/files",
          "/api/objects/Customer/customer%2F1/files/content",
          "/api/workflows",
          "/api/workflows/customer%2Freview",
          "/api/workflows/customer%2Freview/runs",
          "/api/workflow-runs",
          "/api/workflow-runs/workflow%2Frun-1",
          "/api/artifacts/art_1/versions/2/content",
        ])
        expect(api.requests.at(-1)?.url.searchParams.get("path")).toBe("media/intro.mp4")
        expect(api.requests[0]?.url.searchParams.get("objectTypeId")).toBe("Customer")
        expect(api.requests[0]?.url.searchParams.get("limit")).toBe("20")
        expect(api.requests[0]?.url.searchParams.get("orderBy")).toBe("updatedAt")
        expect(api.requests[0]?.url.searchParams.get("order")).toBe("desc")
        expect(api.requests[0]?.url.searchParams.get("updatedAfter")).toBe("2026-01-01T00:00:00Z")
        expect(api.requests[1]?.url.searchParams.get("q")).toBe("north line")
        expect(api.requests[1]?.url.searchParams.get("limit")).toBe("4")
        expect(api.requests[2]?.body).toEqual({
          query: { kind: "start", objectTypeId: "Customer" },
          includeTotal: true,
        })
        expect(api.requests[11]?.body).toEqual({
          params: { value: "sent" },
          subject: { kind: "object", objectTypeId: "Customer", primaryId: "customer/1" },
          runId: "run-1",
        })
        expect(api.requests[7]?.url.searchParams.get("limit")).toBe("5")
        expect(api.requests[7]?.url.searchParams.get("order")).toBe("desc")
        expect(api.requests[7]?.url.searchParams.get("from")).toBe("2026-01-01T00:00:00Z")
        expect(api.requests[7]?.url.searchParams.get("to")).toBe("2026-01-02T00:00:00+00:00")
        expect(api.requests[8]?.body).toEqual({
          value: "sent",
          limitPerSeries: 100,
          order: "desc",
        })
        expect(api.requests[12]?.url.searchParams.get("limit")).toBe("20")
        expect(api.requests[12]?.url.searchParams.get("order")).toBe("desc")
        expect(api.requests[12]?.url.searchParams.get("startedAfter")).toBe("2026-01-01T00:00:00Z")
        expect(api.requests[18]?.body).toEqual({
          input: { value: "sent" },
          runId: expect.stringMatching(/^run_/),
        })
        expect(api.requests[19]?.url.searchParams.get("limit")).toBe("3")
        expect(api.requests[19]?.url.searchParams.get("order")).toBe("desc")
        expect(api.requests[19]?.url.searchParams.get("startedBefore")).toBe("2026-01-02T00:00:00Z")
      } finally {
        api.close()
        await rm(tempDir, { recursive: true, force: true })
      }
    })

    test("searches earlier conversations and reads one of them", async () => {
      const api = startTestApi((request) => {
        if (request.method === "POST" && request.url.pathname === "/api/agent-threads/search") {
          return json({
            conversations: [
              {
                thread: { id: "thread/1", createdAt: "2026-11-20T15:04:00.000Z", shared: false },
                score: 0.8,
                turns: [
                  {
                    messageId: "msg_1",
                    firstSeq: 1,
                    lastSeq: 2,
                    at: "2026-11-20T15:04:00.000Z",
                    score: 0.8,
                    excerpt: "Request: Draft the reminder.",
                    artifacts: [],
                  },
                ],
              },
            ],
          })
        }
        if (request.url.pathname === "/api/agent-threads/thread%2F1/messages") {
          return json({
            messages: [{ seq: 1, role: "user", parts: [{ type: "text", text: "Draft it." }] }],
            authors: [],
            hasMore: false,
            total: 2,
          })
        }
      })
      try {
        const found = await runCli(
          implementation,
          ["threads", "search", "the reminder", "--since", "2026-11-01"],
          apiEnv(api)
        )
        expect(found.exitCode).toBe(0)
        expect(found.stderr).toBe("")
        expect(found.stdout).toContain("── thread/1 · untitled")

        const read = await runCli(
          implementation,
          ["threads", "messages", "thread/1", "--seq", "1"],
          {
            ...apiEnv(api),
            SIXB_THREAD_ID: "thread_own",
          }
        )
        expect(read.exitCode).toBe(0)
        expect(read.stderr).toBe("")
        expect(read.stdout).toContain("── #1 user\nDraft it.")

        expect(api.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([
          "POST /api/agent-threads/search",
          "GET /api/agent-threads/thread%2F1/messages",
        ])
        expect(api.requests[0]?.body).toEqual({
          text: "the reminder",
          since: "2026-11-01T00:00:00.000Z",
        })
      } finally {
        api.close()
      }
    })

    test("prints the finished Action run the request returns", async () => {
      const run = {
        id: "act/opaque",
        actionId: "dispatch/work",
        status: "failed",
        error: { code: "action.phase_failed", message: "Dispatch was refused." },
      }
      const api = startTestApi((request) => {
        if (request.method === "POST" && request.url.pathname === "/api/actions/dispatch%2Fwork") {
          return json(run)
        }
      })
      try {
        const result = await runCli(
          implementation,
          ["actions", "request", "dispatch/work", "--run-id", "act/opaque"],
          apiEnv(api)
        )

        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe("")
        expect(JSON.parse(result.stdout)).toEqual(run)
        expect(api.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([
          "POST /api/actions/dispatch%2Fwork",
        ])
        expect(api.requests[0]?.body).toEqual({ params: {}, runId: "act/opaque" })
      } finally {
        api.close()
      }
    })

    // Reproduce: throw the API's error as it is in the actions request command, and regenerate
    // the bundle; the hint is missing.
    test("says how to name an Action's subject when the API asks for one", async () => {
      const message =
        "Action 'acknowledge' requires an object subject: name the ServiceCase it acts on, by its object type and primary id."
      const api = startTestApi((request) => {
        if (request.method === "POST" && request.url.pathname === "/api/actions/acknowledge") {
          return json({ error: message }, 400)
        }
      })
      try {
        const result = await runCli(
          implementation,
          ["actions", "request", "acknowledge"],
          apiEnv(api)
        )

        expect(JSON.parse(result.stderr).error).toMatchObject({
          message,
          hint: "Name it with --subject-type <type> --subject-id <id>: the --file JSON holds only its params.",
        })
      } finally {
        api.close()
      }
    })

    test("streams downloads to a temporary file before publishing the destination", async () => {
      // Regression guard: regenerate the artifact after replacing the streaming pipeline in
      // ApiClient.download with response.arrayBuffer(); no temporary file appears and this fails.
      const firstChunk = new TextEncoder().encode("a".repeat(128 * 1024))
      const finalChunk = new TextEncoder().encode("complete")
      let releaseResponse = () => {}
      const responseReleased = new Promise<void>((resolve) => {
        releaseResponse = resolve
      })
      let markResponseStarted = () => {}
      const responseStarted = new Promise<void>((resolve) => {
        markResponseStarted = resolve
      })
      const api = startTestApi((request) => {
        if (!request.url.pathname.endsWith("/files/content")) return undefined
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(firstChunk)
              markResponseStarted()
              responseReleased.then(() => {
                controller.enqueue(finalChunk)
                controller.close()
              })
            },
          })
        )
      })
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-stream-"))
      const outputPath = join(tempDir, "download.bin")
      const resultPromise = runCli(
        implementation,
        [
          "files",
          "download",
          "workflow-run",
          "run-1",
          "--path",
          "/output/file",
          "--output",
          outputPath,
        ],
        apiEnv(api)
      )

      try {
        await responseStarted
        const temporaryPath = await waitForTemporaryDownload(tempDir, ".download.bin.sixb-")
        expect((await readFile(temporaryPath)).byteLength).toBeGreaterThan(0)
        expect((await readdir(tempDir)).includes("download.bin")).toBe(false)

        releaseResponse()
        const result = await resultPromise
        expect(result.exitCode).toBe(0)
        expect((await readFile(outputPath)).byteLength).toBe(
          firstChunk.byteLength + finalChunk.byteLength
        )
        expect(
          (await readdir(tempDir)).some((name) => name.startsWith(".download.bin.sixb-"))
        ).toBe(false)
      } finally {
        releaseResponse()
        await resultPromise.catch(() => {})
        api.close()
        await rm(tempDir, { recursive: true, force: true })
      }
    })

    test("refuses origin and header overrides before any request", async () => {
      const api = startGraphApi()
      try {
        const originFlag = await runCli(
          implementation,
          ["project", "show", "--origin", "https://attacker.invalid"],
          apiEnv(api)
        )
        expect(originFlag.exitCode).toBe(2)

        const headerFlag = await runCli(
          implementation,
          ["project", "show", "--header", "Authorization: secret"],
          apiEnv(api)
        )
        expect(headerFlag.exitCode).toBe(2)
        expect(api.requests).toHaveLength(0)
      } finally {
        api.close()
      }
    })
  })
}

async function runCli(
  implementation: SandboxCliContractImplementation,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {}
): Promise<CliResult> {
  return implementation.run(args, env)
}

/** Bounds each child process: a CLI that leaves a timer or handle open never exits by itself. */
const PROCESS_TIMEOUT_MS = 10_000

/**
 * What the in-process contract cannot show: the runtime's own exit status, stdio, fetch, form
 * upload, and stream pipeline, from a child process of that runtime, and that each command family
 * runs on it and exits.
 */
export function runSandboxCliProcessSmoke(runtime: SandboxCliProcess): void {
  test(
    `keeps exit codes, stdio, requests, uploads, and downloads on ${runtime.runtime}${
      runtime.overUnixSocket ? " over a Unix socket" : ""
    }`,
    async () => {
      const actionRun = { id: "run-1", actionId: "dispatch-work-order", status: "succeeded" }
      const workflowRun = { id: "workflow-run-1", workflowId: "review-case", status: "running" }
      const latest = { at: "2026-01-01T00:00:00.000Z", value: 1200 }
      const api = startTestApi(
        (request) => {
          if (request.url.pathname.endsWith("/files/content"))
            return new Response("downloaded bytes")
          switch (`${request.method} ${request.url.pathname}`) {
            case "POST /api/files":
              return json({ ok: true })
            case "GET /api/objects/Device/fan-1/telemetry/rpm/latest":
              return json(latest)
            case "POST /api/actions/dispatch-work-order":
              return json(actionRun)
            case "POST /api/workflows/review-case/runs":
              return json(workflowRun)
          }
          return graphApi(request)
        },
        { overUnixSocket: runtime.overUnixSocket ?? false }
      )
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-process-"))
      try {
        const uploadPath = join(tempDir, "upload.txt")
        const downloadPath = join(tempDir, "download.txt")
        const queryPath = join(tempDir, "query.json")
        const dataPath = join(tempDir, "data.json")
        await Promise.all([
          writeFile(uploadPath, "upload contents"),
          writeFile(
            queryPath,
            '{"kind":"refs","refs":[{"objectTypeId":"WorkOrder","primaryId":"wo-1040"}]}'
          ),
          writeFile(dataPath, '{"value":"sent"}'),
        ])
        const env = withoutLocalConnection(join(tempDir, "config"), apiEnv(api))
        const run = (...args: string[]) => runCommand([...runtime.command, ...args], env)

        const [
          version,
          status,
          invalid,
          missing,
          get,
          upload,
          download,
          query,
          inspect,
          search,
          telemetry,
          action,
          workflow,
        ] = await Promise.all([
          run("--version"),
          run("status"),
          run("objects", "inspect", "Customer", "customer-1", "--depth", "9"),
          run("workflows", "get", "missing"),
          run("objects", "get", "Customer", "customer-1"),
          run("files", "upload", uploadPath),
          run(
            "files",
            "download",
            "workflow-run",
            "run-1",
            "--path",
            "/out",
            "--output",
            downloadPath
          ),
          run("objects", "query", "--file", queryPath),
          run("objects", "inspect", "Customer", "customer-1"),
          run("objects", "search", "trail shoes", "--type", "Product", "--limit", "5"),
          run("telemetry", "latest", "Device", "fan-1", "rpm"),
          run(
            "actions",
            "request",
            "dispatch-work-order",
            "--subject-type",
            "ServiceCase",
            "--subject-id",
            "case-1",
            "--file",
            dataPath
          ),
          run("workflows", "start", "review-case", "--file", dataPath),
        ])

        expect(version).toEqual({ exitCode: 0, stdout: `${runtime.version}\n`, stderr: "" })
        expect(status).toMatchObject({ exitCode: 0, stderr: "" })
        expect(JSON.parse(status.stdout).runtime.name).toBe(runtime.runtime)
        expect(invalid).toMatchObject({ exitCode: 2, stdout: "" })
        expect(JSON.parse(invalid.stderr).error.code).toBe("invalid_arguments")
        expect(missing).toMatchObject({ exitCode: 3, stdout: "" })
        expect(JSON.parse(missing.stderr).error).toMatchObject({ code: "http_error", status: 404 })
        const succeeded = [
          get,
          upload,
          download,
          query,
          inspect,
          search,
          telemetry,
          action,
          workflow,
        ]
        for (const result of succeeded) {
          expect(result).toMatchObject({ exitCode: 0, stderr: "" })
        }
        const queries = api.requests
          .filter((request) => request.url.pathname === "/api/objects/query")
          .map((request) => request.body)
        expect(queries).toContainEqual({
          query: { kind: "refs", refs: [{ objectTypeId: "Customer", primaryId: "customer-1" }] },
          includeTotal: false,
        })
        expect(JSON.parse(query.stdout).objects).toEqual([
          expect.objectContaining({ objectTypeId: "WorkOrder", primaryId: "wo-1040" }),
        ])
        expect(JSON.parse(inspect.stdout).graph).toMatchObject({ objectCount: 4, linkCount: 3 })
        expect(JSON.parse(search.stdout)).toMatchObject({ objects: [], hasMore: false })
        expect(queries).toContainEqual(
          expect.objectContaining({
            query: expect.objectContaining({ kind: "vector", profile: "content", k: 5 }),
          })
        )
        expect(JSON.parse(telemetry.stdout)).toEqual(latest)
        expect(JSON.parse(action.stdout)).toEqual(actionRun)
        expect(JSON.parse(workflow.stdout)).toEqual(workflowRun)
        const bodyOf = (pathname: string) =>
          api.requests.find((request) => request.url.pathname === pathname)?.body
        expect(bodyOf("/api/actions/dispatch-work-order")).toMatchObject({
          params: { value: "sent" },
          subject: { kind: "object", objectTypeId: "ServiceCase", primaryId: "case-1" },
        })
        expect(bodyOf("/api/workflows/review-case/runs")).toEqual({
          input: { value: "sent" },
          runId: expect.stringMatching(/^run_/),
        })
        expect(String(bodyOf("/api/files"))).toContain("upload contents")
        expect(await readFile(downloadPath, "utf8")).toBe("downloaded bytes")
        expect((await readdir(tempDir)).sort()).toEqual([
          "data.json",
          "download.txt",
          "query.json",
          "upload.txt",
        ])
      } finally {
        api.close()
        await rm(tempDir, { recursive: true, force: true })
      }
    },
    PROCESS_TIMEOUT_MS + 5_000
  )

  // To check, send every file through `api.upload` again: the API answers a file past the
  // simple-upload ceiling with 413, and nothing reaches the staged routes.
  test(
    `uploads a file past the simple-upload ceiling staged, from disk, on ${runtime.runtime}${
      runtime.overUnixSocket ? " over a Unix socket" : ""
    }`,
    async () => {
      const sizeBytes = 25 * 1024 * 1024 + 1
      const fileRef = { blobId: "blob_staged", digest: "sha256:staged", sizeBytes }
      const api = startTestApi(
        (request) => {
          switch (`${request.method} ${request.url.pathname}`) {
            case "POST /api/files/uploads":
              return json({
                strategy: "server",
                uploadId: "upload_1",
                method: "PUT",
                url: "/api/files/uploads/upload_1/content",
                expiresAt: "2099-01-01T00:00:00.000Z",
              })
            case "PUT /api/files/uploads/upload_1/content":
              return json({ success: true })
            case "POST /api/files/uploads/upload_1/complete":
              return json(fileRef)
          }
          return undefined
        },
        { overUnixSocket: runtime.overUnixSocket ?? false }
      )
      const tempDir = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-upload-"))
      try {
        const uploadPath = join(tempDir, "recording.txt")
        const contents = "0123456789abcdef".repeat(Math.ceil(sizeBytes / 16)).slice(0, sizeBytes)
        await writeFile(uploadPath, contents)
        const digest = `sha256:${new Bun.CryptoHasher("sha256").update(contents).digest("hex")}`

        const result = await runCommand(
          [...runtime.command, "files", "upload", uploadPath],
          withoutLocalConnection(join(tempDir, "config"), apiEnv(api))
        )

        expect(result).toMatchObject({ exitCode: 0, stderr: "" })
        expect(JSON.parse(result.stdout)).toEqual(fileRef)
        expect(api.requests.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([
          "POST /api/files/uploads",
          "PUT /api/files/uploads/upload_1/content",
          "POST /api/files/uploads/upload_1/complete",
        ])
        const [created, content, completed] = api.requests
        // The server chooses the staged upload strategy (run tokens default to server-routed).
        expect(created?.body).toEqual({
          fileName: "recording.txt",
          sizeBytes,
          digest,
        })
        expect(content?.body).toBe(contents)
        expect(completed?.body).toEqual({ digest, sizeBytes })
      } finally {
        api.close()
        await rm(tempDir, { recursive: true, force: true })
      }
    },
    PROCESS_TIMEOUT_MS + 5_000
  )
}

async function runCommand(
  command: readonly string[],
  env: Readonly<Record<string, string>>
): Promise<CliResult> {
  const child = Bun.spawn({
    cmd: [...command],
    env: { ...globalThis.process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const killTimer = setTimeout(() => {
    timedOut = true
    child.kill("SIGKILL")
  }, PROCESS_TIMEOUT_MS)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (timedOut) {
      throw new Error(
        `'${command.slice(1).join(" ")}' did not exit within ${PROCESS_TIMEOUT_MS}ms and was killed.`
      )
    }
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(killTimer)
  }
}

function startGraphApi(): TestApi {
  return startTestApi(graphApi)
}

function graphApi(request: RecordedRequest): Response | undefined {
  if (request.method === "GET" && request.url.pathname === "/api/project") {
    return json({ id: "contract-project", name: "Contract project" })
  }
  if (request.method === "GET" && request.url.pathname === "/api/object-types") {
    return json(objectTypes)
  }
  if (request.method === "GET" && request.url.pathname.startsWith("/api/object-types/")) {
    const objectTypeId = decodeURIComponent(request.url.pathname.slice("/api/object-types/".length))
    const definition = objectTypes.find((value) => value.id === objectTypeId)
    return definition ? json(definition) : json({ error: "Object type not found" }, 404)
  }
  if (request.method === "POST" && request.url.pathname === "/api/objects/query") {
    const body = asRecord(request.body)
    const query = asRecord(body.query)
    const refs = query.kind === "refs" ? asRecords(query.refs) : []
    return json({
      objects: refs.flatMap((ref) => {
        const row = findObject(String(ref.objectTypeId), String(ref.primaryId))
        return row ? [row] : []
      }),
      hasMore: false,
      plan: { mode: "pushdown", steps: [] },
    })
  }
  if (request.method === "POST" && request.url.pathname === "/api/objects/query/links") {
    const body = asRecord(request.body)
    const query = asRecord(body.query)
    const refs = query.kind === "refs" ? asRecords(query.refs) : []
    const selected = new Set(
      refs.map((ref) => identity(String(ref.objectTypeId), String(ref.primaryId)))
    )
    const direction = String(body.direction ?? "both")
    const linkId = typeof body.linkId === "string" ? body.linkId : undefined
    const incident = links.filter((link) => {
      const outgoing = selected.has(identity(link.source.objectTypeId, link.source.primaryId))
      const incoming = selected.has(identity(link.target.objectTypeId, link.target.primaryId))
      const matchesDirection =
        direction === "outgoing"
          ? outgoing
          : direction === "incoming"
            ? incoming
            : outgoing || incoming
      return matchesDirection && (linkId === undefined || link.linkId === linkId)
    })
    const responseObjects = new Map<string, (typeof objects)[number]>()
    if (body.includeObjects === true) {
      for (const ref of refs) {
        const row = findObject(String(ref.objectTypeId), String(ref.primaryId))
        if (row) responseObjects.set(identity(row.objectTypeId, row.primaryId), row)
      }
      for (const link of incident) {
        for (const ref of [link.source, link.target]) {
          const row = findObject(ref.objectTypeId, ref.primaryId)
          if (row) responseObjects.set(identity(row.objectTypeId, row.primaryId), row)
        }
      }
    }
    return json({ objects: [...responseObjects.values()], links: incident, hasMore: false })
  }
}

function startTestApi(
  handler: TestApiHandler,
  options: { readonly overUnixSocket?: boolean } = {}
): TestApi {
  const requests: RecordedRequest[] = []
  const fetch = async (request: Request): Promise<Response> => {
    const contentType = request.headers.get("content-type") ?? ""
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : contentType.includes("application/json")
          ? await request.json()
          : await request.text()
    const recorded = {
      method: request.method,
      url: new URL(request.url),
      headers: new Headers(request.headers),
      body,
    }
    requests.push(recorded)
    return (await handler(recorded)) ?? json({ error: "Unexpected contract request" }, 404)
  }
  if (options.overUnixSocket) {
    // Under /tmp: a socket's path must fit in about 100 bytes.
    const directory = mkdtempSync("/tmp/sixb-sandbox-cli-")
    const socket = join(directory, "api.sock")
    const server = Bun.serve({ unix: socket, fetch })
    return {
      baseUrl: `unix:${socket}`,
      requests,
      close: () => {
        server.stop(true)
        rmSync(directory, { recursive: true, force: true })
      },
    }
  }
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch })
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    close: () => server.stop(true),
  }
}

/**
 * The environment a run gets, with no connection from the machine running the tests: its saved
 * profiles and `SIXB_*` variables would pick the instance, and a profile whose sign-in has expired
 * renews it over the network before the command reads its arguments.
 *
 * Reproduce: return `env` alone, and run the suites with `XDG_CONFIG_HOME` naming a config whose
 * current profile has an expired sign-in at an address nothing answers; two contract tests fail.
 */
function withoutLocalConnection(
  configHome: string,
  env: Readonly<Record<string, string>>
): Readonly<Record<string, string>> {
  return {
    XDG_CONFIG_HOME: configHome,
    SIXB_API_URL: "",
    SIXB_API_TOKEN: "",
    SIXB_PROFILE: "",
    SIXB_RUN_ID: "",
    ...env,
  }
}

function apiEnv(api: TestApi): Readonly<Record<string, string>> {
  return { SIXB_API_URL: api.baseUrl }
}

async function waitForTemporaryDownload(directory: string, prefix: string): Promise<string> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const name = (await readdir(directory)).find((entry) => entry.startsWith(prefix))
    if (name) {
      const path = join(directory, name)
      if ((await stat(path)).size > 0) return path
    }
    await Bun.sleep(10)
  }
  throw new Error(`No populated streamed download temporary file appeared within 2000ms.`)
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function object(objectTypeId: string, primaryId: string, properties: Record<string, unknown>) {
  return {
    objectTypeId,
    primaryId,
    properties,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  }
}

function edge(
  sourceTypeId: string,
  sourceId: string,
  linkId: string,
  targetTypeId: string,
  targetId: string
) {
  return {
    source: { objectTypeId: sourceTypeId, primaryId: sourceId },
    linkId,
    target: { objectTypeId: targetTypeId, primaryId: targetId },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  }
}

function vectorProfile(source: readonly string[]) {
  return {
    source,
    model: { providerId: "test", modelId: "embedding", dimensions: 3 },
  }
}

function identity(objectTypeId: string, primaryId: string): string {
  return JSON.stringify([objectTypeId, primaryId])
}

function findObject(objectTypeId: string, primaryId: string) {
  return objects.find(
    (value) => value.objectTypeId === objectTypeId && value.primaryId === primaryId
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : []
}
