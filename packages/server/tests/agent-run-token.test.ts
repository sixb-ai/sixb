import { describe, expect, setSystemTime, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  agent,
  type AuthorizablePrincipal,
  type AuthorizationContext,
  can,
  change,
  col,
  defineAction,
  defineDataset,
  defineGroup,
  defineObjectType,
  defineRole,
  defineWorkflow,
  defineWorkflowStep,
  type EmbeddingModel,
  type FileRef,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  link,
  param,
  project,
  prop,
  ref,
  SixbHost,
  SYSTEM_PRINCIPAL,
  userRef,
} from "@sixb/core"
import {
  type BlobStorage,
  type BlobUploadSession,
  computeBlobDigest,
  type CreateBlobUploadInput,
  type DirectUploadBlobStorage,
} from "@sixb/core/blob-storage/server"
import { createInheritedAgentExecutionRecord } from "@sixb/core/internal/agent-execution"
import {
  agentTurnVectorConfiguration,
  createAgentRunExecutionToken,
  createAgentRunToken,
} from "@sixb/core/internal/agents"
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import type { ImageModel, LanguageModel, ModelCatalogInput } from "@sixb/core/models"
import {
  AGENT_APPROVAL_MODES,
  type AgentApprovalMode,
  type AgentApprovalRecord,
  type UserPrincipal,
} from "@sixb/core/storage"
import {
  createTestAgentExecution,
  createTestSixb,
  createTestWorkflowExecution,
  startTestWorkflowRun,
} from "@sixb/core/testing"
import { Elysia } from "elysia"
import { registerAgentApprovalRoutes } from "../src/routes/agent-approvals"
import { registerAgentRoutes } from "../src/routes/agents"
import { createSixbApi, SixbServer } from "../src/server"
import { branchable, createTestBrowserPolicy } from "./helpers"

/** Runs `start` with the clock pinned at `time`, so the run it starts has exact times. */
async function pinnedAt<T>(time: Date, start: () => Promise<T>): Promise<T> {
  setSystemTime(time)
  try {
    return await start()
  } finally {
    setSystemTime()
  }
}

const PROJECT_ID = "agent-run-token-tests"
const NOW = new Date("2026-06-28T12:00:00.000Z")
const SANDBOX_CLI_ARTIFACT = resolve(import.meta.dir, "../../cli/src/generated/sixb.mjs")

function fileRefJson(fileRef: FileRef): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(fileRef).filter((entry): entry is [string, string | number] => {
      const value = entry[1]
      return typeof value === "string" || typeof value === "number"
    })
  )
}

const Contract = defineObjectType({
  id: "contract",
  name: "Contract",
  properties: [prop("id", "string", { required: true, primary: true })],
})

// Every search text costs 7 input tokens, so usage rows and limit consumption are exact.
const deviceEmbeddings: EmbeddingModel = {
  providerId: "test",
  modelId: "device-embeddings",
  definition: {
    kind: "embedding",
    providerId: "test",
    modelId: "device-embeddings",
    dimensions: 3,
  },
  async embed({ texts }) {
    return { vectors: texts.map(() => [1, 0, 0]), usage: { inputTokens: 7 } }
  },
}

const Device = defineObjectType({
  id: "device",
  name: "Device",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("label", "string"),
    prop("owner", ref.user(), { query: { searchable: true, filterable: true } }),
  ],
  search: { vectors: { content: { source: ["label"], model: deviceEmbeddings } } },
  links: [
    link("contract", Contract, {
      cardinality: "one",
      properties: [prop("relationship", "string")],
    }),
  ],
})

const PrivateNote = defineObjectType({
  id: "private-note",
  name: "Private Note",
  properties: [prop("id", "string", { required: true, primary: true })],
})

/** The requester each phase of a `label-device` run saw, in order. */
const labelDeviceRequesters: {
  readonly phase: "validate" | "edits"
  readonly requestedBy: AuthorizablePrincipal | undefined
}[] = []

const labelDevice = defineAction("label-device")
  .on(Device)
  .params({})
  .validate(({ requestedBy }) => {
    labelDeviceRequesters.push({ phase: "validate", requestedBy })
  })
  .edits(({ requestedBy }) => {
    labelDeviceRequesters.push({ phase: "edits", requestedBy })
  })

const inspectDevice = defineWorkflowStep("inspect-device")
  .input({ document: "fileRef" })
  .output({ document: "fileRef" })
  .run(async ({ input }) => ({ document: input.document }))

const inspectDevices = defineWorkflow("inspect-devices")
  .input({ document: "fileRef" })
  .then(inspectDevice)

/** An Action that reaches beyond Sixb: `accept-edits` holds it, unlike `label-device`. */
const syncDevice = defineAction("sync-device")
  .on(Device)
  .params({ label: param("string") })
  .writeback(() => ({ synced: true }))

/** Changes Sixb, then notifies someone: its effects reach beyond Sixb too. */
const notifyDevice = defineAction("notify-device")
  .on(Device)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Device).byId(subject.primaryId).update({ label: "Notified" })
  })
  .effects(() => {})

const pingDevice = defineWorkflowStep("ping-device")
  .input({})
  .output({})
  .run(() => ({}))

const pingDevices = defineWorkflow("ping-devices").input({}).then(pingDevice)

const relabelDevice = defineWorkflowStep("relabel-device")
  .input({ label: "string" })
  .output({})
  .run(() => ({}))

const relabelDevices = defineWorkflow("relabel-devices")
  .input({ label: "string" })
  .then(relabelDevice)

// The resumed turn needs a model in the catalog; the routes never invoke it.
const routeLanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  stream: async () => {
    throw new Error("Must not invoke the route test model")
  },
} satisfies LanguageModel

const deviceReadings = defineDataset("device_readings", {
  schema: [col("id", "string"), col("celsius", "float64")],
  primaryKey: "id",
})
// The run's requester may not view this one, so the run may not either.
const payroll = defineDataset("payroll", {
  schema: [col("id", "string"), col("salary", "float64")],
  primaryKey: "id",
})

const agentRuntime = defineGroup("agent-runtime")
const agentRole = defineRole("agent.runtime", {
  grantedTo: [agentRuntime],
  grants: [
    can.view(Device),
    can.view(Contract),
    can.view(deviceReadings),
    can.apply(labelDevice),
    can.apply(syncDevice),
    can.apply(notifyDevice),
    can.run(inspectDevices),
    can.run(pingDevices),
    can.run(relabelDevices),
  ],
})

// The workflow's requester can read notes; its AI task cannot. Nothing a task's request starts may
// widen the task's access to its requester's.
const noteReaders = defineGroup("note-readers")
const noteReaderRole = defineRole("note.reader", {
  grantedTo: [noteReaders],
  grants: [can.view(PrivateNote)],
})

/** The project Agent's model: these tests never run a turn. */
const agentModel = {
  providerId: "test",
  modelId: "agent-model",
  definition: { kind: "language", providerId: "test", modelId: "agent-model", capabilities: {} },
  stream: async () => {
    throw new Error("Run-token tests never run a turn.")
  },
} satisfies LanguageModel

/** People who talk to the Agent, and those who also observe everyone's conversations. */
const agentUsers = defineGroup("agent-users")
const agentUserRole = defineRole("agent.user", {
  grantedTo: [agentUsers],
  grants: [can.run(agent)],
})
/** Lets the run's group manage the project's code, and so work on its branches. */
const codeManagerRole = defineRole("code.manager", {
  grantedTo: [agentRuntime],
  grants: [can.manage(project.source)],
})
const threadObservers = defineGroup("thread-observers")
const threadObserverRole = defineRole("agent.thread-observer", {
  grantedTo: [threadObservers],
  grants: [can.observe(agent.threads)],
})

