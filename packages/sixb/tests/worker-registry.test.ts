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
import { SixbCliError } from "../src/lib/errors"
import {
  agentRuntimeRequired,
  assertWorkerInputs,
  createWorkerForType,
  omittedWorkerWarnings,
  resolveRegisteredWorkerTypes,
} from "../src/lib/worker-registry"

describe("assertWorkerInputs", () => {
  const originalOrigin = process.env.SIXB_PUBLIC_ORIGIN

  beforeEach(() => {
    delete process.env.SIXB_PUBLIC_ORIGIN
  })

  afterEach(() => {
    if (originalOrigin === undefined) {
      delete process.env.SIXB_PUBLIC_ORIGIN
    } else {
      process.env.SIXB_PUBLIC_ORIGIN = originalOrigin
    }
  })

  test("passes when every worker can be constructed", () => {
    expect(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["sync", "pipeline", "agent"],
        options: { agentApiBaseUrl: "http://localhost:3002" },
        autoSelected: true,
      })
    ).not.toThrow()
  })

  // A branch worker on storage that cannot host branches once migrated, then failed to construct.
  // Guard check: drop the host check from the `branches` requirement (`worker-registry.ts`).
  test("refuses a branch worker before anything runs when the project cannot host branches", () => {
    const sixb = new SixbHost({
      id: "registry",
      ontology: [],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
    })

    expect(() =>
      assertWorkerInputs({
        agentApiRequired: false,
        workerTypes: ["branches"],
        options: { agentApiBaseUrl: "http://localhost:3002" },
        autoSelected: false,
        sixb,
      })
    ).toThrow("cannot start: branches needs ")
  })

  test("passes when the requirement is met by the environment instead of the flag", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "http://localhost:3002"

    expect(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["agent"],
        options: {},
        autoSelected: false,
      })
    ).not.toThrow()
  })

  test("refuses an origin the browser roles would refuse, at the same moment they would", () => {
    // `sixb serve web` has always rejected a bare host. The agent worker used to accept it and
    // fail at its first request instead, so one `SIXB_PUBLIC_ORIGIN` could stop one
    // role at startup and start another. Both now read the same definition.
    process.env.SIXB_PUBLIC_ORIGIN = "api.example.com"

    expect(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["agent"],
        options: {},
        autoSelected: false,
      })
    ).toThrow("Invalid public origin")
  })

  test("refuses a full URL where an origin is expected", () => {
    expect(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["agent"],
        options: { agentApiBaseUrl: "https://api.example.com/api" },
        autoSelected: false,
      })
    ).toThrow("must be an origin")
  })

  test("names what it took down, and how to proceed without it", () => {
    // The whole group refusing is correct: five of six workers running means agent jobs
    // pile up in a queue nobody claims, which looks exactly like an idle system. What was
    // missing is that the operator never asked for an agent worker — auto-discovery did.
    const failure = expectFailure(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["sync", "pipeline", "agent"],
        options: {},
        autoSelected: true,
      })
    )

    expect(failure.message).toContain("agent requires --public-origin")
    expect(failure.message).toContain("No worker started, including the 2 that were ready")
    expect(failure.message).toContain("(sync, pipeline)")
    // The way forward is a remediation, so the terminal can give it its own place.
    expect(failure.remediation).toContain("`sixb serve worker-group sync pipeline`")
  })

  test("offers no escape hatch when the operator named the workers", () => {
    const failure = expectFailure(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["sync", "agent"],
        options: {},
        autoSelected: false,
      })
    )

    expect(failure.message).toContain("agent requires --public-origin")
    // Someone who typed `sixb serve worker-group sync agent` asked for the agent worker.
    // Suggesting they drop it would be answering a question they did not ask.
    expect(failure.remediation).toBeUndefined()
  })

  test("ignores an unknown worker type, which the type resolver already rejects", () => {
    // `resolveWorkerTypeToStart` runs first and refuses unknown names with the list of
    // valid ones. Repeating that check here would give the same mistake two messages.
    expect(() =>
      assertWorkerInputs({
        agentApiRequired: true,
        workerTypes: ["not-a-worker"],
        options: {},
        autoSelected: false,
      })
    ).not.toThrow()
  })
})

function expectFailure(run: () => void): SixbCliError {
  try {
    run()
  } catch (error) {
    if (error instanceof SixbCliError) return error
    throw error
  }
  throw new Error("Expected the call to throw a SixbCliError.")
}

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
  // Removal proof: select the agent worker for accounting storage alone in agentWorkerRequired, or
  // require an origin unconditionally in workerFactories.agent.
  test(`${kind}-only projects select no agent worker, and need no API origin for one`, async () => {
    const host = new SixbHost({
      id: `${kind}s`,
      ontology: [],
      models,
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new InMemoryLakeStorage(),
    })
    expect(resolveRegisteredWorkerTypes(host)).not.toContain("agent")
    expect(() =>
      assertWorkerInputs({
        agentApiRequired: agentRuntimeRequired(host.definitions),
        workerTypes: ["agent"],
        options: {},
        autoSelected: true,
      })
    ).not.toThrow()
    const worker = createWorkerForType(host, "agent")
    await worker.start()
    await worker.stop()
  })
}

