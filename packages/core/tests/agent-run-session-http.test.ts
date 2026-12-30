import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { AgentToolPublicError, InMemoryBlobStorage } from "../src"
import {
  type AgentRunSession,
  agentToolOutputPath,
  claimAgentRun,
  claimAgentRunForRunner,
  createHttpAgentRunSession,
  serveAgentRunSession,
} from "../src/agents"
import { createAgentRunnerToken } from "../src/agents/run-token"
import type { UserPrincipal } from "../src/auth"
import type { AgentRunRecord } from "../src/storage/agents"
import {
  type ClaimAgentRunSession,
  describeAgentRunSessionContract,
  seedAgentRun,
} from "./agent-run-session-contract"
import { underFakeTime } from "./helpers/fake-time"

// The session suite, run on a session a runner reaches over HTTP: claimed as a runner claims, each
// operation one request to the server's handler, with no network between them.

const claimOverHttp: ClaimAgentRunSession = async (host, input) => {
  const claimed =
    input.run.status === "running"
      ? await takeOver(host, input)
      : await claimAgentRunForRunner(host, input)
  if (!claimed) return null
  return createHttpAgentRunSession({
    apiUrl: "http://sixb.test",
    runnerToken: claimed.runnerToken,
    run: claimed.run,
    fetch: async (request) =>
      (await serveAgentRunSession(host, request)) ?? new Response(null, { status: 404 }),
  }) as AgentRunSession<typeof input.run & AgentRunRecord> as never
}

/**
 * A runner over HTTP claims only a queued run, so the suite takes a running one over in process,
 * as the lapsed-run sweep does. The sessions it fences are still reached over HTTP.
 */
async function takeOver(...args: Parameters<ClaimAgentRunSession>) {
  const [host] = args
  const session = await claimAgentRun(...args)
  if (!session) return null
  await session.close()
  const { run, executionToken } = session
  return {
    run,
    runnerToken: createAgentRunnerToken({
      projectId: host.projectId,
      runId: run.id,
      executionToken,
    }),
  }
}

describeAgentRunSessionContract(claimOverHttp)

describe("a runner's messages", () => {
  // Reproduce: return the part as it came from withSavedOutputChecked; the stored message then
  // names a path outside the context directory, which a later run writes the blob at. Accept any
  // extension in TOOL_OUTPUT_PATH; the `.sh` file is then kept.
  test("keep a call's saved output only at the path the harness gives it", async () => {
    const { host, storage, run } = await seedAgentRun()
    const session = await claimOverHttp(host, { run, leaseExpiresAt: "2099-01-01T00:00:00.000Z" })
    if (!session) throw new Error("Expected the run to be claimed.")
    const fileRef = await new InMemoryBlobStorage().put({
      body: new TextEncoder().encode("the whole log\n"),
      fileName: "log.txt",
      mediaType: "text/plain",
    })
    const sha256 = fileRef.digest.slice("sha256:".length)
    const call = (toolCallId: string, path: string) => ({
      type: "tool-call" as const,
      toolCallId,
      toolName: "bash",
      input: {},
      state: "output-available" as const,
      output: {},
      outputFile: { fileRef, path },
    })

    const warn = spyOn(console, "warn").mockImplementation(() => {})
    await session.finish({ status: "succeeded", finishReason: "stop" }, [
      {
        id: "message-work",
        projectId: run.projectId,
        threadId: run.threadId,
        runId: run.id,
        role: "assistant",
        parts: [
          call("kept", agentToolOutputPath("kept", sha256)),
          call("page", agentToolOutputPath("page", sha256, "md")),
          call("escaping", "../../../home/u/.bashrc"),
          call("other_content", agentToolOutputPath("other_content", "0".repeat(64))),
          call("script", `tool-outputs/script-${sha256.slice(0, 12)}.sh`),
        ],
      },
    ])

    expect(warn).toHaveBeenCalledTimes(3)
    warn.mockRestore()

    const { messages } = await storage.agents.messages.list({
      projectId: run.projectId,
      threadId: run.threadId,
    })
    const parts = messages.find((message) => message.id === "message-work")?.parts ?? []
    expect(
      parts.map((part) =>
        part.type === "tool-call" && "outputFile" in part ? part.toolCallId : null
      )
    ).toEqual(["kept", "page", null, null, null])
    session.close()
  })
})

