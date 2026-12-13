import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  col,
  defineDataset,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type LakeMaintenanceOptions,
  type ModelCatalogInput,
  SixbHost,
} from "@sixb/core"
import type { LakeMaintenance } from "@sixb/core/lake-storage"
import { SixbCliError } from "../src/lib/errors"
import {
  assertWorkerKindsReady,
  createBranchWorker,
  createWorkSources,
  omittedWorkerWarnings,
  resolveApplicableWorkerKinds,
} from "../src/lib/worker-registry"

function hostWithModels(models?: ModelCatalogInput) {
  return new SixbHost({
    id: "registry",
    ontology: [],
    ...(models ? { models } : {}),
    storage: new InMemoryStorage(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    lakeMaintenance: { enabled: false },
  })
}

const languageModels: ModelCatalogInput = {
  language: [
    {
      providerId: "test",
      modelId: "test-llm",
      definition: {
        kind: "language",
        providerId: "test",
        modelId: "test-llm",
        capabilities: {},
      },
      stream: async () => {
        throw new Error("not called")
      },
    },
  ],
}

describe("assertWorkerKindsReady", () => {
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

  test("passes when every worker kind can be constructed", () => {
    expect(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["sync", "pipeline", "agent"],
        options: { agentApiBaseUrl: "http://localhost:3000" },
        autoSelected: true,
      })
    ).not.toThrow()
  })

  test("refuses a branch controller before anything runs when storage cannot host branches", () => {
    expect(() => createBranchWorker(hostWithModels())).toThrow(
      "`sixb serve branches` cannot start: it needs "
    )
  })

  test("passes when the requirement is met by SIXB_PUBLIC_ORIGIN", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "http://localhost:3000"

    expect(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["agent"],
        options: {},
        autoSelected: false,
      })
    ).not.toThrow()
  })

  test("refuses a bare host or full URL where an origin is expected", () => {
    process.env.SIXB_PUBLIC_ORIGIN = "api.example.com"
    expect(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["agent"],
        options: {},
        autoSelected: false,
      })
    ).toThrow("Invalid public origin")

    delete process.env.SIXB_PUBLIC_ORIGIN
    expect(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["agent"],
        options: { agentApiBaseUrl: "https://api.example.com/api" },
        autoSelected: false,
      })
    ).toThrow("must be an origin")
  })

  test("names what it took down, and offers a --kinds remediation when auto-selected", () => {
    const failure = expectFailure(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["sync", "pipeline", "agent"],
        options: {},
        autoSelected: true,
      })
    )

    expect(failure.message).toContain("agent requires --public-origin")
    expect(failure.message).toContain("No worker started, including the 2 that were ready")
    expect(failure.message).toContain("(sync, pipeline)")
    expect(failure.remediation).toContain("`sixb serve worker --kinds sync,pipeline`")
  })

  test("offers no escape hatch when the operator named the kinds", () => {
    const failure = expectFailure(() =>
      assertWorkerKindsReady({
        sixb: hostWithModels(languageModels),
        kinds: ["sync", "agent"],
        options: {},
        autoSelected: false,
      })
    )

    expect(failure.message).toContain("agent requires --public-origin")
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
  test(`${kind}-only projects select no agent worker, and need no API origin for one`, () => {
    const host = hostWithModels(models)
    expect(resolveApplicableWorkerKinds(host)).not.toContain("agent")
    expect(() =>
      assertWorkerKindsReady({
        sixb: host,
        kinds: ["agent"],
        options: {},
        autoSelected: true,
      })
    ).not.toThrow()
    expect(createWorkSources(host, ["agent"])).toEqual([])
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

  test("selects the lake worker for a project with datasets, and no sync worker", () => {
    const sixb = host()
    const kinds = resolveApplicableWorkerKinds(sixb)

    expect(kinds).toContain("lake")
    expect(kinds).not.toContain("sync")
    expect(createWorkSources(sixb, ["lake"]).map((s) => s.kind)).toEqual(["lake"])
  })

  test("selects no lake worker when lake retention is off", () => {
    expect(resolveApplicableWorkerKinds(host({ enabled: false }))).not.toContain("lake")
  })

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

  test("selects the lake worker for a project that can ingest, without syncs or retention", () => {
    expect(resolveApplicableWorkerKinds(canIngest())).toContain("lake")
  })

  test("warns that ingested changes wait when the list leaves the lake worker out", () => {
    expect(omittedWorkerWarnings(canIngest(), ["pipeline"])).toEqual([
      expect.stringContaining("Ingested changes need a lake worker"),
    ])
  })
})

describe("renders", () => {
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

  test("selects the render worker for a project with sandboxes, where documents print", () => {
    expect(resolveApplicableWorkerKinds(host(true))).toContain("render")
    expect(resolveApplicableWorkerKinds(host(false))).not.toContain("render")
  })

  test("refuses to start without the API's origin, which its sandboxes fetch files from", () => {
    const originalOrigin = process.env.SIXB_PUBLIC_ORIGIN
    delete process.env.SIXB_PUBLIC_ORIGIN
    try {
      const failure = expectFailure(() =>
        assertWorkerKindsReady({
          sixb: host(true),
          kinds: ["sync", "render"],
          options: {},
          autoSelected: true,
        })
      )

      expect(failure.message).toContain("render requires --public-origin")
      expect(failure.remediation).toContain("`sixb serve worker --kinds sync`")
      expect(() =>
        assertWorkerKindsReady({
          sixb: host(true),
          kinds: ["render"],
          options: { agentApiBaseUrl: "http://localhost:3000" },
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
