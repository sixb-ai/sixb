import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { AgentWorker } from "@sixb/agent-worker"
import {
  agent,
  can,
  defineGroup,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import type { AgentRunStreamEvent } from "@sixb/core/agents/streams"
import { publishAgentRunCancel } from "@sixb/core/internal/agents"
import { agentRunStreamDefinition, agentRunStreamId } from "@sixb/core/internal/agents/streams"
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import type { LanguageModelRequest } from "@sixb/core/models"
import { LocalSandboxFactory } from "@sixb/sandboxes-local"
import { SixbServer } from "@sixb/server"
import { testStream, WorkerTestModel } from "../../agent/tests/worker-model-fixture"

// The Agent publishes with `sixb`, in its sandbox, as anyone does: a real worker runs scripted
// turns in a real sandbox, whose commands reach the real API with the run's token.

const PROJECT_ID = "agent-artifacts"
const ava = { type: "user", id: "usr_ava" } as const
const members = defineGroup("members")

const WRITE_AND_PUBLISH = `mkdir -p work/q3
printf '# Q3 review\\n' > work/q3/document.md
printf 'draft' > work/q3/.notes
sixb artifacts publish work/q3 --kind document --title "Q3 review"`

/** What the model does next: a command to run, a tool to call, or its answer. */
type Step =
  | { readonly bash: string }
  | { readonly tool: string; readonly input: Record<string, unknown> }
  | { readonly answer: string }

type Script = (request: LanguageModelRequest, call: number) => Promise<Step> | Step

let storage: InMemoryStorage
let host: SixbHost
let server: SixbServer
let worker: AgentWorker
let turn: Script
let child: Script

beforeEach(async () => {
  storage = new InMemoryStorage()
  host = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    groups: [members],
    roles: [defineRole("members", { grantedTo: [members], grants: [can.run(agent)] })],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    sandboxes: new LocalSandboxFactory({ isolation: "none", network: { mode: "all" } }),
    models: { language: [scripted("turn", () => turn), scripted("child", () => child)] },
    auth: { id: "test", kind: "dev" as const },
  })
  server = new SixbServer({
    host,
    quiet: true,
    port: 0,
    browser: { publicOrigin: "http://api.localhost", allowedOrigins: ["http://app.localhost"] },
  })
  await server.start()
  worker = new AgentWorker(host, { apiBaseUrl: `http://127.0.0.1:${server.getPort()}` })
  await worker.start()

  await storage.auth.users.create({
    id: ava.id,
    projectId: PROJECT_ID,
    email: "ava@example.com",
  })
  await storage.auth.groupMemberships.upsert({
    projectId: PROJECT_ID,
    userId: ava.id,
    groupId: members.id,
    source: "manual",
  })
  await storage.auth.sessions.create({
    id: "session",
    projectId: PROJECT_ID,
    userId: ava.id,
    tokenHash: "hash",
    strategyId: "test",
    createdAt: new Date(),
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
  })
})

afterEach(async () => {
  await worker.stop()
  await server.stop()
})

