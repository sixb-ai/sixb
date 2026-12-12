import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type LakeMaintenanceOptions,
  type ModelCatalogInput,
  SixbHost,
} from "@sixb/core"
import { SyncRunDispatcher } from "@sixb/core/internal/syncs"
import type { LakeMaintenance, LakeStorage } from "@sixb/core/lake-storage"
import type { Branches } from "@sixb/core/storage"
import type { WorkerProvider, WorkerRequest, WorkerSize } from "@sixb/core/workers"
import { SixbCliError } from "../src/lib/errors"
import type { LoadedSixbHost } from "../src/lib/loadSixb"
import {
  cohostedWorkerKinds,
  onDemandWorkers,
  requiredWorkerKinds,
  unmetWorkerRequirements,
  workerKindContext,
  workerKindNamed,
} from "../src/lib/worker-kinds"

/** A project with nothing registered, on in-memory providers. */
function emptyHost(id = "kinds"): SixbHost {
  return new SixbHost({
    id,
    ontology: [],
    storage: new InMemoryStorage(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    lakeMaintenance: { enabled: false },
  })
}

/** The names the project's required kinds go by. */
function requiredNames(host: LoadedSixbHost): readonly string[] {
  return requiredWorkerKinds(host).map((kind) => kind.kind)
}

/** Why each named kind cannot run here, as `sixb worker` and the orchestrator refuse it. */
function unmet(
  host: LoadedSixbHost,
  names: readonly string[],
  options: { readonly apiPublicOrigin?: string } = {}
): readonly string[] {
  const kinds = names.map(workerKindNamed)
  const context = workerKindContext(host, { apiPublicOrigin: options.apiPublicOrigin })
  return unmetWorkerRequirements(host, kinds, context).map(
    ({ kind, reason }) => `${kind} ${reason}`
  )
}

test("names every kind when one is unknown, and explains the removed action worker", () => {
  expect(() => workerKindNamed("nope")).toThrow("Available: projection, pipeline")
  expect(() => workerKindNamed("action")).toThrow("no longer a worker kind")
})

describe("the API's origin", () => {
  const originalOrigin = process.env.SIXB_API_PUBLIC_ORIGIN

  beforeEach(() => {
    delete process.env.SIXB_API_PUBLIC_ORIGIN
  })

  afterEach(() => {
    if (originalOrigin === undefined) {
      delete process.env.SIXB_API_PUBLIC_ORIGIN
    } else {
      process.env.SIXB_API_PUBLIC_ORIGIN = originalOrigin
    }
  })

  test("comes from the environment when the flag is absent", () => {
    process.env.SIXB_API_PUBLIC_ORIGIN = "http://localhost:3002"

    expect(workerKindContext(emptyHost()).apiPublicOrigin).toBe("http://localhost:3002")
  })

  test("refuses an origin the browser roles would refuse, at the same moment they would", () => {
    // `sixb serve api` has always rejected a bare host. The agent worker used to accept it and
    // fail at its first request instead, so one `SIXB_API_PUBLIC_ORIGIN` could stop one role at
    // startup and start another. Both now read the same definition.
    process.env.SIXB_API_PUBLIC_ORIGIN = "api.example.com"

    expect(() => workerKindContext(emptyHost())).toThrow("Invalid API public origin")
  })

  test("refuses a full URL where an origin is expected", () => {
    expect(() =>
      workerKindContext(emptyHost(), { apiPublicOrigin: "https://api.example.com/api" })
    ).toThrow("must be an origin")
  })

  // A branch worker on storage that cannot host branches once migrated, then failed to construct.
  // Guard check: drop `unmetRequirement` from `branchWorkerKind`.
  test("refuses a branch worker before anything runs when the project cannot host branches", () => {
    expect(unmet(emptyHost(), ["branches"])).toEqual([expect.stringContaining("branches needs ")])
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
  // Removal proof: select the agent worker for accounting storage alone in agentWorkerKind.required,
  // or require an origin unconditionally in agentWorkerKind.unmetRequirement.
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
    expect(requiredNames(host)).not.toContain("agent")
    expect(unmet(host, ["agent"])).toEqual([])
    const worker = workerKindNamed("agent").create(host, workerKindContext(host))
    await worker.start()
    await worker.stop()
  })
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

  // Reproduce: return false from lakeWorkerKind.required.
  test("selects the lake worker for a project with datasets, and no sync worker", async () => {
    const sixb = host()
    const names = requiredNames(sixb)

    expect(names).toContain("lake")
    expect(names).not.toContain("sync")

    const worker = workerKindNamed("lake").create(sixb, workerKindContext(sixb))
    expect(worker.concurrency).toBe(workerKindNamed("lake").slots)
    await worker.start()
    await worker.stop()
  })

  test("selects no lake worker when lake retention is off", () => {
    expect(requiredNames(host({ enabled: false }))).not.toContain("lake")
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

  // Reproduce: leave the ingest runtime out of lakeWorkerKind.required.
  test("selects the lake worker for a project that can ingest, without syncs or retention", () => {
    expect(requiredNames(canIngest())).toContain("lake")
  })
})

describe("renders", () => {
  const host = rendersHost

  // Reproduce: return false from renderWorkerKind.required.
  test("selects the render worker for a project with sandboxes, where documents print", () => {
    expect(requiredNames(host(true))).toContain("render")
    expect(requiredNames(host(false))).not.toContain("render")
  })

  // Reproduce: drop the render worker's `unmetRequirement`. It starts, prints PDFs, and fails
  // every job whose sandbox fetches a file, each only after its retries.
  test("refuses to start without the API's origin, which its sandboxes fetch files from", () => {
    const originalOrigin = process.env.SIXB_API_PUBLIC_ORIGIN
    delete process.env.SIXB_API_PUBLIC_ORIGIN
    try {
      expect(unmet(host(true), ["sync", "render"])).toEqual([
        expect.stringContaining("render requires --api-public-origin"),
      ])
      expect(unmet(host(true), ["render"], { apiPublicOrigin: "http://localhost:3002" })).toEqual(
        []
      )
    } finally {
      if (originalOrigin === undefined) delete process.env.SIXB_API_PUBLIC_ORIGIN
      else process.env.SIXB_API_PUBLIC_ORIGIN = originalOrigin
    }
  })
})

/** A project with nothing to run but, with `sandboxes`, documents to print. */
function rendersHost(sandboxes: boolean): SixbHost {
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

describe("branches", () => {
  /** A lake that branches, so that every provider here does: production may host branches. */
  class BranchingLakeStorage extends InMemoryLakeStorage {
    readonly branches: Branches<LakeStorage> = {
      create: async () => {},
      open: async () => this,
      list: async () => [],
      drop: async () => {},
    }
  }

  const branching = () =>
    new SixbHost({
      id: "branches",
      ontology: [],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new BranchingLakeStorage(),
      lakeMaintenance: { enabled: false },
    })

  // Reproduce: return false from branchWorkerKind.required, and nothing starts a branch worker; or
  // drop the filter from cohostedWorkerKinds, and `sixb dev` runs one on its own data.
  test("the orchestrator may start a branch worker where branches are enabled, `sixb dev` none", () => {
    const sixb = branching()

    expect(requiredNames(sixb)).toContain("branches")
    expect(cohostedWorkerKinds(sixb).map((kind) => kind.kind)).not.toContain("branches")
    expect(onDemandWorkers(sixb, { entry: "e.ts" })).not.toBeNull()

    expect(requiredNames(emptyHost())).not.toContain("branches")
  })
})

describe("the workers the orchestrator starts", () => {
  const originalOrigin = process.env.SIXB_API_PUBLIC_ORIGIN

  beforeEach(() => {
    delete process.env.SIXB_API_PUBLIC_ORIGIN
  })

  afterEach(() => {
    if (originalOrigin === undefined) delete process.env.SIXB_API_PUBLIC_ORIGIN
    else process.env.SIXB_API_PUBLIC_ORIGIN = originalOrigin
  })

  const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
  const orders = defineDataset("raw.erp.orders", { schema: [col("id", "string")] })
  const importOrders = defineSync("import-orders", { resources: "large" })
    .from(erp)
    .read(() => [])
    .intoDataset(orders)

  /** A provider that runs every size up to `largest`, and records what it is asked to start. */
  function provider(largest: WorkerSize, asked: WorkerRequest[] = []): WorkerProvider {
    const sizes: readonly WorkerSize[] = ["small", "medium", "large", "xlarge"]
    return {
      cannotRun: (size) =>
        sizes.indexOf(size) > sizes.indexOf(largest) ? `no room for ${size} here` : null,
      start: async (request) => {
        asked.push(request)
        return null
      },
      running: async () => [],
      retire: async () => {},
      close: async () => {},
    }
  }

  function project(largest: WorkerSize, sandboxes: boolean, asked?: WorkerRequest[]): SixbHost {
    return new SixbHost({
      id: "on-demand",
      ontology: [],
      connectors: [erp],
      datasets: [orders],
      syncs: [importOrders],
      storage: new InMemoryStorage(),
      broker: new InMemoryBroker(),
      blobStorage: new InMemoryBlobStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      lakeMaintenance: { enabled: false },
      workers: provider(largest, asked),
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

  // Drop either refusal to watch the orchestrator start, and the work wait for a worker that
  // never comes.
  test("refuses, before anything starts, each kind that cannot run and each size it cannot", () => {
    const failure = expectFailure(() => onDemandWorkers(project("medium", true), { entry: "e.ts" }))

    expect(failure.message).toBe(
      "[SixbCLI] The orchestrator cannot start workers:\n" +
        "  - The render worker requires --api-public-origin or SIXB_API_PUBLIC_ORIGIN (render " +
        "sandboxes fetch their files from the API).\n" +
        "  - Sync 'import-orders' needs large: no room for large here"
    )
  })

  // Leave out `--no-migrate` to watch every worker migrate storage as it starts.
  test("asks for a worker of the run's size, on the orchestrator's code and migrated storage", async () => {
    const asked: WorkerRequest[] = []
    const sixb = project("large", false, asked)
    await new SyncRunDispatcher(sixb).dispatch({
      syncId: "import-orders",
      runId: "orders-1",
      source: { type: "schedule", eventId: "event-1" },
      correlationId: "correlation-1",
    })

    const workers = onDemandWorkers(sixb, { entry: "/srv/app/sixb.config.ts" })
    await workers?.pass.start()
    while (asked.length === 0) await Bun.sleep(5)
    await workers?.pass.stop()

    expect(asked[0]).toMatchObject({
      kind: "sync",
      size: "large",
      args: [
        "worker",
        "sync",
        "--size",
        "large",
        "--no-migrate",
        "--entry",
        "/srv/app/sixb.config.ts",
      ],
    })
  })

  test("starts nothing for a project with no work", () => {
    expect(onDemandWorkers(emptyHost(), { entry: "e.ts" })).toBeNull()
  })
})
