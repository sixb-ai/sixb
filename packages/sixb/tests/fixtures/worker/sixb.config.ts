import { appendFileSync } from "node:fs"
import type { LanguageModel } from "@sixb/core"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineProjection,
  defineSync,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  type SandboxFactory,
  SixbHost,
  type StorageMigrator,
} from "@sixb/core"
import { SharedBroker } from "../shared/sharedBroker"

const sandboxes: SandboxFactory = {
  supportsRequestCredentials: true,
  async create() {
    throw new Error("The worker fixture does not execute agent runs.")
  },
}

const Order = defineObjectType({
  id: "Order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const erpDb = defineConnector("erpDb", {
  type: "sql",
  connect() {
    return {}
  },
})

const rawOrders = defineDataset("raw.erp.orders", {
  schema: [col("orderId", "string", { nullable: true })],
})

const canonicalOrders = defineDataset("canonical.orders", {
  schema: [col("id", "string", { nullable: true })],
})

const ordersSync = defineSync("sync-orders")
  .from(erpDb)
  .read(() => [])
  .intoDataset(rawOrders)

const normalizeStep = definePipelineStep("normalize-orders")
  .inputs({ rawOrders })
  .output(canonicalOrders)
  .run(async () => {})

const normalizePipeline = definePipeline("normalize-orders").then(normalizeStep)

const orderProjection = defineProjection("order-proj", Order)
  .fromDataset(rawOrders)
  .properties({ id: "orderId" })

function logFixtureEvent(entry: Record<string, unknown>): void {
  const logPath = process.env.SIXB_CLI_TEST_LOG
  if (!logPath) return
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf-8")
}

class ClosingLakeStorage extends InMemoryLakeStorage {
  async close(): Promise<void> {
    // A close that takes a while, as a real one does, for a test of what can kill it midway.
    await Bun.sleep(Number(process.env.SIXB_CLI_TEST_CLOSE_DELAY_MS ?? 0))
    logFixtureEvent({ type: "lake-storage:close" })
  }
}

// Logs a worker's first claim from its run table, with the size it claims. Workers claim as soon as
// they start, so a test sees what a worker claims without relying on its output.
function claimLogging<TInput, TResult>(
  claimNext: (input: TInput) => Promise<TResult>,
  runs: object,
  workerType: string
): (input: TInput) => Promise<TResult> {
  let logged = false
  return (input) => {
    if (!logged) {
      logged = true
      // The size a worker started for one size claims; absent for a worker that claims any.
      const { size } = input as { readonly size?: string }
      logFixtureEvent({ type: "claim", workerType, ...(size ? { size } : {}) })
    }
    return claimNext.call(runs, input)
  }
}

function loggingStorage() {
  const migrator: StorageMigrator = {
    adapterId: "FixtureStorage",
    latestVersion: 1,
    async status() {
      return {
        adapterId: "FixtureStorage",
        latestVersion: 1,
        appliedVersion: 1,
        state: "current" as const,
      }
    },
    async migrate() {
      logFixtureEvent({ type: "storage:migrate" })
      return {
        adapterId: "FixtureStorage",
        latestVersion: 1,
        status: "migrated",
        applied: ["001-fixture"],
        skipped: [],
      }
    },
  }

  // Every worker claims its runs from storage. The agent worker looks for a workflow's agent node
  // whenever no turn is queued, which is always here.
  const storage = new InMemoryStorage()
  storage.syncRuns.claimNext = claimLogging(storage.syncRuns.claimNext, storage.syncRuns, "sync")
  storage.pipelineRuns.claimNext = claimLogging(
    storage.pipelineRuns.claimNext,
    storage.pipelineRuns,
    "pipeline"
  )
  storage.projectionRuns.claimNext = claimLogging(
    storage.projectionRuns.claimNext,
    storage.projectionRuns,
    "projection"
  )

  storage.workflowRuns.agentNodes.claimNext = claimLogging(
    storage.workflowRuns.agentNodes.claimNext,
    storage.workflowRuns.agentNodes,
    "agent"
  )

  // Declared shared, as the broker is: each test runs one process, and reads only what it starts.
  return Object.assign(storage, {
    scope: "shared" as const,
    migrators: [migrator],
    close() {
      logFixtureEvent({ type: "storage:close" })
    },
  })
}

export const sixb = new SixbHost({
  id: "cli-worker",
  ontology: [Order],
  connectors: [erpDb],
  broker: new SharedBroker(),
  storage: loggingStorage(),
  lakeStorage: new ClosingLakeStorage(),
  blobStorage: new InMemoryBlobStorage(),
  datasets: [rawOrders, canonicalOrders],
  syncs: [ordersSync],
  pipelines: [normalizePipeline],
  projections: [orderProjection],
  models: {
    language: [
      {
        providerId: "test",
        modelId: "test",
        definition: {
          kind: "language",
          providerId: "test",
          modelId: "test",
          capabilities: {},
          contextWindow: 32_000,
        },
        stream: async () => {
          throw new Error("Unused fixture model")
        },
      } satisfies LanguageModel,
    ],
  },
  sandboxes,
})