describe("run tokens", () => {
  test("uses normal privileged API behavior when auth is disabled", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime({ auth: false })

    const objectTypes = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(objectTypes.status).toBe(200)
    // The run's auth-disabled execution stays unrestricted: the Agent role deliberately cannot
    // view PrivateNote, so resolving this run as a principal would hide it.
    await expect(objectTypes.json()).resolves.toEqual([
      expect.objectContaining({ id: "contract" }),
      expect.objectContaining({ id: "device" }),
      expect.objectContaining({ id: "private-note" }),
    ])
  })

  test("restores the run's inherited user authority from its token, not a session cookie", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()

    const objectTypes = await app.fetch(
      new Request(`${apiBaseUrl}/api/object-types`, {
        headers: { cookie: "sixb_session_app=attacker" },
      })
    )
    expect(objectTypes.status).toBe(200)
    await expect(objectTypes.json()).resolves.toEqual([
      expect.objectContaining({ id: "contract" }),
      expect.objectContaining({ id: "device" }),
    ])

    const count = await app.fetch(
      new Request(`${apiBaseUrl}/api/objects/query/count`, {
        method: "POST",
        headers: { cookie: "sixb_session_app=attacker", "content-type": "application/json" },
        body: JSON.stringify({ query: { kind: "start", objectTypeId: "device" } }),
      })
    )
    expect(count.status).toBe(200)
    await expect(count.json()).resolves.toMatchObject({ count: 1 })
  })

  test("binds currentUser() to the user who requested the agent run", async () => {
    // A conversation works for its user; a workflow AI task for the workflow's requester, not the
    // agent's service account.
    for (const executionKind of ["conversation", "workflow"] as const) {
      const { app, apiBaseUrl, sixb } = await createRunTokenRuntime({ executionKind })
      await createTestSixb(sixb).objects.upsert("device", {
        id: "fan-2",
        owner: userRef("usr_requester"),
      })

      const response = await app.fetch(
        new Request(`${apiBaseUrl}/api/objects/query`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: {
              kind: "filter",
              predicate: { op: "eq", propertyId: "owner", value: { type: "currentUser" } },
              input: { kind: "start", objectTypeId: "device" },
            },
          }),
        })
      )

      expect({ executionKind, status: response.status }).toEqual({ executionKind, status: 200 })
      await expect(response.json()).resolves.toMatchObject({
        objects: [expect.objectContaining({ primaryId: "fan-2" })],
      })
    }
  })

  test("restores child authority without allowing recursive workflows", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime({ executionKind: "subagent" })

    const objectTypes = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(objectTypes.status).toBe(200)
    await expect(objectTypes.json()).resolves.toEqual([
      expect.objectContaining({ id: "contract" }),
      expect.objectContaining({ id: "device" }),
    ])

    const workflow = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflows/inspect-devices/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    )
    expect(workflow.status).toBe(409)
    await expect(workflow.json()).resolves.toEqual({
      error: "Child agents cannot start a workflow run.",
    })
  })

  // Guard proof: drop `authState.agentExecution !== undefined` in `packages/server/src/routes/files.ts`;
  // the run-token request then gets `strategy: "direct-put"` instead of `"server"`.
  test("defaults staged file uploads to server strategy for run tokens", async () => {
    class DirectOnlyTestBlobStorage extends InMemoryBlobStorage implements DirectUploadBlobStorage {
      readonly supportsDirectUpload = true as const

      async createUpload(input: CreateBlobUploadInput): Promise<BlobUploadSession> {
        return {
          strategy: "direct-put",
          uploadId: input.uploadId,
          stagingKey: `staging/${input.uploadId}`,
          method: "PUT",
          url: "https://storage.invalid/put",
          headers: {},
          expiresAt: input.expiresAt,
        }
      }

      async signUploadPart(): Promise<never> {
        throw new Error("not used")
      }

      async completeUpload(): Promise<FileRef> {
        throw new Error("not used")
      }

      async abortUpload() {}
    }

    const { app, apiBaseUrl } = await createRunTokenRuntime({
      blobStorage: new DirectOnlyTestBlobStorage(),
    })
    const digest = computeBlobDigest(new TextEncoder().encode("abc"))
    const created = await app.fetch(
      new Request(`${apiBaseUrl}/api/files/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileName: "large.bin", sizeBytes: 3, digest }),
      })
    )
    expect(created.status).toBe(201)
    await expect(created.json()).resolves.toMatchObject({ strategy: "server" })
  })

  // Removal proof: drop either `runUploadRefusal` in routes/files.ts, and its request below is taken.
  test("stops a run's uploads at its limit, small and staged ones together", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()
    const staged = (sizeBytes: number) =>
      app.fetch(
        new Request(`${apiBaseUrl}/api/files/uploads`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ fileName: "take.mov", sizeBytes }),
        })
      )
    const small = (sizeBytes: number) => {
      const form = new FormData()
      form.set("file", new File([new Uint8Array(sizeBytes)], "note.bin"))
      return app.fetch(new Request(`${apiBaseUrl}/api/files`, { method: "POST", body: form }))
    }

    const limit = 10 * 1024 ** 3
    const largest = 2 * 1024 ** 3
    for (const sizeBytes of [largest, largest, largest, largest, largest - 5]) {
      expect((await staged(sizeBytes)).status).toBe(201)
    }

    const refused = [await staged(6), await small(6)]
    expect(refused.map((response) => response.status)).toEqual([413, 413])
    expect(await refused[1]?.json()).toEqual({
      error: `This run may upload ${limit} bytes in all, and this file would pass that.`,
    })
    expect((await small(5)).status).toBe(200)
  })

  test("exposes files, links, action history, and authorized workflow runs", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()

    const form = new FormData()
    form.set("file", new File([new Uint8Array(1_000_001)], "generated.bin"))
    const upload = await app.fetch(
      new Request(`${apiBaseUrl}/api/files`, { method: "POST", body: form })
    )
    expect(upload.status).toBe(200)
    const fileRef = await upload.json()
    expect(fileRef).toMatchObject({ fileName: "generated.bin", sizeBytes: 1_000_001 })

    const queriedLinks = await app.fetch(
      new Request(`${apiBaseUrl}/api/objects/query/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: {
            kind: "refs",
            refs: [{ objectTypeId: "device", primaryId: "fan-1" }],
          },
          direction: "outgoing",
          includeObjects: true,
        }),
      })
    )
    expect(queriedLinks.status).toBe(200)
    await expect(queriedLinks.json()).resolves.toMatchObject({
      objects: [
        { objectTypeId: "device", primaryId: "fan-1" },
        { objectTypeId: "contract", primaryId: "contract-1" },
      ],
      links: [
        {
          source: { objectTypeId: "device", primaryId: "fan-1" },
          linkId: "contract",
          target: { objectTypeId: "contract", primaryId: "contract-1" },
        },
      ],
    })

    const action = await app.fetch(
      new Request(`${apiBaseUrl}/api/actions/label-device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
        }),
      })
    )
    expect(action.status).toBe(200)
    const actionRun = (await action.json()) as { id: string }
    expect(actionRun).toMatchObject({ actionId: "label-device", status: "succeeded" })
    const actionRuns = await app.fetch(new Request(`${apiBaseUrl}/api/action-runs`))
    expect(actionRuns.status).toBe(200)
    await expect(actionRuns.json()).resolves.toMatchObject({
      runs: [expect.objectContaining({ id: actionRun.id, actionId: "label-device" })],
    })

    const workflows = await app.fetch(new Request(`${apiBaseUrl}/api/workflows`))
    expect(workflows.status).toBe(200)
    await expect(workflows.json()).resolves.toEqual([
      expect.objectContaining({ id: "inspect-devices" }),
      expect.objectContaining({ id: "ping-devices" }),
      expect.objectContaining({ id: "relabel-devices" }),
    ])

    const workflow = await app.fetch(new Request(`${apiBaseUrl}/api/workflows/inspect-devices`))
    expect(workflow.status).toBe(200)

    const workflowRequest = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflows/inspect-devices/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { document: fileRef } }),
      })
    )
    expect(workflowRequest.status).toBe(202)
    const workflowRun = (await workflowRequest.json()) as { runId: string }

    const workflowRuns = await app.fetch(new Request(`${apiBaseUrl}/api/workflow-runs`))
    expect(workflowRuns.status).toBe(200)
    const workflowRunHistory = (await workflowRuns.json()) as { runs: readonly unknown[] }
    expect(workflowRunHistory.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: workflowRun.runId, workflowId: "inspect-devices" }),
      ])
    )

    const workflowDetail = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflow-runs/${workflowRun.runId}`)
    )
    expect(workflowDetail.status).toBe(200)
    await expect(workflowDetail.json()).resolves.toEqual({
      run: expect.objectContaining({ id: workflowRun.runId, status: "queued" }),
      nodes: [],
    })

    const workflowFile = await app.fetch(
      new Request(
        `${apiBaseUrl}/api/workflow-runs/${workflowRun.runId}/files/content?path=${encodeURIComponent("/input/document")}`
      )
    )
    expect(workflowFile.status).toBe(200)
    expect((await workflowFile.arrayBuffer()).byteLength).toBe(1_000_001)

    const completedDetail = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflow-runs/completed-workflow-run`)
    )
    expect(completedDetail.status).toBe(200)
    await expect(completedDetail.json()).resolves.toEqual({
      run: expect.objectContaining({
        id: "completed-workflow-run",
        status: "succeeded",
        output: {
          document: expect.objectContaining({ fileName: "workflow-result.txt" }),
        },
      }),
      nodes: [],
    })

    const completedFile = await app.fetch(
      new Request(
        `${apiBaseUrl}/api/workflow-runs/completed-workflow-run/files/content?path=${encodeURIComponent("/output/document")}`
      )
    )
    expect(completedFile.status).toBe(200)
    expect(await completedFile.text()).toBe("workflow result")
  })

  // The API's own body limit applies to run tokens as to any caller, where the server listens.
  test("rejects recursive workflow starts", async () => {
    const workflowAgent = await createRunTokenRuntime({ executionKind: "workflow" })
    const recursive = await workflowAgent.app.fetch(
      new Request(`${workflowAgent.apiBaseUrl}/api/workflows/inspect-devices/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    )
    expect(recursive.status).toBe(409)
    await expect(recursive.json()).resolves.toEqual({
      error: "Workflow agent nodes cannot start another workflow run.",
    })

    const discover = await workflowAgent.app.fetch(
      new Request(`${workflowAgent.apiBaseUrl}/api/workflows`)
    )
    expect(discover.status).toBe(200)
  })

  test("saves the requester's memory with the run's own conversation as its source", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime()

    const saved = await app.fetch(
      new Request(`${apiBaseUrl}/api/agent-memory/user/revisions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseRevision: 0,
          message: "Remember invoices are reported excluding VAT",
          changes: [{ path: "MEMORY.md", contents: "# Memory\n" }],
        }),
      })
    )
    expect(saved.status).toBe(201)

    const history = await storage.agents.memory.listRevisions({
      projectId: PROJECT_ID,
      repoId: "user:usr_requester",
    })
    expect(history.revisions).toEqual([
      expect.objectContaining({
        author: { type: "user", id: "usr_requester" },
        source: "/agents/thread-1",
      }),
    ])
    const repo = await app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/user`))
    await expect(repo.json()).resolves.toMatchObject({ revision: 1 })

    // Deleting a repo is for people.
    const deleted = await app.fetch(
      new Request(`${apiBaseUrl}/api/agent-memory/user`, { method: "DELETE" })
    )
    expect(deleted.status).toBeGreaterThanOrEqual(400)
    expect(
      (await storage.agents.memory.get({ projectId: PROJECT_ID, repoId: "user:usr_requester" }))
        .revision
    ).toBe(1)
  })

  // Guard proof: drop the run-token branch from POST /api/artifacts; the artifact is then the
  // requester's own, published in no conversation, and the conversation lists nothing.
  test("publishes an artifact into the run's conversation, and reads it back", async () => {
    const { app, apiBaseUrl, sixb, runId } = await createRunTokenRuntime()
    const file = await sixb.blobStorage.put({
      body: new TextEncoder().encode("# Plan\n"),
      fileName: "document.md",
      mediaType: "text/markdown",
    })

    const created = await app.fetch(
      jsonRequest("POST", "/api/artifacts", {
        kind: "document",
        title: "Plan",
        files: [{ path: "document.md", file: fileRefJson(file) }],
      })
    )
    expect(created.status).toBe(201)
    const published = (await created.json()) as {
      artifact: { id: string; owner: unknown }
      version: { origin: unknown }
    }
    expect(published.artifact.owner).toEqual({ type: "user", id: "usr_requester" })
    expect(published.version.origin).toEqual({ threadId: "thread-1", runId })

    const listed = await app.fetch(new Request(`${apiBaseUrl}/api/artifacts?thread=thread-1`))
    await expect(listed.json()).resolves.toMatchObject({
      artifacts: [{ id: published.artifact.id }],
    })
    const next = await app.fetch(
      jsonRequest("PUT", `/api/artifacts/${published.artifact.id}/content`, {
        kind: "document",
        title: "Plan",
        files: [{ path: "document.md", file: fileRefJson(file) }],
        baseRevision: 1,
      })
    )
    expect(next.status).toBe(200)
    await expect(next.json()).resolves.toMatchObject({ version: { version: 1, revision: 2 } })

    // Creating a version and restoring are a person's: a run token reaches neither.
    for (const path of ["freeze", "versions/r1/restore"]) {
      const refused = await app.fetch(
        jsonRequest("POST", `/api/artifacts/${published.artifact.id}/${path}`, {})
      )
      expect(refused.status, path).toBe(403)
    }
  })

  // Guard proof: take `carriesItsOwnToken` out of the run-token hook in server.ts; the frame, which
  // no run token may read as a route, answers 403, and an Agent's check sees nothing.
  test("prepares a check of what it published, whose frame opens with its token on every call", async () => {
    const { app, apiBaseUrl, sixb } = await createRunTokenRuntime()
    const file = await sixb.blobStorage.put({
      body: new TextEncoder().encode("<!doctype html><html><body><h1>Plan</h1></body></html>"),
      fileName: "index.html",
      mediaType: "text/html",
    })
    const created = await app.fetch(
      jsonRequest("POST", "/api/artifacts", {
        kind: "page",
        title: "Plan",
        files: [{ path: "index.html", file: fileRefJson(file) }],
      })
    )
    const { artifact } = (await created.json()) as { artifact: { id: string } }

    const prepared = await app.fetch(
      jsonRequest("POST", `/api/artifacts/${artifact.id}/versions/1/check`, {})
    )
    expect(prepared.status).toBe(200)
    const { check } = (await prepared.json()) as { check: { frame: string } }
    expect(check).toMatchObject({ layout: "page", entry: "index.html" })

    const page = await app.fetch(new Request(`${apiBaseUrl}${check.frame}index.html`))
    expect(page.status).toBe(200)
    expect(await page.text()).toContain("<h1>Plan</h1>")
  })

  // Guard proof: set the comment routes' `agentApi` back to false in api-routes.ts; the sandbox
  // CLI's list, reply and resolve are then refused.
  test("answers the comments on its conversation's artifact with the sandbox CLI", async () => {
    const { app, apiBaseUrl, sixb, storage, runId } = await createRunTokenRuntime()
    const file = await sixb.blobStorage.put({
      body: new TextEncoder().encode("# Plan\n"),
      fileName: "document.md",
      mediaType: "text/markdown",
    })
    const created = await app.fetch(
      jsonRequest("POST", "/api/artifacts", {
        kind: "document",
        title: "Plan",
        files: [{ path: "document.md", file: fileRefJson(file) }],
      })
    )
    const { artifact } = (await created.json()) as { artifact: { id: string } }
    await storage.artifacts.createComment({
      projectId: PROJECT_ID,
      artifactId: artifact.id,
      id: "cmt_title",
      anchor: { revision: 1 },
      body: "A warmer title",
      author: { type: "user", id: "usr_requester" },
      createdAt: NOW,
    })

    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)
    const cli = (args: readonly string[]) =>
      runSandboxCli(baseUrl.href, ["artifacts", "comments", ...args])

    try {
      const listed = await cli(["list", artifact.id])
      expect(listed.exitCode, listed.stderr).toBe(0)
      expect(JSON.parse(listed.stdout)).toMatchObject({
        threads: [{ id: "cmt_title", body: "A warmer title", replies: [] }],
      })

      const replied = await cli(["reply", artifact.id, "cmt_title", "Done: it reads Hello now."])
      expect(replied.exitCode, replied.stderr).toBe(0)
      const resolved = await cli(["resolve", artifact.id, "cmt_title"])
      expect(resolved.exitCode, resolved.stderr).toBe(0)
    } finally {
      listener.stop(true)
    }

    // As the person the run answers, the conversation's artifact being theirs to change; the
    // reply says the Agent's run wrote it. Guard proof: drop `origin` from the comments route;
    // the reply reads as the requester's own.
    const comments = await storage.artifacts.listComments({
      projectId: PROJECT_ID,
      id: artifact.id,
    })
    expect(
      comments.map(({ id, parentId, author, origin, resolvedBy }) => ({
        id,
        parentId,
        author,
        origin,
        resolvedBy,
      }))
    ).toEqual([
      {
        id: "cmt_title",
        parentId: undefined,
        author: { type: "user", id: "usr_requester" },
        origin: undefined,
        resolvedBy: { type: "user", id: "usr_requester" },
      },
      {
        id: expect.any(String),
        parentId: "cmt_title",
        author: { type: "user", id: "usr_requester" },
        origin: { threadId: "thread-1", runId },
        resolvedBy: undefined,
      },
    ])
  })

  test("gives a shared conversation the project's memory alone", async () => {
    // Reproduce by dropping the shared-conversation check in resolveRunTokenRequest: the
    // run then reads and saves its requester's own memory.
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime()
    await storage.agents.threads.addParticipants({
      projectId: PROJECT_ID,
      threadId: "thread-1",
      principals: [{ type: "user", id: "usr_bob" }],
      addedBy: { type: "user", id: "usr_requester" },
      maxParticipants: 50,
    })
    const save = (repo: string) =>
      app.fetch(
        new Request(`${apiBaseUrl}/api/agent-memory/${repo}/revisions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            baseRevision: 0,
            message: "Prefers a weekly summary",
            changes: [{ path: "MEMORY.md", contents: "# Memory\n" }],
          }),
        })
      )

    const refused = { error: expect.stringContaining("only the project's memory") }
    for (const response of [
      await save("user"),
      // A route parameter is percent-decoded: this one names the user's repo too.
      await save("%75ser"),
      await app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/user`)),
    ]) {
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual(refused)
    }
    expect(
      (await storage.agents.memory.get({ projectId: PROJECT_ID, repoId: "user:usr_requester" }))
        .revision
    ).toBe(0)

    // The project's repo passes through, to the runtime's own check of can.run(agent).
    await expect((await save("project")).json()).resolves.toMatchObject({ code: "not_allowed" })
  })

  test("refuses a child agent once its parent run has ended", async () => {
    // Reproduce by dropping the parent check in resolveRunTokenRequest: the child still reads
    // the project, and could still change it, after its turn has ended.
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      executionKind: "subagent",
    })
    const read = () => app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect((await read()).status).toBe(200)

    const execution = {
      token: createAgentRunExecutionToken(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    }
    await storage.agents.runs.reclaim({ projectId: PROJECT_ID, id: "parent-run-1", execution })
    await storage.agents.runs.finish({
      projectId: PROJECT_ID,
      id: "parent-run-1",
      executionToken: execution.token,
      status: "cancelled",
    })

    const refused = await read()
    expect(refused.status).toBe(409)
    await expect(refused.json()).resolves.toEqual({
      error: "The child agent's parent run has ended or been stopped.",
    })
  })

  test("lets a child agent read its conversation's memory and save none of it", async () => {
    // Reproduce by dropping the child's memory check in resolveRunTokenRequest: the save
    // then lands in the requester's repo, with no conversation as its source.
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      executionKind: "subagent",
    })

    const read = await app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/user`))
    expect(read.status).toBe(200)
    await expect(read.json()).resolves.toMatchObject({ repo: "user", revision: 0 })

    const saved = await app.fetch(
      new Request(`${apiBaseUrl}/api/agent-memory/user/revisions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseRevision: 0,
          message: "Remember invoices are reported excluding VAT",
          changes: [{ path: "MEMORY.md", contents: "# Memory\n" }],
        }),
      })
    )
    expect(saved.status).toBe(403)
    await expect(saved.json()).resolves.toEqual({ error: "Child agents cannot save Agent memory." })
    expect(
      (await storage.agents.memory.get({ projectId: PROJECT_ID, repoId: "user:usr_requester" }))
        .revision
    ).toBe(0)
  })

  test("gives a child of a shared conversation the project's memory alone", async () => {
    // Reproduce by applying the shared-conversation check in runPolicyRefusal to conversation runs
    // alone: the child then reads its requester's own memory.
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      executionKind: "subagent",
    })
    await storage.agents.threads.addParticipants({
      projectId: PROJECT_ID,
      threadId: "thread-1",
      principals: [{ type: "user", id: "usr_bob" }],
      addedBy: { type: "user", id: "usr_requester" },
      maxParticipants: 50,
    })
    const read = (repo: string) => app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/${repo}`))

    const refused = { error: expect.stringContaining("only the project's memory") }
    // A route parameter is percent-decoded: `%75ser` names the user's repo too.
    for (const response of [await read("user"), await read("%75ser")]) {
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual(refused)
    }

    // The project's repo passes through, to the runtime's own check of can.run(agent).
    await expect((await read("project")).json()).resolves.toMatchObject({ code: "not_allowed" })
  })

  test("gives a participant removed during their turn the project's memory alone", async () => {
    // Reproduce by counting only the participants in agentRunConversationShared: once Bob removes
    // the requester, their turn in his conversation reads and saves their own memory.
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      conversationOwner: "usr_bob",
    })
    await storage.agents.threads.addParticipants({
      projectId: PROJECT_ID,
      threadId: "thread-1",
      principals: [{ type: "user", id: "usr_requester" }],
      addedBy: { type: "user", id: "usr_bob" },
      maxParticipants: 50,
    })
    await storage.agents.threads.removeParticipant({
      projectId: PROJECT_ID,
      threadId: "thread-1",
      principal: { type: "user", id: "usr_requester" },
    })

    const response = await app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/user`))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: expect.stringContaining("only the project's memory"),
    })
  })

  describe("a parent's token naming one of its children", () => {
    /** The child runtime, with what its parent's commands send: the parent's token. */
    async function childOfParent() {
      const runtime = await createRunTokenRuntime({ executionKind: "subagent" })
      const parent = await runtime.storage.agents.runs.getById({
        projectId: PROJECT_ID,
        id: "parent-run-1",
      })
      if (!parent?.execution) throw new Error("Expected the running parent.")
      const parentToken = createAgentRunToken({
        projectId: PROJECT_ID,
        runId: parent.id,
        executionToken: parent.execution.token,
      })
      const as = (token: string, run: string) => ({
        authorization: `Bearer ${token}`,
        "x-sixb-run": run,
      })
      return { ...runtime, parent, parentToken, as }
    }

    function saveMemory(app: AgentApi, apiBaseUrl: string, headers: Record<string, string>) {
      return app.fetch(
        new Request(`${apiBaseUrl}/api/agent-memory/user/revisions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            baseRevision: 0,
            message: "Remember invoices are reported excluding VAT",
            changes: [{ path: "MEMORY.md", contents: "# Memory\n" }],
          }),
        })
      )
    }

    // A child in its parent's workspace calls with its parent's token and names itself.
    // Removal proof: ignore the header in resolveRunTokenRequest; the save lands, as the parent's,
    // and the action is the parent's.
    test("acts as the child: its memory saves refused, its actions its own", async () => {
      const { app, apiBaseUrl, runId, agentExecutionId, parentToken, as, storage } =
        await childOfParent()

      const read = await app.fetch(
        new Request(`${apiBaseUrl}/api/agent-memory/user`, { headers: as(parentToken, runId) })
      )
      expect(read.status).toBe(200)

      const saved = await saveMemory(app, apiBaseUrl, as(parentToken, runId))
      expect(saved.status).toBe(403)
      await expect(saved.json()).resolves.toEqual({
        error: "Child agents cannot save Agent memory.",
      })

      const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl, as(parentToken, runId))
      await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
        source: { type: "execution", executionId: agentExecutionId },
      })
    })

    // Removal proof: accept any run the header names in childActingFor; each request is admitted
    // as that run.
    test("refuses a run that is not one of its children still at work", async () => {
      const { app, apiBaseUrl, runId, runToken, parent, parentToken, as, storage, executionToken } =
        await childOfParent()
      const refused = (run: string) =>
        `The run token cannot act as run '${run}': only as a sub-agent of its own run still at work.`

      // Not a run at all, and its own parent, which is no child of the child.
      for (const [token, run] of [
        [parentToken, "agt_run_elsewhere"],
        [runToken, parent.id],
      ] as const) {
        const response = await app.fetch(
          new Request(`${apiBaseUrl}/api/agent-memory/user`, { headers: as(token, run) })
        )
        expect(response.status).toBe(403)
        await expect(response.json()).resolves.toEqual({ error: refused(run) })
      }

      // A child that ended.
      await storage.agents.runs.finish({
        projectId: PROJECT_ID,
        id: runId,
        executionToken,
        status: "succeeded",
        result: { text: "Inspected." },
      })
      const ended = await app.fetch(
        new Request(`${apiBaseUrl}/api/agent-memory/user`, { headers: as(parentToken, runId) })
      )
      expect(ended.status).toBe(403)
      await expect(ended.json()).resolves.toEqual({ error: refused(runId) })
    })

    // Removal proof: drop the `!== runId` check in resolveRunState; a request naming its own run
    // looks for a child of itself, and the parent's own save is refused.
    test("changes nothing when it names the token's own run", async () => {
      const { app, apiBaseUrl, parent, parentToken, as } = await childOfParent()

      const saved = await saveMemory(app, apiBaseUrl, as(parentToken, parent.id))
      expect(saved.status).toBe(201)
    })
  })

  test("gives workflow agent nodes no memory", async () => {
    // Reproduce by dropping the Agent memory check in resolveRunTokenRequest: the node's
    // service account then reaches the project's memory through can.run(agent).
    const { app, apiBaseUrl } = await createRunTokenRuntime({ executionKind: "workflow" })

    const response = await app.fetch(new Request(`${apiBaseUrl}/api/agent-memory/project`))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: "Workflow agent nodes have no Agent memory.",
    })
  })

  test("lets workflow agent nodes publish no artifact", async () => {
    // Reproduce by dropping the artifact check in runPolicyRefusal: the node's service account
    // then creates an artifact in no conversation.
    const { app } = await createRunTokenRuntime({ executionKind: "workflow" })

    const response = await app.fetch(
      jsonRequest("POST", "/api/artifacts", {
        kind: "document",
        title: "Plan",
        files: [],
      })
    )

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: "Workflow agent nodes publish no artifacts: they have no conversation.",
    })

    // Nor answer a comment on one.
    const resolved = await app.fetch(
      jsonRequest("POST", "/api/artifacts/art_1/comments/cmt_1/resolve", {})
    )
    expect(resolved.status).toBe(403)
  })

  test("can fetch file attachments from the active run thread", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime()
    const fileRef = await sixb.blobStorage.put({
      body: new TextEncoder().encode("agent attachment"),
      fileName: "attachment.txt",
      mediaType: "text/plain",
    })
    await storage.agents.messages.append({
      id: "msg-1",
      projectId: PROJECT_ID,
      threadId: "thread-1",
      runId: null,
      role: "user",
      parts: [
        { type: "text", text: "read this" },
        { type: "file", fileRef },
      ],
      authorPrincipal: { type: "user", id: "usr_requester" },
      createdAt: NOW,
    })

    const response = await app.fetch(
      new Request(
        `${apiBaseUrl}/api/agent-threads/thread-1/messages/msg-1/files/content?path=${encodeURIComponent("/parts/1/fileRef")}`
      )
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/plain;charset=utf-8")
    expect(await response.text()).toBe("agent attachment")
  })

  test("reads its own conversation's messages, and another only as its requester reads it", async () => {
    // Reproduce by reading every thread from storage in the messages route: the run then reads
    // its requester's other conversation, which they cannot read without can.run(agent).
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime()
    await storage.agents.threads.create({
      id: "thread-2",
      projectId: PROJECT_ID,
      ownerPrincipal: { type: "user", id: "usr_requester" },
      createdAt: NOW,
      updatedAt: NOW,
    })
    for (const thread of ["thread-1", "thread-2"]) {
      await storage.agents.messages.append({
        id: `msg-${thread}`,
        projectId: PROJECT_ID,
        threadId: thread,
        runId: null,
        role: "user",
        parts: [{ type: "text", text: `Said in ${thread}` }],
        authorPrincipal: { type: "user", id: "usr_requester" },
        createdAt: NOW,
      })
    }
    const read = (thread: string) =>
      app.fetch(new Request(`${apiBaseUrl}/api/agent-threads/${thread}/messages?order=asc`))

    const own = await read("thread-1")
    expect(own.status).toBe(200)
    expect(await own.json()).toMatchObject({
      messages: [{ seq: 1, parts: [{ type: "text", text: "Said in thread-1" }] }],
      total: 1,
    })
    expect((await read("thread-2")).status).toBe(404)
  })

  test("gives a child agent no conversation's messages", async () => {
    // Reproduce by dropping the child's check from the messages route: the child, unrestricted
    // with auth disabled, then reads the whole conversation its parent works for.
    const { app, apiBaseUrl } = await createRunTokenRuntime({
      executionKind: "subagent",
      auth: false,
    })

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/agent-threads/thread-1/messages`)
    )
    expect(response.status).toBe(404)
  })

  describe("earlier conversations", () => {
    const requester: UserPrincipal = { type: "user", id: "usr_requester" }
    const bob: UserPrincipal = { type: "user", id: "usr_bob" }

    /**
     * A conversation with one turn, `msg-<thread>`, indexed: `thread-1`, the run's own, is made by
     * the fixture.
     */
    async function conversation(
      storage: InMemoryStorage,
      threadId: string,
      owner: UserPrincipal = requester,
      participants: readonly UserPrincipal[] = []
    ) {
      if (threadId !== "thread-1") {
        await storage.agents.threads.create({
          id: threadId,
          projectId: PROJECT_ID,
          ownerPrincipal: owner,
          title: `About ${threadId}`,
          createdAt: NOW,
          updatedAt: NOW,
        })
      }
      if (participants.length > 0) {
        await storage.agents.threads.addParticipants({
          projectId: PROJECT_ID,
          threadId,
          principals: participants,
          addedBy: owner,
          maxParticipants: 50,
        })
      }

      await storage.agents.messages.append({
        id: `msg-${threadId}`,
        projectId: PROJECT_ID,
        threadId,
        runId: null,
        role: "user",
        parts: [{ type: "text", text: `Fan maintenance in ${threadId}` }],
        authorPrincipal: owner,
        createdAt: NOW,
      })

      const configuration = agentTurnVectorConfiguration(deviceEmbeddings)
      const progress = await storage.agents.turnVectors.progress({
        projectId: PROJECT_ID,
        threadId,
        configuration,
      })
      const [message] = (
        await storage.agents.messages.list({ projectId: PROJECT_ID, threadId, order: "desc" })
      ).messages
      await storage.agents.turnVectors.write({
        projectId: PROJECT_ID,
        threadId,
        configuration,
        revision: progress!.revision,
        fromSeq: message!.seq,
        turns: [
          {
            messageId: `msg-${threadId}`,
            chunk: 0,
            firstSeq: message!.seq,
            lastSeq: message!.seq,
            turnAt: NOW,
            text: `Request: Fan maintenance in ${threadId}`,
            embedding: [1, 0, 0],
          },
        ],
        complete: true,
      })
    }

    /** Bob added to the conversation the run works for. */
    async function shareRunConversation(storage: InMemoryStorage) {
      await storage.agents.threads.addParticipants({
        projectId: PROJECT_ID,
        threadId: "thread-1",
        principals: [bob],
        addedBy: requester,
        maxParticipants: 50,
      })
    }

    /** The requester's conversations as each scope sees them, and Bob's alone. */
    async function conversations(storage: InMemoryStorage) {
      await conversation(storage, "thread-1")
      await conversation(storage, "thread-2")
      await conversation(storage, "thread-3", requester, [bob])
      await conversation(storage, "thread-4", bob, [requester])
      await conversation(storage, "thread-5", bob)
    }

    function search(app: AgentApi, apiBaseUrl: string) {
      return app.fetch(
        new Request(`${apiBaseUrl}/api/agent-threads/search`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "fan maintenance" }),
        })
      )
    }

    async function foundThreads(app: AgentApi, apiBaseUrl: string) {
      const response = await search(app, apiBaseUrl)
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        conversations: { thread: { id: string } }[]
      }
      return body.conversations.map((found) => found.thread.id)
    }

    function readMessages(app: AgentApi, apiBaseUrl: string, threadId: string) {
      return app.fetch(new Request(`${apiBaseUrl}/api/agent-threads/${threadId}/messages`))
    }

    // Removal proof: drop `excludeThreadId` from runReach; `thread-1` is found. Search the "all"
    // scope from a shared conversation; `thread-2` is found once Bob reads `thread-1`.
    test("searches its requester's conversations, never the one it works for", async () => {
      const { app, apiBaseUrl, storage, agentExecutionId } = await createRunTokenRuntime({
        agentUser: true,
      })
      await conversations(storage)

      const response = await search(app, apiBaseUrl)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        conversations: [
          {
            thread: {
              id: "thread-2",
              title: "About thread-2",
              createdAt: NOW.toISOString(),
              lastMessageAt: NOW.toISOString(),
              shared: false,
            },
            score: 1,
            turns: [
              {
                messageId: "msg-thread-2",
                firstSeq: 1,
                lastSeq: 1,
                at: NOW.toISOString(),
                score: 1,
                excerpt: "Request: Fan maintenance in thread-2",
                artifacts: [],
              },
            ],
          },
          expect.objectContaining({ thread: expect.objectContaining({ id: "thread-3" }) }),
          expect.objectContaining({
            thread: expect.objectContaining({ id: "thread-4", shared: true }),
          }),
        ],
      })

      // The query's embedding is the run's, as its own calls are.
      await expect(
        storage.aiUsage.getLatestForExecution({
          projectId: PROJECT_ID,
          executionId: agentExecutionId,
        })
      ).resolves.toMatchObject({ usage: { inputTokens: 7 } })

      // From a shared conversation, none of the requester's private ones.
      await shareRunConversation(storage)
      expect(await foundThreads(app, apiBaseUrl)).toEqual(["thread-3", "thread-4"])
    })

    // Removal proof: drop the kind check from agentRunReadsConversation; the child's thread is
    // read through its conversation. Read the target from storage instead of through the
    // requester's access; Bob's own conversation is read.
    test("reads the conversations its search finds, and no other", async () => {
      const { app, apiBaseUrl, storage, sixb } = await createRunTokenRuntime({ agentUser: true })
      await conversations(storage)
      await storage.auth.groupMemberships.upsert({
        projectId: PROJECT_ID,
        userId: "usr_requester",
        groupId: threadObservers.id,
        source: "manual",
        createdAt: NOW,
      })

      // A child of `thread-2`, whose thread its conversation's readers read.
      const parentExecution = await createTestAgentExecution(storage, {
        projectId: PROJECT_ID,
        runId: "run-2",
      })
      await storage.agents.runs.create({
        id: "run-2",
        projectId: PROJECT_ID,
        executionId: parentExecution,
        threadId: "thread-2",
        triggerMessageId: "msg-thread-2",
        spec: { model: { provider: "test", modelId: "test-model" } },
        createdAt: NOW,
      })
      await storage.agents.runs.start({
        id: "run-2",
        projectId: PROJECT_ID,
        execution: { token: "exec-run-2", leaseExpiresAt: new Date(Date.now() + 60_000) },
      })
      await storage.agents.runs.createSubagent({
        id: "child-of-run-2",
        projectId: PROJECT_ID,
        executionId: await createTestAgentExecution(storage, {
          projectId: PROJECT_ID,
          runId: "child-of-run-2",
          sourceExecutionId: parentExecution,
        }),
        parentRunId: "run-2",
        parentExecutionToken: "exec-run-2",
        spawnKey: "research",
        spec: {
          model: { provider: "test", modelId: "child" },
          task: "Research.",
          toolNames: [],
        },
        thread: { id: "thread-2-child", create: true },
        trigger: { id: "task-thread-2-child", parts: [{ type: "text", text: "Research." }] },
        maxActiveChildren: 4,
        createdAt: NOW,
      })

      // Its files too, as `sixb threads messages` hints at them.
      const fileRef = await sixb.blobStorage.put({
        body: new TextEncoder().encode("earlier attachment"),
        fileName: "earlier.txt",
        mediaType: "text/plain",
      })
      await storage.agents.messages.append({
        id: "msg-thread-2-file",
        projectId: PROJECT_ID,
        threadId: "thread-2",
        runId: null,
        role: "user",
        parts: [{ type: "file", fileRef }],
        authorPrincipal: requester,
        createdAt: NOW,
      })
      const file = await app.fetch(
        new Request(
          `${apiBaseUrl}/api/agent-threads/thread-2/messages/msg-thread-2-file/files/content?path=${encodeURIComponent("/parts/0/fileRef")}`
        )
      )
      expect(file.status).toBe(200)
      expect(await file.text()).toBe("earlier attachment")

      const status = async (threadId: string) =>
        (await readMessages(app, apiBaseUrl, threadId)).status
      expect(await status("thread-1")).toBe(200)
      expect(await status("thread-2")).toBe(200)
      expect(await status("thread-2-child")).toBe(404)
      // Bob's alone: the requester observes it, which a run never reads by.
      expect(await status("thread-5")).toBe(404)

      await shareRunConversation(storage)
      expect(await status("thread-1")).toBe(200)
      expect(await status("thread-2")).toBe(404)
      expect(await status("thread-3")).toBe(200)
      expect(await status("thread-4")).toBe(200)
    })

    // Removal proof: count only the participants in agentRunConversation; once Bob removes the
    // requester, their turn searches and reads their private `thread-2` into his conversation.
    test("keeps a participant removed during their turn to the shared scope", async () => {
      const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
        agentUser: true,
        conversationOwner: "usr_bob",
      })
      await conversation(storage, "thread-1", bob, [requester])
      await conversation(storage, "thread-2")
      await conversation(storage, "thread-3", requester, [bob])
      await storage.agents.threads.removeParticipant({
        projectId: PROJECT_ID,
        threadId: "thread-1",
        principal: requester,
      })

      expect(await foundThreads(app, apiBaseUrl)).toEqual(["thread-3"])
      expect((await readMessages(app, apiBaseUrl, "thread-2")).status).toBe(404)
      expect((await readMessages(app, apiBaseUrl, "thread-3")).status).toBe(200)
    })

    // Removal proof: resolve a child's scope from its own thread in agentRunConversation; its
    // conversation, `thread-1`, is never excluded, and never counts as shared.
    test("gives a sub-agent its conversation's scope", async () => {
      const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
        executionKind: "subagent",
        agentUser: true,
      })
      await conversations(storage)

      expect(await foundThreads(app, apiBaseUrl)).toEqual(["thread-2", "thread-3", "thread-4"])
      expect((await readMessages(app, apiBaseUrl, "thread-2")).status).toBe(200)
      expect((await readMessages(app, apiBaseUrl, "thread-1")).status).toBe(404)

      await shareRunConversation(storage)
      expect(await foundThreads(app, apiBaseUrl)).toEqual(["thread-3", "thread-4"])
      expect((await readMessages(app, apiBaseUrl, "thread-2")).status).toBe(404)
      expect((await readMessages(app, apiBaseUrl, "thread-3")).status).toBe(200)
    })

    // Removal proof: drop the check of a node's own account in searchAgentThreads; the node's
    // search is answered, finding nothing, instead of refused. A node has no Agent run, so it
    // reads no thread.
    test("gives a workflow agent node no search and no conversation", async () => {
      const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
        executionKind: "workflow",
        agentUser: true,
      })
      await conversation(storage, "thread-2")

      const response = await search(app, apiBaseUrl)
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toMatchObject({ code: "search_not_allowed" })
      expect((await readMessages(app, apiBaseUrl, "thread-2")).status).toBe(404)
    })

    test("says the project cannot search on storage that cannot", async () => {
      const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ agentUser: true })
      storage.agents.turnVectors.searchAvailable = async () => false

      const response = await search(app, apiBaseUrl)
      expect(response.status).toBe(501)
      await expect(response.json()).resolves.toMatchObject({
        code: "agent.search_unavailable",
        error: expect.stringContaining("pgvector"),
      })
    })
  })

  // Removal proof: bind run-token requests with `bindRequestExecution` again in server.ts; the
  // inherited user holds no can.run(project.models), so the call is refused.
  // Removal proof: drop the own-execution check from models/calls.ts; the workflow step's service
  // account cannot view its workflow run, so it cannot download its own image.
  test("lets each kind of run call models as itself and read back what it made", async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const painter: ImageModel = {
      providerId: "test",
      modelId: "painter",
      definition: { kind: "image", providerId: "test", modelId: "painter" },
      generate: async () => ({ output: { images: [{ data: png, mediaType: "image/png" }] } }),
    }
    for (const executionKind of ["conversation", "subagent", "workflow"] as const) {
      const { app, apiBaseUrl, runId, storage } = await createRunTokenRuntime({
        executionKind,
        models: { image: [painter] },
      })

      const generated = await app.fetch(
        new Request(`${apiBaseUrl}/api/models/image/generations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "a fox" }),
        })
      )
      expect(generated.status).toBe(200)
      const { callId } = (await generated.json()) as { callId: string }

      // The call is the run's: recorded under its execution, so usage and limits follow it.
      const executionId =
        (await storage.agents.runs.getById({ projectId: PROJECT_ID, id: runId }))?.executionId ??
        (
          await storage.workflowRuns.agentNodes.getByNodeRunId({
            projectId: PROJECT_ID,
            nodeRunId: runId,
          })
        )?.executionId
      expect(
        await storage.aiUsage.getLatestForExecution({
          projectId: PROJECT_ID,
          executionId: executionId!,
        })
      ).toMatchObject({ callId, modelKind: "image" })

      const content = await app.fetch(
        new Request(`${apiBaseUrl}/api/ai/model-calls/${callId}/files/content?path=/files/0`)
      )
      expect(content.status).toBe(200)
      expect(new Uint8Array(await content.arrayBuffer())).toEqual(png)
    }
  })

  // Guard proof: drop the cancelRequestedAt checks in run-token.ts; both requests still get in.
  test("refuses a run's token once it is asked to stop, and its child's", async () => {
    const turn = await createRunTokenRuntime()
    const child = await createRunTokenRuntime({ executionKind: "subagent" })
    const read = (runtime: typeof turn) =>
      runtime.app.fetch(new Request(`${runtime.apiBaseUrl}/api/object-types`))
    expect((await read(turn)).status).toBe(200)
    expect((await read(child)).status).toBe(200)

    await turn.storage.agents.runs.requestCancel({ projectId: PROJECT_ID, id: turn.runId })
    await child.storage.agents.runs.requestCancel({ projectId: PROJECT_ID, id: "parent-run-1" })

    expect((await read(turn)).status).toBe(403)
    expect((await read(child)).status).toBe(409)
  })

  test("rejects a run token after its projected queue ownership expires", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime({
      leaseExpiresAt: new Date(Date.now() - 1),
    })

    const response = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(response.status).toBe(403)
  })

  // Guard proof: skip `isValidAgentRunToken` in resolveRunTokenRequest; the forged tokens get in.
  test("rejects forged and ended run tokens, and routes a run token does not open", async () => {
    const { app, api, apiBaseUrl, executionToken, runId, runToken, storage } =
      await createRunTokenRuntime()
    const withToken = (token: string, path = "/api/object-types") =>
      api.fetch(
        new Request(`${apiBaseUrl}${path}`, { headers: { authorization: `Bearer ${token}` } })
      )

    // Another run's token, one under a stale execution token, and a malformed one.
    const forged = [
      createAgentRunToken({ projectId: PROJECT_ID, runId: "run-other", executionToken }),
      createAgentRunToken({ projectId: PROJECT_ID, runId, executionToken: "stale" }),
      `${runToken.slice(0, runToken.lastIndexOf("."))}.forged`,
      "sixb_run_v1_",
    ]
    for (const token of forged) {
      expect((await withToken(token)).status, token).toBe(403)
    }

    const unopened = await withToken(runToken, "/api/auth/access-tokens")
    expect(unopened.status).toBe(403)
    await expect(unopened.json()).resolves.toEqual({
      error: "A run token cannot call GET /api/auth/access-tokens.",
    })

    for (const request of [
      new Request(`${apiBaseUrl}/api/objects/device/fan-1`, { method: "PUT", body: "{}" }),
      new Request(`${apiBaseUrl}/api/objects/device/fan-1/links/contract`, {
        method: "PUT",
        body: "{}",
      }),
      new Request(`${apiBaseUrl}/api/objects/device/fan-1/telemetry/temperature`, {
        method: "POST",
        body: "{}",
      }),
      new Request(`${apiBaseUrl}/api/workflow-runs/completed-workflow-run/cancel`, {
        method: "POST",
        body: "{}",
      }),
      new Request(
        `${apiBaseUrl}/api/workflow-runs/completed-workflow-run/nodes/inspectDevice/files/content?path=/output/document`
      ),
    ]) {
      const response = await app.fetch(request)
      expect(response.status).toBe(403)
    }

    await storage.agents.runs.finish({
      id: runId,
      projectId: PROJECT_ID,
      executionToken,
      status: "succeeded",
      completedAt: NOW,
    })
    const finishedRun = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(finishedRun.status).toBe(403)
  })

  test("saves and pulls memory from two sandboxes, merging a conflicting save", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()
    const directory = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-memory-"))
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)
    // Two conversations of the same user, each with its own copy of the repo.
    const sandbox = (name: string) => {
      const env = {
        SIXB_MEMORY_DIR: join(directory, name, "memory"),
        SIXB_CONTEXT_DIR: join(directory, name),
      }
      const file = (path: string) => join(env.SIXB_MEMORY_DIR, "user", path)
      return {
        run: async (...args: string[]) => {
          const result = await runSandboxCli(baseUrl.href, ["memory", ...args], env)
          return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null }
        },
        read: (path: string) => readFile(file(path), "utf8"),
        write: async (path: string, contents: string) => {
          await mkdir(dirname(file(path)), { recursive: true })
          await writeFile(file(path), contents)
        },
        remove: (path: string) => rm(file(path)),
      }
    }

    try {
      const a = sandbox("a")
      expect((await a.run("pull", "user")).json).toEqual({
        repo: "user",
        revision: 0,
        updated: [],
        conflicts: [],
      })
      expect(await a.read("MEMORY.md")).toBe("# Memory\n\n")

      await a.write("MEMORY.md", "# Memory\n\n- Billing projects: [[projects/payments]]\n")
      await a.write("projects/payments.md", "- Invoices exclude VAT\n")
      const first = await a.run("save", "user", "-m", "Remember invoices exclude VAT")
      expect(first.exitCode).toBe(0)
      expect(first.json).toEqual({
        repo: "user",
        saved: true,
        revision: 1,
        changed: ["MEMORY.md", "projects/payments.md"],
      })
      expect((await a.run("save", "user", "-m", "Again")).json).toMatchObject({ saved: false })

      const b = sandbox("b")
      expect((await b.run("pull", "user")).json).toMatchObject({
        revision: 1,
        updated: ["MEMORY.md", "projects/payments.md"],
      })

      await a.write("projects/payments.md", "- Invoices exclude VAT\n- Paid net 30\n")
      expect((await a.run("save", "user", "-m", "Add terms")).json).toMatchObject({ revision: 2 })

      await b.write("projects/payments.md", "- Invoices exclude VAT\n- In EUR\n")
      await b.write("team.md", "- Priya leads payments\n")
      const rejected = await b.run("save", "user", "-m", "Add currency")
      expect(rejected.exitCode).toBe(1)
      expect(rejected.json).toEqual({
        repo: "user",
        saved: false,
        revision: 2,
        conflicts: [{ path: "projects/payments.md", theirs: "projects/payments.md.theirs" }],
        hint: "Merge each .theirs file into its file, delete it, then save again.",
      })
      expect(await b.read("projects/payments.md.theirs")).toBe(
        "- Invoices exclude VAT\n- Paid net 30\n"
      )
      const unresolved = await b.run("save", "user", "-m", "Add currency")
      expect(unresolved.exitCode).not.toBe(0)
      expect(unresolved.stderr).toContain("projects/payments.md.theirs")

      await b.write("projects/payments.md", "- Invoices exclude VAT\n- Paid net 30\n- In EUR\n")
      await b.remove("projects/payments.md.theirs")
      expect((await b.run("save", "user", "-m", "Add currency")).json).toEqual({
        repo: "user",
        saved: true,
        revision: 3,
        changed: ["projects/payments.md", "team.md"],
      })

      expect((await a.run("pull", "user")).json).toMatchObject({
        revision: 3,
        updated: ["projects/payments.md", "team.md"],
        conflicts: [],
      })
      expect(await a.read("projects/payments.md")).toBe(
        "- Invoices exclude VAT\n- Paid net 30\n- In EUR\n"
      )
    } finally {
      listener.stop(true)
      await rm(directory, { recursive: true, force: true })
    }
  })

  // Remove the dataset, sync or pipeline reads from SIXB_API_ROUTES; that command gets a 403.
  test("reads datasets, syncs and pipelines with the run's grants", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)

    try {
      const cli = (...args: string[]) => runSandboxCli(baseUrl.href, args)
      const [datasets, rows, hidden, syncs, syncRuns, pipelines, pipelineRuns] = await Promise.all([
        cli("datasets", "list"),
        cli("datasets", "rows", "device_readings"),
        cli("datasets", "get", "payroll"),
        cli("syncs", "list"),
        cli("sync-runs", "list"),
        cli("pipelines", "list"),
        cli("pipeline-runs", "list"),
      ])

      expect(datasets.exitCode).toBe(0)
      expect(JSON.parse(datasets.stdout).map((dataset: { id: string }) => dataset.id)).toEqual([
        "device_readings",
      ])
      expect(JSON.parse(rows.stdout)).toMatchObject({ rows: [{ id: "fan-1", celsius: 21.5 }] })
      expect(hidden.exitCode).toBe(3)
      expect(JSON.parse(hidden.stderr).error.status).toBe(404)
      for (const result of [syncs, syncRuns, pipelines, pipelineRuns]) {
        expect(result).toMatchObject({ exitCode: 0, stderr: "" })
      }
    } finally {
      listener.stop(true)
    }
  })

  test("keeps the sandbox CLI compatible with the real API", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime()
    const directory = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-api-"))
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => app.fetch(request),
    })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)

    try {
      const cli = (args: readonly string[]) => runSandboxCli(baseUrl.href, args)
      const invalidQueryPath = join(directory, "invalid-query.json")
      const actionParamsPath = join(directory, "action-params.json")
      const uploadPath = join(directory, "upload.txt")
      const downloadPath = join(directory, "download.txt")
      await Promise.all([
        writeFile(invalidQueryPath, JSON.stringify({ kind: "start" })),
        writeFile(actionParamsPath, "{}"),
        writeFile(uploadPath, "uploaded through the agent CLI"),
      ])

      // Each process is independent of the others in its round, so a round runs concurrently.
      const [
        project,
        ontology,
        objects,
        objectList,
        graph,
        invalidQuery,
        action,
        upload,
        download,
      ] = await Promise.all([
        cli(["project", "show"]),
        cli(["ontology", "get", "device"]),
        cli(["objects", "get", "device", "fan-1"]),
        cli(["objects", "list", "--type", "device"]),
        cli(["objects", "inspect", "device", "fan-1", "--depth", "1"]),
        cli(["objects", "query", "--file", invalidQueryPath]),
        cli([
          "actions",
          "request",
          "label-device",
          "--subject",
          "fan-1",
          "--type",
          "device",
          "--file",
          actionParamsPath,
        ]),
        cli(["files", "upload", uploadPath]),
        cli([
          "files",
          "download",
          "workflow-run",
          "completed-workflow-run",
          "--path",
          "/output/document",
          "--output",
          downloadPath,
        ]),
      ])

      expect(project.exitCode).toBe(0)
      expect(JSON.parse(project.stdout)).toMatchObject({ id: PROJECT_ID })

      expect(ontology.exitCode).toBe(0)
      expect(JSON.parse(ontology.stdout)).toMatchObject({
        id: "device",
        links: [expect.objectContaining({ id: "contract" })],
      })

      expect(objects.exitCode).toBe(0)
      expect(JSON.parse(objects.stdout)).toMatchObject({
        objects: [expect.objectContaining({ objectTypeId: "device", primaryId: "fan-1" })],
      })

      expect(objectList.exitCode).toBe(0)
      expect(JSON.parse(objectList.stdout)).toMatchObject({
        objects: [expect.objectContaining({ objectTypeId: "device", primaryId: "fan-1" })],
        hasMore: false,
      })

      expect(graph.exitCode).toBe(0)
      expect(JSON.parse(graph.stdout)).toMatchObject({
        object: { objectTypeId: "device", primaryId: "fan-1" },
        relatedObjects: expect.arrayContaining([
          expect.objectContaining({ objectTypeId: "contract", primaryId: "contract-1" }),
        ]),
        links: [
          expect.objectContaining({
            sourceTypeId: "device",
            sourceId: "fan-1",
            linkId: "contract",
            targetTypeId: "contract",
            targetId: "contract-1",
          }),
        ],
      })

      expect(invalidQuery.exitCode).toBe(3)
      expect(JSON.parse(invalidQuery.stderr)).toMatchObject({
        error: {
          code: "http_error",
          status: 400,
          issues: [
            expect.objectContaining({
              code: expect.any(String),
              message: expect.any(String),
              path: expect.any(String),
            }),
          ],
        },
      })

      expect(action.exitCode).toBe(0)
      const actionResult = JSON.parse(action.stdout) as { id: string }
      expect(actionResult).toMatchObject({
        id: expect.any(String),
        actionId: "label-device",
        status: "succeeded",
      })

      expect(upload.exitCode).toBe(0)
      const uploadedFile = JSON.parse(upload.stdout)
      expect(uploadedFile).toMatchObject({
        fileName: "upload.txt",
        sizeBytes: 30,
      })

      expect(download.exitCode).toBe(0)
      expect(JSON.parse(download.stdout)).toEqual({ downloaded: true, output: downloadPath })
      expect(await readFile(downloadPath, "utf8")).toBe("workflow result")

      const workflowInputPath = join(directory, "workflow-input.json")
      await writeFile(workflowInputPath, JSON.stringify({ document: uploadedFile }))
      const [actionRuns, workflow] = await Promise.all([
        cli(["action-runs", "list", "--action", "label-device"]),
        cli(["workflows", "start", "inspect-devices", "--file", workflowInputPath]),
      ])

      expect(actionRuns.exitCode).toBe(0)
      expect(JSON.parse(actionRuns.stdout)).toMatchObject({
        runs: [expect.objectContaining({ id: actionResult.id, actionId: "label-device" })],
        hasMore: false,
      })

      expect(workflow.exitCode).toBe(0)
      expect(JSON.parse(workflow.stdout)).toMatchObject({
        runId: expect.any(String),
        workflowId: "inspect-devices",
      })
    } finally {
      listener.stop(true)
      await rm(directory, { recursive: true, force: true })
    }
  })
})

// Removal proof: bind run-token requests with `bindRequestExecution` again in server.ts and every test
// here fails — what a request starts gets a fresh root `http` execution as parent, a new correlation
// id, and the agent's service account as requester for a workflow AI task.
describe("runs run-token requests inside the agent run's execution", () => {
  test("keeps a conversation's requester and correlation on the actions it requests", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime()
    const agentExecution = await executionById(storage, agentExecutionId)

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl)

    await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      requestedBy: { type: "user", id: "usr_requester" },
      correlationId: "request-main",
      requesterGroupIds: agentExecution.requesterGroupIds,
    })
  })

  test("makes a subagent's actions children of the subagent's execution", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime({
      executionKind: "subagent",
    })

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl)

    await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      requestedBy: { type: "user", id: "usr_requester" },
      correlationId: "request-main",
    })
  })

  test("keeps the workflow's requester while a workflow AI task keeps its own access", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime({
      executionKind: "workflow",
    })
    labelDeviceRequesters.length = 0

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl)

    await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      requestedBy: { type: "user", id: "usr_requester" },
      correlationId: "test_correlation:parent-workflow-run",
    })
    // The action's own handlers see the workflow's requester too.
    const workflowRequester = { type: "user", id: "usr_requester" } as const
    expect(labelDeviceRequesters).toEqual([
      { phase: "validate", requestedBy: workflowRequester },
      { phase: "edits", requestedBy: workflowRequester },
    ])

    // The requester can view notes; the task's groups cannot, and they still decide.
    const objectTypes = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(objectTypes.status).toBe(200)
    await expect(objectTypes.json()).resolves.toEqual([
      expect.objectContaining({ id: "contract" }),
      expect.objectContaining({ id: "device" }),
    ])
  })

  test("makes a workflow a conversation starts a child of the agent's execution", async () => {
    const { app, apiBaseUrl, agentExecutionId, sixb, storage } = await createRunTokenRuntime()
    const document = await sixb.blobStorage.put({
      body: new TextEncoder().encode("device report"),
      fileName: "report.txt",
      mediaType: "text/plain",
    })

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflows/inspect-devices/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { document: fileRefJson(document) } }),
      })
    )
    expect(response.status).toBe(202)
    const { runId } = (await response.json()) as { runId: string }

    const workflowRun = await storage.workflowRuns.getById({ projectId: PROJECT_ID, id: runId })
    if (!workflowRun) throw new Error("Expected the requested workflow run.")
    await expect(executionById(storage, workflowRun.executionId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      requestedBy: { type: "user", id: "usr_requester" },
      correlationId: "request-main",
    })
  })

  test("ignores request and correlation ids the caller sends", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime()

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl, {
      "x-correlation-id": "forged-correlation",
      "x-request-id": "forged-request",
    })

    await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      correlationId: "request-main",
    })
  })

  // Removal proof: pass `attempt: 1` instead of the run's attempt to
  // bindModelExecutionAttempt in bindAgentRunRequestExecution and the usage row's attempt is 1.
  test("accounts a search's embedding to the run's execution, attempt and requester", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime({
      executionKind: "workflow",
      attempt: 2,
    })
    for (const [id, subject] of [
      ["limit-requester", { type: "user", id: "usr_requester" }],
      ["limit-agent", { type: "serviceAccount", id: "svc_agent_assistant" }],
    ] as const) {
      await storage.aiLimits.createPolicy({
        id,
        projectId: PROJECT_ID,
        subject,
        limit: { meter: "tokens.total", amount: 1_000 },
      })
    }

    const search = await app.fetch(
      new Request(`${apiBaseUrl}/api/objects/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: deviceSearchQuery() }),
      })
    )
    expect(search.status).toBe(200)

    await expect(
      storage.aiUsage.getLatestForExecution({
        projectId: PROJECT_ID,
        executionId: agentExecutionId,
      })
    ).resolves.toMatchObject({
      executionId: agentExecutionId,
      attempt: 2,
      usage: { inputTokens: 7 },
    })

    // The limit subject is the workflow's requester, not the task's service account.
    const statuses = await storage.aiLimits.listPolicyStatuses({ projectId: PROJECT_ID })
    const consumed = Object.fromEntries(
      statuses.map((status) => [status.policy.id, status.consumption.actual])
    )
    expect(consumed).toEqual({
      "limit-requester": { meter: "tokens.total", amount: 7 },
      "limit-agent": { meter: "tokens.total", amount: 0 },
    })
  })

  // Removal proof: build the forwarded request without the caller's `signal` in
  // resolveRunTokenRequest and the embedding runs to its own timeout, never aborted.
  test("cancels the forwarded work when the caller aborts", async () => {
    let embedding: AbortSignal | undefined
    let embeddingStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      embeddingStarted = resolve
    })
    const { app, apiBaseUrl } = await createRunTokenRuntime({
      embed: async ({ texts, signal }) => {
        embedding = signal
        embeddingStarted()
        await abortedOrTimedOut(signal, 2_000)
        return { vectors: texts.map(() => [1, 0, 0]), usage: { inputTokens: 7 } }
      },
    })

    const caller = new AbortController()
    const response = app.fetch(
      new Request(`${apiBaseUrl}/api/objects/query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: deviceSearchQuery() }),
        signal: caller.signal,
      })
    )
    await started
    caller.abort()
    await Promise.resolve(response).catch(() => undefined)

    expect(embedding?.aborted).toBe(true)
  })

  // Removal proof: restore the `!host.auth.isEnabled()` shortcut in resolveAgentRunAuthState and
  // both fail — the request becomes a root auth-disabled request, unrestricted for a workflow task.
  test("keeps an auth-disabled conversation unrestricted inside its execution", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime({
      auth: false,
    })

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl)

    const execution = await actionRunExecution(storage, actionRunId)
    expect(execution).toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      correlationId: "request-main",
    })
    expect(execution.requestedBy).toBeUndefined()
  })

  test("limits an auth-disabled workflow AI task to its groups", async () => {
    const { app, apiBaseUrl, agentExecutionId, storage } = await createRunTokenRuntime({
      auth: false,
      executionKind: "workflow",
    })

    const objectTypes = await app.fetch(new Request(`${apiBaseUrl}/api/object-types`))
    expect(objectTypes.status).toBe(200)
    await expect(objectTypes.json()).resolves.toEqual([
      expect.objectContaining({ id: "contract" }),
      expect.objectContaining({ id: "device" }),
    ])

    const actionRunId = await labelDeviceWithRunToken(app, apiBaseUrl)
    await expect(actionRunExecution(storage, actionRunId)).resolves.toMatchObject({
      source: { type: "execution", executionId: agentExecutionId },
      requestedBy: { type: "user", id: "usr_requester" },
    })
  })
})

function deviceSearchQuery() {
  return {
    kind: "vector",
    input: { kind: "start", objectTypeId: "device" },
    profile: "content",
    vector: "fan",
    k: 1,
  }
}

/** Resolve once the signal aborts, or after `timeoutMs` so a missed abort cannot hang the test. */
function abortedOrTimedOut(signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}

async function labelDeviceWithRunToken(
  app: AgentApi,
  apiBaseUrl: string,
  headers: Readonly<Record<string, string>> = {}
): Promise<string> {
  const response = await app.fetch(
    new Request(`${apiBaseUrl}/api/actions/label-device`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
      }),
    })
  )
  expect(response.status).toBe(200)

  const run = (await response.json()) as { id: string }
  return run.id
}

async function actionRunExecution(storage: InMemoryStorage, actionRunId: string) {
  const run = await storage.actionRuns.getById({ projectId: PROJECT_ID, id: actionRunId })
  if (!run) throw new Error(`Expected action run '${actionRunId}'.`)

  return executionById(storage, run.executionId)
}

async function executionById(storage: InMemoryStorage, id: string) {
  const execution = await storage.executions.getById({ projectId: PROJECT_ID, id })
  if (!execution) throw new Error(`Expected execution '${id}'.`)

  return execution
}

type GatedCall = "ontology action" | "external action" | "workflow"

/** What each mode holds; the rest runs. */
const HELD_BY_MODE: Readonly<Record<AgentApprovalMode, readonly GatedCall[]>> = {
  manual: ["ontology action", "external action", "workflow"],
  "accept-edits": ["external action", "workflow"],
  auto: [],
}

describe("agent approval gate", () => {
  // Guard proof: drop the `gateAgentApiCall` call from `resolveRunTokenRequest`; every held
  // case below finds its run in storage, because the route ran it.
  for (const mode of AGENT_APPROVAL_MODES) {
    test(`${mode} holds exactly ${HELD_BY_MODE[mode].join(", ") || "nothing"}`, async () => {
      const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: mode })

      for (const call of ["ontology action", "external action", "workflow"] as const) {
        const runId = `run-${call.replace(" ", "-")}`
        const response = await requestGatedCall(app, apiBaseUrl, call, runId)
        const body = (await response.json()) as { status?: string }

        const held = HELD_BY_MODE[mode].includes(call)
        expect({
          call,
          status: response.status,
          held: body.status === "awaiting_approval",
        }).toEqual({ call, status: call === "workflow" || held ? 202 : 200, held })
        expect({ call, ran: await gatedCallRan(storage, call, runId) }).toEqual({
          call,
          ran: !held,
        })
      }

      const { approvals } = await storage.agents.approvals.list({ projectId: PROJECT_ID })
      expect(approvals.map((approval) => approval.status)).toEqual(
        HELD_BY_MODE[mode].map(() => "pending")
      )
    })
  }

  // Guard proof: count only a writeback as external in `prepareActionRequest`; the call runs.
  test("accept-edits holds an action whose effects reach beyond Sixb", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      approvalMode: "accept-edits",
    })

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/actions/notify-device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
          runId: "act_notify",
        }),
      })
    )

    expect(response.status).toBe(202)
    expect(await storage.actionRuns.getById({ projectId: PROJECT_ID, id: "act_notify" })).toBeNull()
  })

  // Guard proof: drop the media type check from the gate's readBody; evil_1 runs on run_ping's
  // approval, because the route reads the form field the gate never saw.
  test("an approved call can't be replayed as another through a body the route reads differently", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime({
      approvalMode: "manual",
    })
    await requestGatedCall(app, apiBaseUrl, "workflow", "run_ping")
    const { approvals } = await storage.agents.approvals.list({ projectId: PROJECT_ID })
    const [approval] = approvals
    if (!approval) throw new Error("Expected the held call.")
    expect((await decideAs(sixb, approval, "approve")).status).toBe(200)

    // JSON to the gate, the approved call; a form to the route, another run.
    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflows/ping-devices/runs`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: JSON.stringify({ input: {}, runId: "run_ping", x: "&runId=evil_1&" }),
      })
    )

    expect(response.status).toBe(415)
    expect(await gatedCallRan(storage, "workflow", "evil_1")).toBe(false)
  })

  // Guard proof: lowercase the media type in the gate's readBody again; the gate reads run_ping
  // from `Application/JSON`, the route reads no body, and the request starts a new run.
  test("an approved call can't be replayed as a new run through a media type's case", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime({
      approvalMode: "manual",
    })
    await requestGatedCall(app, apiBaseUrl, "workflow", "run_ping")
    const { approvals } = await storage.agents.approvals.list({ projectId: PROJECT_ID })
    const [approval] = approvals
    if (!approval) throw new Error("Expected the held call.")
    expect((await decideAs(sixb, approval, "approve")).status).toBe(200)
    const before = (await storage.workflowRuns.list({ projectId: PROJECT_ID })).runs.length

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/workflows/ping-devices/runs`, {
        method: "POST",
        headers: { "content-type": "Application/JSON" },
        body: JSON.stringify({ input: {}, runId: "run_ping" }),
      })
    )

    expect(response.status).toBe(415)
    expect((await storage.workflowRuns.list({ projectId: PROJECT_ID })).runs).toHaveLength(before)
  })

  test("a turn from before approval modes runs what it asks, as it always did", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime()

    const response = await requestGatedCall(app, apiBaseUrl, "external action", "act_old")

    expect(response.status).toBe(200)
    expect(await gatedCallRan(storage, "external action", "act_old")).toBe(true)
  })

  test("a held call answers what the CLI prints, and asking again holds the same approval", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })

    const first = await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")
    const again = await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")
    const [approval] = (await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals

    const body = {
      status: "awaiting_approval",
      approval: {
        id: approval?.id,
        kind: "action",
        actionId: "sync-device",
        subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
      },
      message:
        "It has not run. The user approves or denies it in the conversation, and you resume with a <sixb_approval> block. Do not retry it, work around it, or continue steps that depend on it; end your turn.",
    }
    expect(await first.json()).toEqual(body)
    expect(await again.json()).toEqual(body)
    expect(approval).toMatchObject({
      runId: "run-1",
      callerRunId: "run-1",
      requestedBy: { type: "user", id: "usr_requester" },
      mode: "manual",
      call: {
        kind: "action",
        actionId: "sync-device",
        params: { label: "Fan" },
        actionRunId: "act_sync",
        effect: "external",
      },
    })
    expect((await storage.agents.approvals.list({ projectId: PROJECT_ID })).total).toBe(1)
  })

  test("an approved call asked again returns its one run", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime({
      approvalMode: "manual",
    })
    await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")
    const [approval] = (await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals
    if (!approval) throw new Error("Expected a held call.")

    const decided = await decideAs(sixb, approval, "approve")
    const again = await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")

    expect(decided.status).toBe(200)
    expect(await decided.json()).toMatchObject({
      approval: { status: "approved", outcome: { kind: "action-run", runId: "act_sync" } },
    })
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ id: "act_sync", status: "succeeded" })
    expect((await storage.actionRuns.list({ projectId: PROJECT_ID })).total).toBe(1)
  })

  test("a denied call asked again is refused, and never runs", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime({
      approvalMode: "manual",
    })
    await requestGatedCall(app, apiBaseUrl, "workflow", "run_ping")
    const [approval] = (await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals
    if (!approval) throw new Error("Expected a held call.")

    expect((await decideAs(sixb, approval, "deny")).status).toBe(200)
    const again = await requestGatedCall(app, apiBaseUrl, "workflow", "run_ping")

    expect(again.status).toBe(403)
    expect(await again.json()).toEqual({ error: "The user denied this request. It did not run." })
    expect(await gatedCallRan(storage, "workflow", "run_ping")).toBe(false)
  })

  test("a run id that names another held call is refused", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })
    await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")

    const other = await requestGatedCall(app, apiBaseUrl, "ontology action", "act_sync")

    expect(other.status).toBe(409)
    expect(await gatedCallRan(storage, "ontology action", "act_sync")).toBe(false)
  })

  test("a call held for approval must name its run", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/actions/label-device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
        }),
      })
    )

    expect(response.status).toBe(400)
    expect((await storage.actionRuns.list({ projectId: PROJECT_ID })).total).toBe(0)
    expect((await storage.agents.approvals.list({ projectId: PROJECT_ID })).total).toBe(0)
  })

  test("a call the route would refuse is refused, not held", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })

    const response = await app.fetch(
      new Request(`${apiBaseUrl}/api/actions/sync-device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "device", primaryId: "fan-1" },
          params: { label: 42 },
          runId: "act_bad",
        }),
      })
    )

    expect(response.status).toBe(400)
    expect((await storage.agents.approvals.list({ projectId: PROJECT_ID })).total).toBe(0)
  })

  // Guard proof: hold `body.input` as it came in `prepareWorkflowCall`, without
  // `prepareBoundWorkflowRequest`; the invalid start is held, and fails only once approved.
  test("a workflow start is held as its run would store it, and refused when its input is not", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })
    const start = (input: unknown, runId: string) =>
      app.fetch(
        new Request(`${apiBaseUrl}/api/workflows/relabel-devices/runs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input, runId }),
        })
      )

    const invalid = await start({ label: 42 }, "run_bad")
    const held = await start({ label: "Fan" }, "run_good")

    expect(invalid.status).toBe(400)
    expect(held.status).toBe(202)
    expect((await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals).toEqual([
      expect.objectContaining({
        call: {
          kind: "workflow",
          workflowId: "relabel-devices",
          input: { label: "Fan" },
          workflowRunId: "run_good",
        },
      }),
    ])
  })

  // Guard proofs: drop `approvalMode` from the child's spec in this test, and the call runs; list
  // the thread's approvals without `serializeApprovals`, and the route names no sub-agent.
  test("a child's call is held for the turn that spawned it, with the child's mode", async () => {
    const { app, apiBaseUrl, sixb, storage } = await createRunTokenRuntime({
      executionKind: "subagent",
      approvalMode: "manual",
    })

    const response = await requestGatedCall(app, apiBaseUrl, "ontology action", "act_child")

    expect(response.status).toBe(202)
    expect((await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals).toEqual([
      expect.objectContaining({ runId: "parent-run-1", callerRunId: "child-run-1" }),
    ])
    expect(await gatedCallRan(storage, "ontology action", "act_child")).toBe(false)

    const listed = await asRequester(sixb).handle(
      jsonRequest("GET", "/api/agent-threads/thread-1/approvals")
    )
    expect(await listed.json()).toMatchObject({
      approvals: [{ callerRunId: "child-run-1", caller: { runId: "child-run-1", key: "inspect" } }],
    })
  })

  test("a workflow AI task runs its calls on its own", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({
      executionKind: "workflow",
    })

    const response = await requestGatedCall(app, apiBaseUrl, "external action", "act_task")

    expect(response.status).toBe(200)
    expect(await gatedCallRan(storage, "external action", "act_task")).toBe(true)
  })

  // Guard proof: add the decision route to SIXB_API_ROUTES with `agentApi: true` (and an
  // `agentEffect` the gate forwards, such as `memory`); a run token reaches it, and an Agent whose
  // requester may run the Agent approves its own call. The mode routes are not open to run tokens
  // either.
  test("the Agent cannot reach the decision route", async () => {
    const { app, apiBaseUrl, storage } = await createRunTokenRuntime({ approvalMode: "manual" })
    await requestGatedCall(app, apiBaseUrl, "external action", "act_sync")
    const [approval] = (await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals
    if (!approval) throw new Error("Expected a held call.")
    const path = `/api/agent-threads/thread-1/approvals/${approval.id}/decision`

    const response = await app.fetch(
      new Request(`${apiBaseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      })
    )

    // A run token never reaches the route: the request never reaches the decision handler.
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: `A run token cannot call POST ${path}.`,
    })
    expect(
      await storage.agents.approvals.getById({ projectId: PROJECT_ID, id: approval.id })
    ).toMatchObject({ status: "pending" })
  })

  test("the sandbox CLI prints a held call and exits with code 4", async () => {
    const { app, apiBaseUrl } = await createRunTokenRuntime({
      approvalMode: "manual",
    })
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => app.fetch(r) })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)

    try {
      const held = await runSandboxCli(baseUrl.href, [
        "actions",
        "request",
        "label-device",
        "--subject",
        "fan-1",
        "--type",
        "device",
      ])

      expect(held.exitCode).toBe(4)
      expect(JSON.parse(held.stdout)).toMatchObject({
        status: "awaiting_approval",
        approval: { actionId: "label-device" },
      })
      expect(held.stderr).toBe("")
    } finally {
      listener.stop(true)
    }
  })
})

