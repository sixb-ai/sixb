import { describe, expect, test } from "bun:test"
import { SixbHost } from "../src"
import { createAgentRunExecutionToken } from "../src/agents"
import type { InMemoryStorage } from "../src/storage"
import { createTestAgentExecution } from "../src/testing"
import { testLanguageModel } from "./helpers/language-model"
import { createTestRuntimeDeps, waitFor } from "./test-runtime-deps"

const projectId = "agent-repairs"
const owner = { type: "user", id: "usr_ava" } as const

function setup() {
  const deps = createTestRuntimeDeps()
  const sixb = new SixbHost({
    id: projectId,
    ontology: [],
    models: { language: [testLanguageModel()] },
    ...deps,
  })
  return { sixb, storage: deps.storage }
}

/** A turn some runner started, holding it until `leaseExpiresAt`. */
async function startedTurn(storage: InMemoryStorage, id: string, leaseExpiresAt: Date) {
  await storage.agents.threads.create({ id: `${id}_thread`, projectId, ownerPrincipal: owner })
  const executionId = await createTestAgentExecution(storage, { projectId, runId: id })
  await storage.agents.runs.create({
    id,
    projectId,
    executionId,
    threadId: `${id}_thread`,
    triggerMessageId: `${id}_message`,
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
  return storage.agents.runs.start({
    projectId,
    id,
    execution: { token: createAgentRunExecutionToken(), leaseExpiresAt },
  })
}

/** A child the turn spawned, still queued. */
async function queuedChild(
  storage: InMemoryStorage,
  turn: { readonly id: string; readonly executionId: string; readonly token: string }
) {
  const id = `${turn.id}_west`
  const executionId = await createTestAgentExecution(storage, {
    projectId,
    runId: id,
    sourceExecutionId: turn.executionId,
  })
  return storage.agents.runs.createSubagent({
    id,
    projectId,
    executionId,
    parentRunId: turn.id,
    parentExecutionToken: turn.token,
    spawnKey: "west",
    spec: {
      model: { provider: "test", modelId: "test-model" },
      task: "Look west.",
      toolNames: [],
    },
    thread: { id: `${id}_thread`, create: true },
    trigger: { id: `${id}_task`, parts: [{ type: "text", text: "Look west." }] },
    maxActiveChildren: 4,
  })
}

describe("the orchestrator's agent repairs", () => {
  // Reproduce: drop the agents pass from `SixbHost.startMaintenance`; the child stays queued, the
  // turn running, and the session live, since no agent worker runs to repair them.
  test("cancel an orphaned child, end a lapsed turn and a lapsed session, with no agent worker", async () => {
    const { sixb, storage } = setup()
    const runs = storage.agents.runs
    const read = async (id: string) => (await runs.getById({ projectId, id }))?.status

    // A turn whose runner died, holding nothing any more.
    const lapsed = await startedTurn(storage, "run_lapsed", new Date(Date.now() - 1))
    // A turn that spawned a child and then ended: nothing will run the child now.
    const parent = await startedTurn(storage, "run_parent", new Date(Date.now() + 60_000))
    const token = parent.execution?.token ?? ""
    const child = await queuedChild(storage, { ...parent, token })
    await runs.finish({ projectId, id: parent.id, executionToken: token, status: "succeeded" })
    // A computer whose `sixb` stopped renewing its session.
    await storage.agents.computers.hold({
      projectId,
      id: "cms_lapsed",
      ownerPrincipal: owner,
      computer: { id: "cmp_laptop", name: "Laptop", folder: "/work/sixb" },
      expiresAt: new Date(Date.now() - 1),
    })

    const maintenance = sixb.startMaintenance([])
    try {
      expect(
        await waitFor(
          () => read(child.id),
          (status) => status === "cancelled"
        )
      ).toBe("cancelled")
      expect(await runs.getById({ projectId, id: lapsed.id })).toMatchObject({
        status: "cancelled",
        finishReason: "interrupted",
      })
      expect(await storage.agents.computers.removeLapsed({ projectId, now: new Date() })).toEqual(
        []
      )
    } finally {
      await maintenance.stop()
    }
  })
})