// Reproduce: drop the `streamSink` from workerFactories.agent; each run's live text stays in the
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
    const worker = createWorkerForType(host, "agent", { agentApiBaseUrl: "http://localhost:3002" })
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

  // Reproduce: drop `lake` from resolveRegisteredWorkerTypes.
  test("selects the lake worker for a project with datasets, and no sync worker", async () => {
    const sixb = host()
    const types = resolveRegisteredWorkerTypes(sixb)

    expect(types).toContain("lake")
    expect(types).not.toContain("sync")

    const worker = createWorkerForType(sixb, "lake")
    await worker.start()
    await worker.stop()
  })

  test("selects no lake worker when lake retention is off", () => {
    expect(resolveRegisteredWorkerTypes(host({ enabled: false }))).not.toContain("lake")
  })

  test("runs the lake worker at the concurrency it was given", () => {
    const worker = createWorkerForType(host(), "lake", { workerConcurrency: { lake: 3 } })

    expect(worker.concurrency).toBe(3)
  })

  // Reproduce: return [] from omittedWorkerWarnings in lib/worker-registry.ts.
  test("warns about a worker list that leaves the lake worker out", () => {
    expect(omittedWorkerWarnings(host(), ["pipeline"])).toEqual([
      expect.stringContaining("Lake cleanup needs a lake worker"),
    ])
  })

  test("warns about nothing when the list has it, or nothing needs it", () => {
    expect(omittedWorkerWarnings(host(), ["pipeline", "lake"])).toEqual([])
    expect(omittedWorkerWarnings(host({ enabled: false }), ["pipeline"])).toEqual([])
  })
})

describe("the branches worker", () => {
  /** A provider that branches what it holds, as PostgreSQL, DuckLake and the file stores do. */
  const branching = <T extends object>(provider: T): T =>
    Object.defineProperty(provider, "branches", {
      value: { create() {}, open() {}, list: async () => [], drop() {} },
    })

  const host = (options: { previewDomain?: string; branches?: boolean } = {}) => {
    const { previewDomain, branches = true } = options
    const own = branches ? branching : <T>(provider: T) => provider
    return new SixbHost({
      id: "previews",
      ontology: [],
      storage: own(new InMemoryStorage()),
      broker: new InMemoryBroker(),
      blobStorage: own(new InMemoryBlobStorage()),
      lakeStorage: own(new InMemoryLakeStorage()),
      ...(previewDomain ? { previewDomain } : {}),
    })
  }

  // `sixb dev --branch` needs it too, where no preview is deployed. Reproduce: drop `branches` from
  // `resolveRegisteredWorkerTypes`: whoever runs a branch waits for its copy without end.
  test("runs with the others where production can be copied, and nowhere else", () => {
    expect(resolveRegisteredWorkerTypes(host())).toContain("branches")
    expect(resolveRegisteredWorkerTypes(host({ branches: false }))).not.toContain("branches")
  })

  test("is missed by a worker list that leaves it out", () => {
    expect(
      omittedWorkerWarnings(host({ previewDomain: "shop-previews.dev" }), ["pipeline"])
    ).toEqual([expect.stringContaining("Previews need a branches worker")])
    expect(
      omittedWorkerWarnings(host({ previewDomain: "shop-previews.dev" }), ["branches"])
    ).toEqual([])
    expect(omittedWorkerWarnings(host(), ["pipeline"])).toEqual([])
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

  // Reproduce: leave the ingest runtime out of lakeWorkerRequired in worker-registry.ts.
  test("selects the lake worker for a project that can ingest, without syncs or retention", () => {
    expect(resolveRegisteredWorkerTypes(canIngest())).toContain("lake")
  })

  // Reproduce: drop the ingest warning from omittedWorkerWarnings in worker-registry.ts.
  test("warns that ingested changes wait when the list leaves the lake worker out", () => {
    expect(omittedWorkerWarnings(canIngest(), ["pipeline"])).toEqual([
      expect.stringContaining("Ingested changes need a lake worker"),
    ])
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

  // Reproduce: drop `render` from resolveRegisteredWorkerTypes.
  test("selects the render worker for a project with sandboxes, where documents print", () => {
    expect(resolveRegisteredWorkerTypes(host(true))).toContain("render")
    expect(resolveRegisteredWorkerTypes(host(false))).not.toContain("render")
    expect(
      createWorkerForType(host(true), "render", { workerConcurrency: { render: 3 } }).concurrency
    ).toBe(3)
  })

  // Reproduce: drop the render worker's `unmetRequirement`. It starts, prints PDFs, and fails
  // every job whose sandbox fetches a file, each only after its retries.
  test("refuses to start without the API's origin, which its sandboxes fetch files from", () => {
    const originalOrigin = process.env.SIXB_PUBLIC_ORIGIN
    delete process.env.SIXB_PUBLIC_ORIGIN
    try {
      const failure = expectFailure(() =>
        assertWorkerInputs({
          agentApiRequired: false,
          workerTypes: ["sync", "render"],
          options: {},
          autoSelected: true,
        })
      )

      expect(failure.message).toContain("render requires --public-origin")
      expect(failure.remediation).toContain("`sixb serve worker-group sync`")
      expect(() =>
        assertWorkerInputs({
          agentApiRequired: false,
          workerTypes: ["render"],
          options: { agentApiBaseUrl: "http://localhost:3002" },
          autoSelected: false,
        })
      ).not.toThrow()
    } finally {
      if (originalOrigin === undefined) delete process.env.SIXB_PUBLIC_ORIGIN
      else process.env.SIXB_PUBLIC_ORIGIN = originalOrigin
    }
  })

  test("warns about a worker list that leaves the render worker out", () => {
    expect(omittedWorkerWarnings(host(true), ["agent"])).toEqual([
      expect.stringContaining("Documents print to PDF and videos render to MP4 in a render worker"),
    ])
    expect(omittedWorkerWarnings(host(true), ["agent", "render"])).toEqual([])
    expect(omittedWorkerWarnings(host(false), ["agent"])).toEqual([])
  })
})