describe("a run token and the project's branches", () => {
  const branch = "feature/invoices"
  const machine = "agent-sandbox"

  async function branchRuntime(options: Parameters<typeof createRunTokenRuntime>[0] = {}) {
    const runtime = await createRunTokenRuntime({ codeManager: true, ...options })
    const { app, storage } = runtime
    const post = (path: string, body: unknown) =>
      app.fetch(jsonRequest("POST", `/api/branches${path}`, body))
    const copies = () => storage.hostedBranches.listCopies({ projectId: PROJECT_ID })

    /** What a branch worker writes once production's providers made the copy. */
    const copyTaken = (name: string) =>
      storage.hostedBranches.updateCopy(
        { projectId: PROJECT_ID, name, at: new Date() },
        { takenAt: new Date() }
      )
    return { ...runtime, post, copies, copyTaken }
  }

  // The approval mode holds what changes the ontology or reaches beyond Sixb: a copy nothing else
  // reads is neither. Guard checks: set `agentApi: false` on one of the four routes
  // (`http/api-routes.ts`): it answers 403; answer the person's holder for an agent in
  // `callingHolder` (`branches/people.ts`): the copy is its requester's.
  test("works on its conversation's own copy, without asking, whatever the approval mode", async () => {
    const { post, copies, copyTaken } = await branchRuntime({ approvalMode: "manual" })

    const created = await post("/copies", { name: branch })
    expect(created.status).toBe(202)
    const copy = (await created.json()) as { name: string }
    expect(copy).toMatchObject({
      branch,
      holder: { kind: "agent", threadId: "thread-1" },
      requestedBy: { type: "user", id: "usr_requester" },
      data: { state: "copying" },
    })
    expect((await post("/copies/open", { name: branch, machine })).status).toBe(202)

    await copyTaken(copy.name)
    const answer = await post("/copies/open", { name: branch, machine })
    expect(answer.status).toBe(200)
    const { opened } = (await answer.json()) as { opened: { copy: string; runtime: string } }
    // The branch signs its requester in, in their groups.
    expect(opened).toMatchObject({
      copy: copy.name,
      person: { id: "usr_requester", groupIds: [agentRuntime.id] },
    })

    const runtime = { copy: opened.copy, runtime: opened.runtime }
    expect(await (await post("/copies/keep-open", runtime)).json()).toEqual({ open: true })
    expect((await copies())[0]?.runtime).toMatchObject({ userId: "usr_requester", machine })
    expect(await (await post("/copies/close", runtime)).json()).toEqual({ closed: true })
    expect((await copies())[0]?.runtime).toBeNull()
  })

  // A sub-agent works for its parent's conversation. Guard check: read `run.threadId` instead of
  // `agentRunConversation` in `callingHolder`: the copy is held by the child's own thread.
  test("gives a child agent its conversation's copy", async () => {
    const { post } = await branchRuntime({ executionKind: "subagent" })

    const created = await post("/copies", { name: branch })

    expect(created.status).toBe(202)
    expect(await created.json()).toMatchObject({ holder: { kind: "agent", threadId: "thread-1" } })
  })

  test("gives a workflow AI task none, since it has no conversation", async () => {
    const { post, copies } = await branchRuntime({ executionKind: "workflow" })

    const refused = await post("/copies", { name: branch })

    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({
      error: "[Sixb] An agent works on a branch from a conversation, not from a workflow.",
    })
    expect(await copies()).toEqual([])
  })

  test("is refused when its requester may not manage the project's code", async () => {
    const { post, copies } = await branchRuntime({ codeManager: false })

    expect((await post("/copies", { name: branch })).status).toBe(403)
    expect((await post("/copies/open", { name: branch, machine })).status).toBe(403)
    expect(await copies()).toEqual([])
  })

  // Deleting a copy, and everything about previews, stays a person's. Guard check: set
  // `agentApi: true` on one of these routes (`http/api-routes.ts`), with the `branch` effect.
  test("deletes no copy, and reaches no preview", async () => {
    const { app, post, copies } = await branchRuntime()
    const { name: copy } = (await (await post("/copies", { name: branch })).json()) as {
      name: string
    }

    for (const [method, path, body] of [
      ["DELETE", `/api/branches/copies?copy=${encodeURIComponent(copy)}`],
      ["GET", "/api/branches"],
      ["POST", "/api/branches", { name: branch }],
      ["POST", "/api/branches/start", { name: branch }],
      ["POST", "/api/branches/refresh", { name: branch }],
      ["POST", "/api/branches/stop", { name: branch }],
      ["POST", "/api/branches/sign-in", { name: branch }],
      ["POST", "/api/branches/cli-sign-in", { name: branch }],
      ["DELETE", `/api/branches?name=${encodeURIComponent(branch)}`],
    ] as const) {
      const response = await app.fetch(jsonRequest(method, path, body))

      expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 })
      expect(await response.json()).toEqual({
        error: `A run token cannot call ${method} ${path.split("?")[0]}.`,
      })
    }

    expect((await copies()).map(({ name, wanted }) => ({ name, wanted }))).toEqual([
      { name: copy, wanted: "kept" },
    ])
  })
})

