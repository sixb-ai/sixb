import { expect, test } from "bun:test"
import {
  agent,
  can,
  defineGroup,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  type LanguageModel,
  SixbHost,
} from "@sixb/core"
import { claimAgentRunOverHttp } from "@sixb/core/internal/agents"
import { createSessionCredential } from "@sixb/core/internal/auth"
import type { LanguageModelStreamEvent } from "@sixb/core/models"
import { SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// Bun closes a response that stays silent for 10 seconds, as a runner's model call does while the
// model thinks. The session route lifts that timeout with `server.timeout(request, 0)`, but the
// request it holds is the capped copy of the one Bun received, and Bun ignores a copy without a
// word. Only a real socket shows the cut, and only after 10 real seconds.
//
// Removal proof (Bun 1.4.4): in `attachBunServer`, attach `bunServer` itself rather than
// `serverForApp(bunServer)`, then run `bun test --preload ./packages/server/tests/setup.ts
// ./packages/server/tests/request-idle-timeout.e2e.ts`. The runner reads ECONNRESET.

const runners = defineGroup("runners")

test("a runner's model call outlasts Bun's idle timeout while the model thinks", async () => {
  const thinking = {
    providerId: "test",
    modelId: "test-model",
    definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
    stream: async () => ({ events: think() }),
  } satisfies LanguageModel

  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: "request-idle-timeout",
    ontology: [],
    models: { language: [thinking] },
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    groups: [runners],
    roles: [defineRole("runner", { grantedTo: [runners], grants: [can.run(agent)] })],
    auth: { id: "test", kind: "dev" },
  })

  const server = new SixbServer({
    host,
    port: 0,
    hostname: "127.0.0.1",
    quiet: true,
    browser: createTestBrowserPolicy({ appOrigin: "http://app.localhost" }),
  })
  await server.start()

  try {
    const api = `http://127.0.0.1:${server.getPort()}`
    const ava = await signIn(storage, host.id, "ava")

    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${api}${path}`, {
        method: "POST",
        headers: { ...ava, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!response.ok)
        throw new Error(`${path} answered ${response.status}: ${await response.text()}`)
      return await response.json()
    }

    // Ava asks from her laptop: no worker runs here, so the turn waits for her runner.
    const laptop = { id: "laptop", name: "Ava's MacBook Pro", folder: "/Users/ava/q3" }
    const { thread } = await post("/api/agent-threads", { runsOn: "computer", computer: laptop })
    const { run } = await post(`/api/agent-threads/${thread.id}/messages`, { text: "Add routes." })

    // The runner claims the turn as Ava, then reaches its session with the token the claim returns.
    const session = await claimAgentRunOverHttp({
      apiUrl: api,
      runId: run.id,
      authorization: "",
      computer: laptop,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      fetch: (request) => {
        if (!new URL(request.url).pathname.endsWith("/claim")) return fetch(request)

        const signed = new Headers(request.headers)
        signed.delete("authorization")
        for (const [name, value] of Object.entries(ava)) signed.set(name, value)
        return fetch(new Request(request, { headers: signed }))
      },
    })
    if (!session) throw new Error("Expected the claimed turn's session.")

    try {
      const language = await session.models.language({ provider: "test", modelId: "test-model" })
      const opened = await language.stream({
        callId: "call",
        tools: [],
        messages: [{ role: "user", content: [{ type: "text", text: "Add routes." }] }],
        signal: AbortSignal.timeout(20_000),
      })

      const events: LanguageModelStreamEvent["type"][] = []
      for await (const event of opened.events) events.push(event.type)

      expect(events).toEqual(["stream-start", "text-delta", "finish"])
    } finally {
      await session.close()
    }
  } finally {
    await server.stop()
  }
}, 30_000)

/** A model that opens its stream, then thinks past Bun's 10 seconds before it answers. */
async function* think(): AsyncGenerator<LanguageModelStreamEvent> {
  yield { type: "stream-start" }

  await Bun.sleep(12_000)

  yield { type: "text-delta", id: "text", delta: "Done." }
  yield { type: "finish", finishReason: "stop", usage: { inputTokens: 3, outputTokens: 1 } }
}

/** A signed-in person who may run the Agent: the headers their browser sends. */
async function signIn(storage: InMemoryStorage, projectId: string, userId: string) {
  await storage.auth.users.create({ projectId, id: userId, email: `${userId}@example.test` })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId,
    groupId: runners.id,
    source: "manual",
  })

  const credential = createSessionCredential(`ses_${userId}`)
  await storage.auth.sessions.create({
    projectId,
    id: credential.sessionId,
    userId,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  })

  return {
    cookie: `sixb_session_app=${credential.cookieValue}; sixb_csrf_app=csrf-token`,
    origin: "http://app.localhost",
    "x-sixb-csrf": "csrf-token",
  }
}
