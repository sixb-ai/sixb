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
import { DEPLOY_WORKER_TYPES } from "@sixb/core/internal/deploy"
import { SyncRunDispatcher } from "@sixb/core/internal/syncs"
import type { LakeMaintenance } from "@sixb/core/lake-storage"
import type { WorkerProvider, WorkerRequest, WorkerSize } from "@sixb/core/workers"
import { assertWorkerInputs, omittedWorkerWarnings } from "../src/commands/worker-group"
import { SixbCliError } from "../src/lib/errors"
import type { LoadedSixbHost } from "../src/lib/loadSixb"
import {
  onDemandWorkers,
  requiredWorkerKinds,
  unmetWorkerRequirements,
  WORKER_KINDS,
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

/** Why the named kinds cannot run, as `sixb serve worker-group` would refuse them. */
function assertKinds(
  host: LoadedSixbHost,
  names: readonly string[],
  options: { readonly apiPublicOrigin?: string; readonly autoSelected?: boolean } = {}
): void {
  const kinds = names.map(workerKindNamed)
  const context = workerKindContext(host, { apiPublicOrigin: options.apiPublicOrigin })
  assertWorkerInputs(kinds, unmetWorkerRequirements(host, kinds, context), {
    autoSelected: options.autoSelected ?? false,
  })
}

test("sixb.deploy.ts names the same kinds the workers define", () => {
  const deployed: string[] = [...DEPLOY_WORKER_TYPES]
  expect(deployed.sort()).toEqual(WORKER_KINDS.map((kind) => kind.kind).sort())
})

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
    expect(() => assertKinds(emptyHost(), ["branches"])).toThrow("cannot start: branches needs ")
  })

  test("names what it took down, and how to proceed without it", () => {
    // The whole group refusing is correct: five of six workers running means renders pile up
    // that nobody claims, which looks exactly like an idle system. What was missing is that the
    // operator never asked for a render worker: auto-discovery did.
    const failure = expectFailure(() =>
      assertKinds(rendersHost(true), ["sync", "pipeline", "render"], { autoSelected: true })
    )

    expect(failure.message).toContain("render requires --api-public-origin")
    expect(failure.message).toContain("No worker started, including the 2 that were ready")
    expect(failure.message).toContain("(sync, pipeline)")
    // The way forward is a remediation, so the terminal can give it its own place.
    expect(failure.remediation).toContain("`sixb serve worker-group sync pipeline`")
  })

  test("offers no escape hatch when the operator named the workers", () => {
    const failure = expectFailure(() => assertKinds(rendersHost(true), ["sync", "render"]))

    expect(failure.message).toContain("render requires --api-public-origin")
    // Someone who typed `sixb serve worker-group sync render` asked for the render worker.
    // Suggesting they drop it would be answering a question they did not ask.
    expect(failure.remediation).toBeUndefined()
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
    expect(() => assertKinds(host, ["agent"])).not.toThrow()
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

  // Reproduce: return [] from omittedWorkerWarnings in commands/worker-group.ts.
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

  // Reproduce: drop the ingest warning from omittedWorkerWarnings in commands/worker-group.ts.
  test("warns that ingested changes wait when the list leaves the lake worker out", () => {
    expect(omittedWorkerWarnings(canIngest(), ["pipeline"])).toEqual([
      expect.stringContaining("Ingested changes need a lake worker"),
    ])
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
      const failure = expectFailure(() =>
        assertKinds(host(true), ["sync", "render"], { autoSelected: true })
      )

      expect(failure.message).toContain("render requires --api-public-origin")
      expect(failure.remediation).toContain("`sixb serve worker-group sync`")
      expect(() =>
        assertKinds(host(true), ["render"], { apiPublicOrigin: "http://localhost:3002" })
      ).not.toThrow()
    } finally {
      if (originalOrigin === undefined) delete process.env.SIXB_API_PUBLIC_ORIGIN
      else process.env.SIXB_API_PUBLIC_ORIGIN = originalOrigin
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
      stop: async () => {},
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
