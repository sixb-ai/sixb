import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  type Broker,
  col,
  defineDataset,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type LakeMaintenanceOptions,
  type LanguageModel,
  type ModelCatalogInput,
  SixbHost,
} from "@sixb/core"
import type { StreamSink } from "@sixb/core/internal/agents"
import { agentRunStreamId } from "@sixb/core/internal/agents/streams"
import type { LakeMaintenance } from "@sixb/core/lake-storage"
import type { AgentRunRecord } from "@sixb/core/storage"
import {
  agentsNeeded,
  assertWorkersCanStart,
  createAgentWorker,
  createWorker,
  resolveWorkerTypes,
} from "../src/lib/worker-registry"

const providers = () => ({
  storage: new InMemoryStorage(),
  broker: new InMemoryBroker(),
  lakeStorage: new InMemoryLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
})

const originalOrigin = process.env.SIXB_PUBLIC_ORIGIN

beforeEach(() => {
  delete process.env.SIXB_PUBLIC_ORIGIN
})

afterEach(() => {
  if (originalOrigin === undefined) delete process.env.SIXB_PUBLIC_ORIGIN
  else process.env.SIXB_PUBLIC_ORIGIN = originalOrigin
})

describe("assertWorkersCanStart", () => {
  const sixb = new SixbHost({ id: "registry", ontology: [], ...providers() })

  // Without the origin a render worker starts, prints PDFs, and fails every job whose sandbox
  // fetches a file, each only after its retries. Reproduce: drop its `unmetRequirement`.
  test("asks for the API's origin, from the flag or the environment", () => {
    expect(() => assertWorkersCanStart(sixb, ["sync", "render"], {})).toThrow(
      "`sixb serve worker` cannot start: render requires --public-origin or SIXB_PUBLIC_ORIGIN"
    )
    expect(() =>
      assertWorkersCanStart(sixb, ["render"], { publicOrigin: "http://localhost:3002" })
    ).not.toThrow()

    process.env.SIXB_PUBLIC_ORIGIN = "http://localhost:3002"
    expect(() => assertWorkersCanStart(sixb, ["render"], {})).not.toThrow()
  })
})

describe("agents", () => {
  const sixb = new SixbHost({ id: "agents", ontology: [], ...providers() })

  test("need the API's origin, as `sixb serve web` reads it", () => {
    expect(() => createAgentWorker(sixb, {})).toThrow("requires --public-origin")
    expect(() => createAgentWorker(sixb, { publicOrigin: "https://api.example.com/api" })).toThrow(
      "must be an origin"
    )

    // A bare host used to start the agents and fail at their first request.
    process.env.SIXB_PUBLIC_ORIGIN = "api.example.com"
    expect(() => createAgentWorker(sixb, {})).toThrow("Invalid public origin")
  })
})

const accountingOnlyModels: Record<string, ModelCatalogInput> = {
  embedding: {
    embedding: [
      {
        providerId: "test",
        modelId: "embedding",
        definition: {
          kind: "embedding",
          providerId: "test",
          modelId: "embedding",
          dimensions: 2,
        },
        embed: async () => ({ vectors: [[1, 0]] }),
      },
    ],
  },
  decision: {
    decision: [
      {
        providerId: "test",
        modelId: "decision",
        definition: {
          kind: "decision",
          providerId: "test",
          modelId: "decision",
          capabilities: { questions: ["probability"] },
        },
        evaluate: async () => ({ output: { ok: { probability: 1 } } }),
      },
    ],
  },
}

for (const [kind, models] of Object.entries(accountingOnlyModels)) {
  // Removal proof: answer for any model in `agentsNeeded`.
  test(`${kind}-only projects have no agent to run`, () => {
    const host = new SixbHost({ id: `${kind}s`, ontology: [], models, ...providers() })

    expect(agentsNeeded(host)).toBe(false)
  })
}

