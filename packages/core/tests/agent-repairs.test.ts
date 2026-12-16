import { describe, expect, test } from "bun:test"
import { SixbHost } from "../src"
import { createAgentRunExecutionToken } from "../src/agents"
import { agentRunSessionHost, repairAgentWork } from "../src/agents/repairs"
import { AGENT_ACTIVITY_STREAM_ID } from "../src/agents/streams/protocol"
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
  return { sixb, storage: deps.storage, broker: deps.broker }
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
  // Reproduce: drop `agentPasses` from `SixbHost.startMaintenance`, or a step from
  // `repairAgentLiveness`; the child stays queued, the turn running, or the computer online.
  test("cancel an orphaned child, end a lapsed turn and take a lapsed computer offline, with no agent worker", async () => {
    const { sixb, storage, broker } = setup()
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
    const offline = async () => {
      const { records } = await broker.read({ projectId, streamId: AGENT_ACTIVITY_STREAM_ID })
      return records.some(({ payload }) => {
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false
        return payload.computerId === "cmp_laptop" && payload.online === false
      })
    }

    const maintenance = sixb.startMaintenance([])
    try {
      // The computer goes offline last, after both runs ended.
      expect(await waitFor(offline, (announced) => announced)).toBe(true)
      expect(await read(child.id)).toBe("cancelled")
      expect(await runs.getById({ projectId, id: lapsed.id })).toMatchObject({
        status: "cancelled",
        finishReason: "interrupted",
      })
    } finally {
      await maintenance.stop()
    }
  })

  // Reproduce: drop `repairAgentApprovals` from `repairAgentWork`; the call stays pending.
  test("expire a held call nobody decided in time, with no agent worker", async () => {
    const { sixb, storage } = setup()
    const turn = await startedTurn(storage, "run_waiting", new Date(Date.now() + 60_000))
    await storage.agents.approvals.request({
      id: "apr_late",
      projectId,
      runId: turn.id,
      callerRunId: turn.id,
      executionToken: turn.execution?.token ?? "",
      requestedBy: owner,
      mode: "manual",
      call: {
        kind: "workflow",
        workflowId: "send-reminders",
        input: {},
        workflowRunId: "run_reminders",
      },
      createdAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() - 1),
    })
    const status = async () =>
      (await storage.agents.approvals.getById({ projectId, id: "apr_late" }))?.status

    const maintenance = sixb.startMaintenance([])
    try {
      expect(await waitFor(status, (value) => value === "expired")).toBe("expired")
    } finally {
      await maintenance.stop()
    }
  })

  // Reproduce: catch each step's error in `runRepairs` without throwing after; the pass reports
  // itself healthy while its repairs fail.
  test("report the repairs that failed, after running the others", async () => {
    const { sixb, storage } = setup()
    storage.agents.approvals.expireDue = () => Promise.reject(new Error("storage is down"))
    let inboxesRepaired = false
    const listWaiting = storage.agents.inbox.listWaitingThreads.bind(storage.agents.inbox)
    storage.agents.inbox.listWaitingThreads = (input) => {
      inboxesRepaired = true
      return listWaiting(input)
    }

    const sessions = agentRunSessionHost(sixb)
    if (!sessions) throw new Error("The test host has agent storage.")
    const error = await repairAgentWork(sixb, sessions).catch((caught: unknown) => caught)

    expect(String(error)).toContain("Could not repair Agent approvals (storage is down)")
    expect(inboxesRepaired).toBe(true)
  })
})