describe("approval mode routes", () => {
  test("keep the requester's default and their choice in a thread, and list what waits", async () => {
    const { app, apiBaseUrl, sixb } = await createRunTokenRuntime({ approvalMode: "manual" })
    await requestGatedCall(app, apiBaseUrl, "workflow", "run_ping")
    const routes = asRequester(sixb)
    const send = async (method: string, path: string, body?: unknown) => {
      const response = await routes.handle(jsonRequest(method, path, body))
      return { status: response.status, body: await response.json() }
    }

    expect(await send("GET", "/api/agent/preferences")).toEqual({
      status: 200,
      body: { approvalMode: "auto", approvalModeSource: "fallback" },
    })
    expect(await send("PUT", "/api/agent/preferences", { approvalMode: "accept-edits" })).toEqual({
      status: 200,
      body: { approvalMode: "accept-edits", approvalModeSource: "default" },
    })
    expect(await send("PUT", "/api/agent/preferences", { approvalMode: "ask" })).toMatchObject({
      status: 422,
    })
    expect(
      await send("PUT", "/api/agent-threads/thread-1/approval-mode", { approvalMode: "auto" })
    ).toMatchObject({
      status: 200,
      body: { id: "thread-1", approvalMode: "auto", approvalModeSource: "thread" },
    })
    expect(await send("GET", "/api/agent-threads/thread-1")).toMatchObject({
      status: 200,
      body: { approvalMode: "auto", approvalModeSource: "thread" },
    })
    expect(
      await send("PUT", "/api/agent-threads/thread-1/approval-mode", { approvalMode: null })
    ).toMatchObject({
      status: 200,
      body: { approvalMode: "accept-edits", approvalModeSource: "default" },
    })

    const waiting = await send("GET", "/api/agent-approvals?status=pending")
    const inThread = await send("GET", "/api/agent-threads/thread-1/approvals?runId=run-1")
    expect(waiting).toMatchObject({
      status: 200,
      body: {
        total: 1,
        approvals: [{ status: "pending", reported: false, call: { kind: "workflow" } }],
      },
    })
    expect(inThread.body).toEqual(waiting.body)
  })

  // Guard proof: drop `run` from the decision route's response; nothing tells the caller the turn
  // resumed, or which turn follows it.
  test("the last decision of a paused turn answers with the turn that resumes it", async () => {
    const { app, apiBaseUrl, sixb, storage, runId, executionToken } = await createRunTokenRuntime({
      approvalMode: "manual",
      models: { language: [routeLanguageModel] },
    })
    await requestGatedCall(app, apiBaseUrl, "ontology action", "act_label")
    await storage.agents.runs.finish({
      projectId: PROJECT_ID,
      id: runId,
      executionToken,
      status: "succeeded",
      finishReason: "awaiting_approval",
    })
    const [approval] = (await storage.agents.approvals.list({ projectId: PROJECT_ID })).approvals
    if (!approval) throw new Error("Expected a held call.")
    const routes = asRequester(sixb)

    const paused = await routes.handle(jsonRequest("GET", "/api/agent-threads/thread-1/runs"))
    const decided = await decideAs(sixb, approval, "approve")

    expect(await paused.json()).toMatchObject({
      runs: [{ id: runId, status: "succeeded", finishReason: "awaiting_approval" }],
    })
    expect(decided.status).toBe(200)
    expect(await decided.json()).toMatchObject({
      approval: { status: "approved", reported: true, outcome: { runId: "act_label" } },
      run: { status: "queued", threadId: "thread-1", approvalMode: "manual" },
    })
  })
})