// Reproduce: drop the `streamSink` from `createAgentWorker`; each run's live text stays in the
// worker's memory, where no reader ever asks for it.
test("an agent worker keeps no live text that no other process can read", async () => {
  const model: LanguageModel = {
    providerId: "test",
    modelId: "model",
    definition: {
      kind: "language",
      providerId: "test",
      modelId: "model",
      capabilities: {},
    },
    stream: async () => {
      throw new Error("Not called here.")
    },
  }
  const published = async (broker: Broker) => {
    const host = new SixbHost({
      id: "agents",
      ontology: [],
      models: { language: [model] },
      broker,
      storage: new InMemoryStorage(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      sandboxes: {
        supportsRequestCredentials: true,
        create: async () => {
          throw new Error("Not opened here.")
        },
      },
    })
    const worker = createAgentWorker(host, { publicOrigin: "http://localhost:3002" })
    await sinkOf(worker).publishStarted({
      kind: "subagent",
      id: "run_1",
      projectId: host.id,
      status: "running",
    } as AgentRunRecord)

    return broker.latestCursor({ projectId: host.id, streamId: agentRunStreamId("run_1") })
  }
  const shared = Object.assign(new InMemoryBroker(), { scope: "shared" as const })

  expect(await published(new InMemoryBroker())).toBeUndefined()
  expect(await published(shared)).toBeString()
})

/** What the worker's runs publish their live text with. */
function sinkOf(worker: unknown): StreamSink {
  return (worker as { readonly context: { readonly streamSink: StreamSink } }).context.streamSink
}

describe("lake retention", () => {
  class MaintainedLakeStorage extends InMemoryLakeStorage {
    readonly maintenance: LakeMaintenance = {
      applyRetention: async () => {
        throw new Error("not run here")
      },
      describeStorage: async () => [],
    }
  }

  const rooms = defineDataset("raw.rooms", { schema: [col("id", "string")] })

  function host(lakeMaintenance?: LakeMaintenanceOptions) {
    return new SixbHost({
      id: "lake",
      ontology: [],
      datasets: [rooms],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new MaintainedLakeStorage(),
      lakeMaintenance,
    })
  }

  // Reproduce: answer false from the lake worker's `needed`.
  test("selects the lake worker for a project with datasets, and no sync worker", async () => {
    const sixb = host()
    expect(resolveWorkerTypes(sixb)).toEqual(["lake"])

    const worker = createWorker(sixb, "lake")
    await worker.start()
    await worker.stop()
  })

  test("selects no lake worker when lake retention is off", () => {
    expect(resolveWorkerTypes(host({ enabled: false }))).not.toContain("lake")
  })

  test("runs the lake worker at the concurrency it was given", () => {
    const worker = createWorker(host(), "lake", { concurrency: { lake: 3 } })

    expect(worker.concurrency).toBe(3)
  })
})

describe("the branches worker", () => {
  /** A provider that branches what it holds, as PostgreSQL, DuckLake and the file stores do. */
  const branching = <T extends object>(provider: T): T =>
    Object.defineProperty(provider, "branches", {
      value: { create() {}, open() {}, list: async () => [], drop() {} },
    })

  const host = ({ branches = true }: { branches?: boolean } = {}) => {
    const own = branches ? branching : <T>(provider: T) => provider
    return new SixbHost({
      id: "previews",
      ontology: [],
      storage: own(new InMemoryStorage()),
      broker: new InMemoryBroker(),
      blobStorage: own(new InMemoryBlobStorage()),
      lakeStorage: own(new InMemoryLakeStorage()),
    })
  }

  // `sixb dev --branch` needs it too, where no preview is deployed. Reproduce: answer false from
  // its `needed`: whoever runs a branch waits for its copy without end.
  test("runs with the others where production can be copied, and nowhere else", () => {
    expect(resolveWorkerTypes(host())).toContain("branches")
    expect(resolveWorkerTypes(host({ branches: false }))).not.toContain("branches")
  })
})

describe("dataset ingestion", () => {
  const people = defineDataset("raw.people", { schema: [col("id", "string")], primaryKey: "id" })

  const canIngest = () =>
    new SixbHost({
      id: "ingest",
      ontology: [],
      datasets: [people],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      lakeMaintenance: { enabled: false },
    })

  // Reproduce: leave the ingest runtime out of the lake worker's `needed`.
  test("selects the lake worker for a project that can ingest, without syncs or retention", () => {
    expect(resolveWorkerTypes(canIngest())).toContain("lake")
  })
})

describe("renders", () => {
  /** A project with nothing to run but, with `sandboxes`, documents to print. */
  function host(sandboxes: boolean) {
    return new SixbHost({
      id: "renders",
      ontology: [],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      lakeMaintenance: { enabled: false },
      ...(sandboxes
        ? {
            sandboxes: {
              supportsRequestCredentials: true,
              create: async () => {
                throw new Error("Not opened here.")
              },
            },
          }
        : {}),
    })
  }

  // Reproduce: answer false from the render worker's `needed`.
  test("selects the render worker for a project with sandboxes, where documents print", () => {
    expect(resolveWorkerTypes(host(true))).toContain("render")
    expect(resolveWorkerTypes(host(false))).not.toContain("render")
    expect(createWorker(host(true), "render", { concurrency: { render: 3 } }).concurrency).toBe(3)
  })
})
