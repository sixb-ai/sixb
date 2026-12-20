import { describe, expect, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  type ScriptContext,
  SixbHost,
} from "../src"
import type { Broker } from "../src/broker"
import { createScriptScope } from "../src/execution/scopes"
import type { VideoModel } from "../src/models"
import { bindScript } from "../src/runtime/script"
import { InMemoryStorage } from "../src/storage"
import { createTestSixb, readLoggedEvents } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const projectId = "script-run"

const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("email", "string", { required: true }),
  ],
})

const noop = defineWorkflowStep("noop")
  .input({})
  .output({})
  .run(async () => ({}))
const reindex = defineWorkflow("reindex").input({}).then(noop)

/** A video model that only counts its starts: each start puts a check job first. */
function createVideoModel() {
  const starts: string[] = []
  const model: VideoModel = {
    providerId: "test",
    modelId: "director",
    definition: {
      kind: "video",
      providerId: "test",
      modelId: "director",
      maxVideosPerCall: 1,
      resolutions: ["1280x720"],
      durations: [4],
      audio: false,
    },
    async start(request) {
      starts.push(request.callId)
      return { operation: { job: request.callId } }
    },
    async status() {
      return { status: "pending" }
    },
  }
  return { model, starts }
}

function createHost(
  input: {
    readonly broker?: (broker: Broker) => Broker
    readonly storage?: InMemoryStorage
    readonly onError?: (error: unknown) => void
    readonly video?: VideoModel
  } = {}
) {
  const deps = createTestRuntimeDeps()
  return new SixbHost({
    id: projectId,
    ontology: [Customer],
    workflows: [reindex],
    ...deps,
    ...(input.video ? { models: { video: [input.video] } } : {}),
    broker: input.broker ? input.broker(deps.broker) : deps.broker,
    storage: input.storage ?? deps.storage,
    ...(input.onError ? { onError: input.onError } : {}),
  })
}

/** The same broker, declared as reaching every process, as Redis or NATS would. */
function shared(provider: Broker): Broker {
  return new Proxy(provider, {
    get(target, property) {
      if (property === "scope") return "shared"
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

function run(host: SixbHost, main: (context: ScriptContext) => unknown, args: string[] = []) {
  return bindScript(host, "scripts/fix-customers.ts").run({
    main,
    args,
    signal: new AbortController().signal,
  })
}

const artifactUpdate = { artifactId: "art_1", version: 2, revision: 1, frozen: false }

const upsertCustomer = async ({ sixb }: ScriptContext) => {
  await sixb.objects(Customer).upsert({ properties: { id: "c1", email: "a@example.com" } })
}

describe("bindScript", () => {
  test("writes with full access and records the script as the commit's execution", async () => {
    const host = createHost()
    let received: readonly string[] = []

    await run(
      host,
      async ({ sixb, args }) => {
        received = args
        await sixb.objects(Customer).upsert({ properties: { id: "c1", email: "a@example.com" } })
      },
      ["--dry-run", "2026-01-01"]
    )

    expect(received).toEqual(["--dry-run", "2026-01-01"])
    const [commit] = (await host.storage.ontology.commits.list({ projectId })).commits
    if (!commit) throw new Error("Expected the script's commit")
    const execution = await host.storage.executions.getById({ projectId, id: commit.executionId })
    expect(execution).toMatchObject({
      executor: { type: "script" },
      source: { type: "script", path: "scripts/fix-customers.ts" },
      authorizationRef: { type: "script" },
    })
    expect(execution?.requestedBy).toBeUndefined()
  })

  test("refuses a module whose default export is not a function", async () => {
    const error = await bindScript(createHost(), "scripts/fix-customers.ts")
      .run({ main: { not: "a function" }, args: [], signal: new AbortController().signal })
      .catch((caught: unknown) => caught)

    expect(String(error)).toContain(
      "scripts/fix-customers.ts must export a function as its default export"
    )
  })

  test("refuses a path outside the project", () => {
    for (const path of ["../fix.ts", "/tmp/fix.ts", "scripts/../fix.ts", "scripts\\fix.ts", ""]) {
      expect(() => createScriptScope({ projectId, path })).toThrow(
        "must be relative to the project"
      )
    }
  })

  // Guard proof: append to the broker from `DomainEventService.append`; the process that reads the
  // project's storage afterwards finds nothing.
  test("logs what its writes caused, and the events it appends, where every process reads them", async () => {
    const storage = new InMemoryStorage()
    const host = createHost({ storage })

    await run(host, upsertCustomer)
    await run(host, ({ sixb }: ScriptContext) =>
      sixb.events.append({ events: [{ type: "artifact.updated", payload: artifactUpdate }] })
    )
    await host.closeBroker()

    const events = await readLoggedEvents(storage, projectId)
    expect(events.map((event) => event.type)).toEqual(["object.created", "artifact.updated"])
  })

  // A script's work waits in the project's storage, which its workers claim from.
  test("starts a video: its check is a row the workers claim", async () => {
    const video = createVideoModel()
    const host = createHost({ video: video.model })
    bindScript(host, "scripts/fix-customers.ts")

    await createTestSixb(host).models.video.start({ prompt: "a fox" })

    expect(video.starts).toHaveLength(1)
  })

  test("requests a workflow: its run is a row the workers claim", async () => {
    const storage = new InMemoryStorage()
    const host = createHost({ broker: shared, storage })

    let runId = ""
    await run(host, async ({ sixb }: ScriptContext) => {
      runId = (await sixb.workflows.request(reindex, { input: {} })).runId
    })

    await expect(storage.workflowRuns.getById({ projectId, id: runId })).resolves.toMatchObject({
      status: "queued",
    })
  })
})