describe("an artifact the Agent publishes from its sandbox", () => {
  test("is its conversation's as soon as it is published, and the next turn changes it", async () => {
    let whilePublished: string | undefined
    turn = async (_request, call) => {
      if (call === 1) return { bash: WRITE_AND_PUBLISH }
      whilePublished = (await storage.agents.runs.list({ projectId: PROJECT_ID })).runs[0]?.status
      return { answer: "The Q3 review is ready." }
    }
    const first = await ask({ text: "Write the Q3 review" })
    expect(await ended(first.id)).toBe("succeeded")
    expect(whilePublished).toBe("running")

    const artifact = await onlyArtifact()
    expect(artifact).toMatchObject({ owner: ava, title: "Q3 review", latestVersion: 1 })
    const published = await versionOf(artifact.id)
    // Its notes, whose name starts with a dot, stay in the sandbox.
    expect(published?.files.map((file) => file.path)).toEqual(["document.md"])
    expect(published?.origin).toEqual({ threadId: first.threadId, runId: first.id })

    // Another sandbox, which has none of the first one's files.
    turn = (_request, call) =>
      call === 1
        ? {
            bash: `set -e
id="$(sixb artifacts list --thread "$SIXB_THREAD_ID" | grep -o 'art_[a-z0-9]*' | head -1)"
sixb artifacts pull "$id" work/review
printf '\\nFinal.\\n' >> work/review/document.md
sixb artifacts publish work/review`,
          }
        : { answer: "It is final." }
    const second = await ask({ text: "Call it final", threadId: first.threadId })
    expect(await ended(second.id)).toBe("succeeded")

    expect(await onlyArtifact()).toMatchObject({ latestVersion: 1, revision: 2 })
    const revised = await versionOf(artifact.id)
    expect(revised?.origin).toEqual({ threadId: first.threadId, runId: second.id })
    const file = revised?.files[0]?.file
    expect(file && (await new Response(await host.blobStorage.open(file.blobId)).text())).toBe(
      "# Q3 review\n\nFinal.\n"
    )
  }, 30_000)

  // Removal proof: drop announcePublished from publishRunArtifact, and the turn's followers hear of
  // nothing; drop withTurnArtifacts from the session's `finish`, and the reply holds nothing.
  test("is told as it is published, and kept with the reply, whatever the command prints", async () => {
    const told: string[] = []
    let whileRunning: string[] = []
    turn = async (request, call) => {
      if (call === 1) return { bash: `(${WRITE_AND_PUBLISH}) >/dev/null 2>&1; echo done` }
      expect(JSON.stringify(request.messages.at(-1))).not.toContain("art_")
      whileRunning = [...told]
      return { answer: "The Q3 review is ready." }
    }
    const run = await ask({ text: "Write the Q3 review" })
    const stream = { projectId: PROJECT_ID, streamId: agentRunStreamId(run.id) }
    await host.broker.ensureStream({
      projectId: PROJECT_ID,
      stream: agentRunStreamDefinition(run.id),
    })
    const unfollow = await host.broker.subscribe({ ...stream, from: "earliest" }, (records) => {
      for (const { payload } of records) {
        const event = payload as unknown as AgentRunStreamEvent
        if (event.type === "agent.artifact.published") told.push(event.artifact.title)
      }
    })
    expect(await ended(run.id)).toBe("succeeded")
    unfollow()

    expect(whileRunning).toEqual(["Q3 review"])
    const { id } = await onlyArtifact()
    expect(await publishedWith(run)).toEqual([
      {
        artifactId: id,
        kind: "document",
        title: "Q3 review",
        version: 1,
        revision: 1,
        created: true,
      },
    ])
  }, 30_000)

  // Removal proof: pass the child's own run as `turnRunId` in publishRunArtifact; its artifact
  // then outlives the retry of the turn it worked for.
  test("by a child is its parent's conversation's, and goes when the turn is retried", async () => {
    child = (_request, call) =>
      call === 1 ? { bash: WRITE_AND_PUBLISH } : { answer: "Published the Q3 review." }
    turn = (request, call) => {
      if (call === 1) {
        return {
          tool: "spawn_agent",
          input: {
            key: "q3",
            task: "Write the Q3 review and publish it.",
            model: { provider: "test", modelId: "child" },
          },
        }
      }
      if (call === 2) return { tool: "wait", input: { ids: ["q3"] } }
      waited = JSON.stringify(request.messages.at(-1))
      throw new Error("The provider failed mid-turn.")
    }
    let waited = ""
    const request = await ask({ text: "Have the Q3 review written" })
    expect(await ended(request.id)).toBe("failed")
    expect(waited).toContain("Published the Q3 review.")

    const artifact = await onlyArtifact()
    const origin = (await versionOf(artifact.id))?.origin
    expect(artifact.owner).toEqual(ava)
    expect(origin?.threadId).toBe(request.threadId)
    expect(origin?.runId).not.toBe(request.id)
    expect(await publishedWith(request)).toMatchObject([{ artifactId: artifact.id }])

    turn = () => ({ answer: "Retried." })
    await asAva().agent.runs.retry(request.id)
    expect(await storage.artifacts.get({ projectId: PROJECT_ID, id: artifact.id })).toBeNull()
  }, 30_000)

  test("stays when its turn is cancelled", async () => {
    const reached = Promise.withResolvers<void>()
    turn = async (request, call) => {
      if (call === 1) return { bash: WRITE_AND_PUBLISH }
      reached.resolve()
      return new Promise((_resolve, reject) =>
        request.signal.addEventListener("abort", () => reject(request.signal.reason))
      )
    }
    const request = await ask({ text: "Write the Q3 review" })
    // A run that fails first ends the wait too, and the test at its status.
    await Promise.race([reached.promise, ended(request.id)])
    await publishAgentRunCancel(host.broker, { projectId: PROJECT_ID, runId: request.id })

    expect(await ended(request.id)).toBe("cancelled")
    expect(await onlyArtifact()).toMatchObject({ title: "Q3 review" })
  }, 30_000)
})