const LEASE = "2099-01-01T00:00:00.000Z"
const AVA = { type: "user", id: "ava" } as const

describe("a runner whose answers are lost", () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  /** A session whose server hears every request, while the first answer to each is lost. */
  async function losingAnswers(requestedBy?: UserPrincipal) {
    const seeded = await seedAgentRun("run-1", undefined, requestedBy)
    const { host, run } = seeded
    const claimed = await claimAgentRunForRunner(host, { run, leaseExpiresAt: LEASE })
    if (!claimed) throw new Error("Expected the run to be claimed.")
    const heard: string[] = []
    const lost = new Set<string>()
    const session = createHttpAgentRunSession({
      apiUrl: "http://sixb.test",
      ...claimed,
      fetch: async (request) => {
        const operation = new URL(request.url).pathname.split("/session/")[1] ?? ""
        heard.push(operation)
        const response = await serveAgentRunSession(host, request)
        await response?.clone().text()
        if (response && lost.has(operation)) return response
        lost.add(operation)
        throw Object.assign(new TypeError("The socket connection was closed."), {
          code: "ECONNRESET",
        })
      },
    })
    return { ...seeded, session, heard }
  }

  // Guard proof: start each claim under a token of its own in claimAgentRunForRunner; the run is
  // held by a runner that never heard so, and nothing runs it until its lease lapses.
  test("claims the run it already holds, and no one else's", async () => {
    const { host, run } = await seedAgentRun()
    const claim = (claimId: string, asRead = run) =>
      claimAgentRunForRunner(host, { run: asRead, leaseExpiresAt: LEASE, claimId })

    const first = await claim("claim-1")
    if (!first) throw new Error("Expected the run to be claimed.")
    // Asked again: as the run is now, and as a request that raced the first one read it.
    expect((await claim("claim-1", first.run as typeof run))?.runnerToken).toBe(first.runnerToken)
    expect((await claim("claim-1"))?.runnerToken).toBe(first.runnerToken)
    expect(await claim("claim-2", first.run as typeof run)).toBeNull()
    expect(await claim("claim-2")).toBeNull()
  })

  // Guard proof: make callTool repeat as other operations do; the tool runs twice.
  test("runs a project tool once, and says it may have run", async () => {
    jest.useFakeTimers()
    const { session, heard } = await losingAnswers()
    const call = { toolName: "chart", toolCallId: "call-1", input: { title: "Q3" } }

    const error = await underFakeTime(
      session.callTool(call, { signal: new AbortController().signal }).catch((caught) => caught)
    )

    expect(error).toBeInstanceOf(AgentToolPublicError)
    expect((error as Error).message).toContain("lost before 'chart' answered")
    expect(heard).toEqual(["callTool"])
  })

  // Guard proof: refuse a `takeSteers` asked again for its own step; the message is claimed, and
  // no one ever reads it.
  test("reads a message sent to it, though the first answer that carried it was lost", async () => {
    jest.useFakeTimers()
    const { session, storage, run } = await losingAnswers(AVA)
    await storage.agents.inbox.enqueue({
      id: "inbox-1",
      projectId: run.projectId,
      threadId: run.threadId,
      messageId: "message-steer",
      authorPrincipal: AVA,
      mode: "steer",
      parts: [{ type: "text", text: "Only the west." }],
    })

    const read = await underFakeTime(session.inbox.takeSteers({ stepIndex: 1 }))
    expect(read.map((item) => item.id)).toEqual(["inbox-1"])
    expect(await underFakeTime(session.inbox.takeSteers({ stepIndex: 2 }))).toEqual([])
  })
})