async function requestGatedCall(
  app: AgentApi,
  apiBaseUrl: string,
  call: GatedCall,
  runId: string
): Promise<Response> {
  const subject = { kind: "object", objectTypeId: "device", primaryId: "fan-1" }
  const [path, body] =
    call === "workflow"
      ? ["/api/workflows/ping-devices/runs", { input: {}, runId }]
      : call === "external action"
        ? ["/api/actions/sync-device", { subject, params: { label: "Fan" }, runId }]
        : ["/api/actions/label-device", { subject, runId }]

  return app.fetch(
    new Request(`${apiBaseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

/** Read from storage, never from the response: a held call has no run. */
async function gatedCallRan(
  storage: InMemoryStorage,
  call: GatedCall,
  runId: string
): Promise<boolean> {
  const run =
    call === "workflow"
      ? await storage.workflowRuns.getById({ projectId: PROJECT_ID, id: runId })
      : await storage.actionRuns.getById({ projectId: PROJECT_ID, id: runId })
  return run !== null
}

/** The decision route, called by the turn's requester in their own session. */
function decideAs(
  sixb: SixbHost,
  approval: AgentApprovalRecord,
  decision: "approve" | "deny"
): Promise<Response> {
  return asRequester(sixb).handle(
    jsonRequest(
      "POST",
      `/api/agent-threads/${approval.threadId}/approvals/${approval.id}/decision`,
      { decision }
    )
  )
}

/** The Agent routes as the turn's requester reaches them, in their own session. */
function asRequester(sixb: SixbHost) {
  const context: AuthorizationContext = {
    principal: { type: "user", id: "usr_requester" },
    sessionId: "session-agent",
    groupIds: [agentRuntime.id],
    roleIds: [agentRole.id],
    grants: { ...emptyGrantIndex(), "run:agent": true },
  }
  const app = new Elysia()
  app.derive(({ request }) => ({
    sixb: bindRequestExecution(sixb, {
      request,
      authorization: {
        type: "principal",
        credential: { type: "session", id: "session-agent" },
        context,
      },
    }),
  }))
  registerAgentRoutes(app, sixb)
  registerAgentApprovalRoutes(app, sixb)
  return app
}

function jsonRequest(method: string, path: string, body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

describe("sandbox CLI models", () => {
  test("the sandbox CLI lists models and writes an image with its run token", async () => {
    const png = new Uint8Array([137, 80, 78, 71])
    const painter: ImageModel = {
      providerId: "test",
      modelId: "painter",
      definition: { kind: "image", providerId: "test", modelId: "painter" },
      generate: async () => ({ output: { images: [{ data: png, mediaType: "image/png" }] } }),
    }
    const { app, apiBaseUrl } = await createRunTokenRuntime({
      models: { image: [painter] },
    })
    const directory = await mkdtemp(join(tmpdir(), "sixb-sandbox-cli-models-"))
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => app.fetch(r) })
    const baseUrl = new URL(apiBaseUrl)
    baseUrl.hostname = "127.0.0.1"
    baseUrl.port = String(listener.port)

    try {
      const cli = (args: readonly string[]) => runSandboxCli(baseUrl.href, args)
      const listed = await cli(["models", "list", "--kind", "image"])
      expect(listed.exitCode).toBe(0)
      expect(JSON.parse(listed.stdout)).toEqual([
        {
          kind: "image",
          model: "painter",
          provider: "test",
          default: true,
          price: "price unknown",
        },
      ])

      const output = join(directory, "fox.png")
      const made = await cli(["models", "image", "a fox", "--output", output])
      expect(made.exitCode).toBe(0)
      expect(JSON.parse(made.stdout)).toMatchObject({ model: "painter", files: [output] })
      expect(new Uint8Array(await readFile(output))).toEqual(png)
    } finally {
      listener.stop(true)
      await rm(directory, { recursive: true, force: true })
    }
  })
})

interface AgentApi {
  fetch(request: Request): Promise<Response>
}

/** The sandbox CLI against `baseUrl`, a forwarder that adds the run token, as in a sandbox. */
async function runSandboxCli(
  baseUrl: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {}
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  // This path-level dependency is intentional: it verifies the exact artifact copied into agent
  // sandboxes without making @sixb/cli a runtime dependency of @sixb/server.
  // None of the test process's own `SIXB_*` reaches the CLI: only what each test hands it.
  const cleanEnv = Object.fromEntries(
    Object.entries(Bun.env).filter(([name]) => !name.startsWith("SIXB_"))
  )
  const child = Bun.spawn([process.execPath, SANDBOX_CLI_ARTIFACT, ...args], {
    env: { ...cleanEnv, ...env, SIXB_API_URL: baseUrl },
    stdout: "pipe",
    stderr: "pipe",
  })
  // Bound each process so a wedged CLI fails this test instead of stalling the suite.
  const killer = setTimeout(() => child.kill(), 10_000)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr }
  } finally {
    clearTimeout(killer)
  }
}

async function createRunTokenRuntime(
  options: {
    readonly auth?: boolean
    readonly executionKind?: "conversation" | "subagent" | "workflow"
    readonly leaseExpiresAt?: Date
    /** A workflow AI task's delivery attempt: above 1, the task was redelivered. */
    readonly attempt?: number
    /** Replaces how the device embedding model embeds, keeping its identity. */
    readonly embed?: EmbeddingModel["embed"]
    readonly models?: ModelCatalogInput
    /** The turn's frozen approval mode; omitted, the turn predates approval modes. */
    readonly approvalMode?: AgentApprovalMode
    /** Who owns the conversation the run works for: its requester by default. */
    readonly conversationOwner?: string
    /** Its requester holds can.run(agent), and reads their conversations through the Agent. */
    readonly agentUser?: boolean
    /** Its group may manage the project's code, in a production that can branch its data. */
    readonly codeManager?: boolean
    readonly blobStorage?: BlobStorage
  } = {}
): Promise<{
  /** The API as the run's commands call it: with the run token, unless a request names its own. */
  readonly app: AgentApi
  /** The API with no credential added. */
  readonly api: ReturnType<typeof createSixbApi>
  readonly apiBaseUrl: string
  readonly runToken: string
  readonly executionToken: string
  readonly runId: string
  readonly agentExecutionId: string
  readonly storage: InMemoryStorage
  readonly sixb: SixbHost
}> {
  const storage = new InMemoryStorage()
  const sixb = new SixbHost({
    id: PROJECT_ID,
    ontology: [Contract, Device, PrivateNote],
    actions: [labelDevice, syncDevice, notifyDevice],
    workflows: [inspectDevices, pingDevices, relabelDevices],
    datasets: [deviceReadings, payroll],
    groups: [
      agentRuntime,
      noteReaders,
      ...(options.agentUser ? [agentUsers, threadObservers] : []),
    ],
    roles: [
      agentRole,
      noteReaderRole,
      ...(options.agentUser ? [agentUserRole, threadObserverRole] : []),
      ...(options.codeManager ? [codeManagerRole] : []),
    ],
    models: {
      embedding: [options.embed ? { ...deviceEmbeddings, embed: options.embed } : deviceEmbeddings],
      // can.run(agent) names a project Agent, which needs a language model.
      ...(options.agentUser ? { language: [agentModel] } : {}),
      ...options.models,
    },
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: options.codeManager
      ? branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage())
      : new InMemoryLakeStorage(),
    blobStorage: options.codeManager
      ? branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage())
      : (options.blobStorage ?? new InMemoryBlobStorage()),
    auth: options.auth === false ? undefined : { id: "test", kind: "dev" as const },
  })

  const setup = createTestSixb(sixb)
  await setup.objects.upsert("device", { id: "fan-1", label: "Fan 1" })
  await setup.datasets.ingest(deviceReadings, {
    changes: [change.upsert({ id: "fan-1", celsius: 21.5 })],
  })
  await setup.objects.upsert("contract", { id: "contract-1" })
  await setup.objects.upsertLink("device", "fan-1", "contract", {
    targetTypeId: "contract",
    targetId: "contract-1",
    properties: { relationship: "managed" },
  })

  const completedWorkflowOutput = await sixb.blobStorage.put({
    body: new TextEncoder().encode("workflow result"),
    fileName: "workflow-result.txt",
    mediaType: "text/plain",
  })
  const completedWorkflowExecutionId = await createTestWorkflowExecution(storage.executions, {
    projectId: PROJECT_ID,
    workflowId: inspectDevices.id,
    runId: "completed-workflow-run",
  })
  await storage.workflowRuns.queue({
    id: "completed-workflow-run",
    projectId: PROJECT_ID,
    executionId: completedWorkflowExecutionId,
    workflowId: inspectDevices.id,
    input: { document: fileRefJson(completedWorkflowOutput) },
    queuedAt: NOW,
  })
  await pinnedAt(NOW, () =>
    startTestWorkflowRun(storage.workflowRuns, {
      id: "completed-workflow-run",
      projectId: PROJECT_ID,
    })
  )
  await storage.workflowRuns.nodes.start({
    id: "completed-workflow-node",
    projectId: PROJECT_ID,
    workflowRunId: "completed-workflow-run",
    workflowId: inspectDevices.id,
    nodeIndex: 0,
    nodeType: "step",
    nodeId: inspectDevice.id,
    nodeKey: "inspectDevice",
    input: { document: fileRefJson(completedWorkflowOutput) },
    startedAt: NOW,
  })
  await storage.workflowRuns.nodes.finish({
    id: "completed-workflow-node",
    projectId: PROJECT_ID,
    status: "succeeded",
    output: { document: fileRefJson(completedWorkflowOutput) },
    finishedAt: NOW,
  })
  await storage.workflowRuns.finish({
    id: "completed-workflow-run",
    projectId: PROJECT_ID,
    status: "succeeded",
    output: { document: fileRefJson(completedWorkflowOutput) },
    finishedAt: NOW,
  })

  if (options.executionKind === "workflow") {
    const serviceAccountId = "svc_agent_assistant"
    await storage.auth.serviceAccounts.create({
      id: serviceAccountId,
      projectId: PROJECT_ID,
      name: "Assistant agent",
      status: "active",
      createdByPrincipal: SYSTEM_PRINCIPAL,
      createdAt: NOW,
      updatedAt: NOW,
    })
    await storage.auth.serviceAccountGroupMemberships.upsert({
      projectId: PROJECT_ID,
      serviceAccountId,
      groupId: agentRuntime.id,
      source: "agent",
      createdAt: NOW,
    })
  }

  const threadId = "thread-1"
  const runId =
    options.executionKind === "workflow"
      ? "workflow-node-1"
      : options.executionKind === "subagent"
        ? "child-run-1"
        : "run-1"
  let execution = {
    token: createAgentRunExecutionToken(),
    leaseExpiresAt: options.leaseExpiresAt ?? new Date(Date.now() + 60_000),
  }
  let agentExecutionId: string
  if (options.executionKind === "workflow") {
    await storage.auth.users.create({
      id: "usr_requester",
      projectId: PROJECT_ID,
      email: "requester@example.com",
      createdAt: NOW,
      updatedAt: NOW,
    })
    await storage.auth.groupMemberships.upsert({
      projectId: PROJECT_ID,
      userId: "usr_requester",
      groupId: noteReaders.id,
      source: "manual",
      createdAt: NOW,
    })
    const parentWorkflowExecutionId = await createTestWorkflowExecution(storage.executions, {
      projectId: PROJECT_ID,
      workflowId: inspectDevices.id,
      runId: "parent-workflow-run",
      requestedBy: { type: "user", id: "usr_requester" },
    })
    await storage.workflowRuns.queue({
      id: "parent-workflow-run",
      projectId: PROJECT_ID,
      executionId: parentWorkflowExecutionId,
      workflowId: inspectDevices.id,
      input: {},
      queuedAt: NOW,
    })
    await pinnedAt(NOW, () =>
      startTestWorkflowRun(storage.workflowRuns, {
        id: "parent-workflow-run",
        projectId: PROJECT_ID,
      })
    )
    await storage.workflowRuns.nodes.start({
      id: runId,
      projectId: PROJECT_ID,
      workflowRunId: "parent-workflow-run",
      workflowId: inspectDevices.id,
      nodeIndex: 0,
      nodeType: "agent",
      nodeId: "nested-agent",
      nodeKey: "nestedAgent",
      input: {},
      startedAt: NOW,
    })
    agentExecutionId = await createTestAgentExecution(storage, {
      projectId: PROJECT_ID,
      actorId: "assistant",
      runId,
      sourceExecutionId: parentWorkflowExecutionId,
    })
    await storage.workflowRuns.agentNodes.create({
      projectId: PROJECT_ID,
      nodeRunId: runId,
      executionId: agentExecutionId,
      actorId: "assistant",
      prompt: "Inspect devices.",
      createdAt: NOW,
    })
    // A worker claims the node; each attempt past the first follows a failed one handed back.
    const agentNodes = storage.workflowRuns.agentNodes
    let claimed = (await agentNodes.claimNext({ projectId: PROJECT_ID }))?.run.execution
    for (let attempt = 1; attempt < (options.attempt ?? 1) && claimed; attempt += 1) {
      await agentNodes.handBack({
        projectId: PROJECT_ID,
        nodeRunId: runId,
        executionToken: claimed.token,
        spentAttempt: true,
      })
      claimed = (await agentNodes.claimNext({ projectId: PROJECT_ID }))?.run.execution
    }
    if (!claimed) throw new Error("Expected the workflow agent node to be claimed.")
    execution = claimed
  } else if (options.executionKind === "subagent") {
    const parentRunId = "parent-run-1"
    const parentExecutionId = await createMainAgentExecution(storage, parentRunId, options)
    const parentExecution = {
      token: createAgentRunExecutionToken(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    }
    await storage.agents.threads.create({
      id: threadId,
      projectId: PROJECT_ID,
      ownerPrincipal: { type: "user", id: options.conversationOwner ?? "usr_requester" },
      createdAt: NOW,
      updatedAt: NOW,
    })
    await storage.agents.runs.create({
      id: parentRunId,
      projectId: PROJECT_ID,
      executionId: parentExecutionId,
      threadId,
      triggerMessageId: "msg-1",
      spec: { model: { provider: "test", modelId: "test-model" }, ...approvalModeOf(options) },
      createdAt: NOW,
    })
    await storage.agents.runs.start({
      id: parentRunId,
      projectId: PROJECT_ID,
      execution: parentExecution,
      startedAt: NOW,
    })
    const parent = await storage.executions.getById({
      projectId: PROJECT_ID,
      id: parentExecutionId,
    })
    if (!parent) throw new Error("Expected the parent Agent execution.")
    agentExecutionId = "execution-child-agent"
    await storage.executions.create(
      createInheritedAgentExecutionRecord({ id: agentExecutionId, parent, runId })
    )
    await storage.agents.runs.createSubagent({
      id: runId,
      projectId: PROJECT_ID,
      executionId: agentExecutionId,
      parentRunId,
      parentExecutionToken: parentExecution.token,
      spawnKey: "inspect",
      spec: {
        model: { provider: "test", modelId: "child" },
        task: "Inspect devices.",
        toolNames: [],
        ...approvalModeOf(options),
      },
      thread: { id: `thread_${runId}`, create: true },
      trigger: { id: `task_${runId}`, parts: [{ type: "text", text: "Inspect devices." }] },
      maxActiveChildren: 4,
      createdAt: NOW,
    })
    await storage.agents.runs.start({
      id: runId,
      projectId: PROJECT_ID,
      execution,
      startedAt: NOW,
    })
  } else {
    await storage.agents.threads.create({
      id: threadId,
      projectId: PROJECT_ID,
      ownerPrincipal: { type: "user", id: options.conversationOwner ?? "usr_requester" },
      createdAt: NOW,
      updatedAt: NOW,
    })
    agentExecutionId = await createMainAgentExecution(storage, runId, options)
    await storage.agents.runs.create({
      id: runId,
      projectId: PROJECT_ID,
      executionId: agentExecutionId,
      threadId,
      triggerMessageId: "msg-1",
      spec: { model: { provider: "test", modelId: "test-model" }, ...approvalModeOf(options) },
      createdAt: NOW,
    })
    await storage.agents.runs.start({
      id: runId,
      projectId: PROJECT_ID,
      execution,
      startedAt: NOW,
    })
  }

  if (options.agentUser) {
    await storage.auth.groupMemberships.upsert({
      projectId: PROJECT_ID,
      userId: "usr_requester",
      groupId: agentUsers.id,
      source: "manual",
      createdAt: NOW,
    })
  }

  const runToken = createAgentRunToken({
    projectId: PROJECT_ID,
    runId,
    executionToken: execution.token,
  })
  const api = createSixbApi(
    new SixbServer({ host: sixb, quiet: true, browser: createTestBrowserPolicy() })
  )

  return {
    app: {
      fetch: async (request) => {
        if (request.headers.has("authorization")) return api.fetch(request)
        const headers = new Headers(request.headers)
        headers.set("authorization", `Bearer ${runToken}`)
        return api.fetch(new Request(request, { headers }))
      },
    },
    api,
    apiBaseUrl: "http://localhost",
    runToken,
    executionToken: execution.token,
    runId,
    agentExecutionId,
    storage,
    sixb,
  }
}

function approvalModeOf(options: { readonly approvalMode?: AgentApprovalMode }) {
  return options.approvalMode === undefined ? {} : { approvalMode: options.approvalMode }
}

async function createMainAgentExecution(
  storage: InMemoryStorage,
  runId: string,
  options: { readonly auth?: boolean }
): Promise<string> {
  const executionId = "execution-agent"
  if (options.auth === false) {
    const parent = await storage.executions.create({
      id: "execution-main-request",
      projectId: PROJECT_ID,
      requesterGroupIds: [],
      executor: { type: "request", requestId: "request-main" },
      source: { type: "http", requestId: "request-main" },
      correlationId: "request-main",
      authorizationRef: { type: "disabled" },
    })
    await storage.executions.create(
      createInheritedAgentExecutionRecord({ id: executionId, parent, runId })
    )
    return executionId
  }

  const userId = "usr_requester"
  const sessionId = "session-agent"
  await storage.auth.users.create({
    id: userId,
    projectId: PROJECT_ID,
    email: "requester@example.com",
    createdAt: NOW,
    updatedAt: NOW,
  })
  await storage.auth.groupMemberships.upsert({
    projectId: PROJECT_ID,
    userId,
    groupId: agentRuntime.id,
    source: "manual",
    createdAt: NOW,
  })
  await storage.auth.sessions.create({
    id: sessionId,
    projectId: PROJECT_ID,
    userId,
    strategyId: "test",
    tokenHash: "not-used-after-admission",
    createdAt: NOW,
    expiresAt: new Date("2027-06-28T12:00:00.000Z"),
  })
  const parent = await storage.executions.create({
    id: "execution-main-request",
    projectId: PROJECT_ID,
    requestedBy: { type: "user", id: userId },
    requesterGroupIds: [agentRuntime.id],
    executor: { type: "request", requestId: "request-main" },
    source: { type: "http", requestId: "request-main" },
    correlationId: "request-main",
    authorizationRef: {
      type: "principal",
      principal: { type: "user", id: userId },
      credential: { type: "session", id: sessionId },
    },
  })
  await storage.executions.create(
    createInheritedAgentExecutionRecord({ id: executionId, parent, runId })
  )
  return executionId
}