/** A model that does what the test's script says, call by call of each run. */
function scripted(modelId: string, script: () => Script) {
  let current: Script | undefined
  let calls = 0
  return new WorkerTestModel({
    providerId: "test",
    modelId,
    stream: async (request) => {
      if (current !== script()) {
        current = script()
        calls = 0
      }
      calls += 1
      const step = await current(request, calls)
      if ("answer" in step) {
        return testStream([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text" },
          { type: "text-delta", id: "text", delta: step.answer },
          { type: "text-end", id: "text" },
          { type: "finish", finishReason: "stop", rawFinishReason: "stop", usage: {} },
        ])
      }
      const [toolName, input] =
        "bash" in step ? ["bash", { command: step.bash }] : [step.tool, step.input]
      return testStream([
        { type: "stream-start", warnings: [] },
        {
          type: "tool-call",
          toolCallId: `call_${calls}`,
          toolName,
          input: JSON.stringify(input),
        },
        { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool-calls", usage: {} },
      ])
    },
  })
}

function asAva() {
  return bindRequestExecution(host, {
    request: new Request("http://localhost/test"),
    authorization: {
      type: "principal",
      credential: { type: "session", id: "session" },
      context: {
        principal: ava,
        sessionId: "session",
        groupIds: [members.id],
        roleIds: ["members"],
        grants: { ...emptyGrantIndex(), "run:agent": true },
      },
    },
  })
}

async function ask(input: { readonly text: string; readonly threadId?: string }) {
  return (
    await asAva().agent.runs.request({ ...input, model: { provider: "test", modelId: "turn" } })
  ).run
}

/** How a run ended. */
async function ended(id: string): Promise<string | undefined> {
  for (;;) {
    const run = await storage.agents.runs.getById({ projectId: PROJECT_ID, id })
    if (run?.status !== "queued" && run?.status !== "running") return run?.status
    await Bun.sleep(20)
  }
}

async function onlyArtifact() {
  const { artifacts } = await storage.artifacts.list({ projectId: PROJECT_ID })
  const [artifact] = artifacts
  if (!artifact || artifacts.length > 1) {
    throw new Error(`Expected one artifact, found ${artifacts.length}.`)
  }
  return artifact
}

/** What a run's saved reply says its turn published. */
async function publishedWith(run: { readonly id: string; readonly threadId: string }) {
  const { threadId } = run
  const { messages } = await storage.agents.messages.list({ projectId: PROJECT_ID, threadId })
  return messages
    .filter((message) => message.runId === run.id)
    .flatMap(({ parts }) =>
      parts.flatMap((part) => (part.type === "artifacts" ? part.artifacts : []))
    )
}

function versionOf(artifactId: string) {
  return storage.artifacts.getVersion({ projectId: PROJECT_ID, artifactId, version: 1 })
}
