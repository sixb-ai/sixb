import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  getAgentOptions,
  getAgentThreadOptions,
  listAgentThreadMessagesOptions,
  listAgentThreadRunsOptions,
  listModelsOptions,
} from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderHook } from "@testing-library/react"
import type { ReactNode } from "react"
import { type AgentMessage, type AgentThread, useAgentConversation } from "../src/agent"
import { installDom } from "./helpers/dom"

const browser = installDom(["document", "HTMLElement"])

const thread: AgentThread = {
  id: "thread",
  projectId: "project",
  kind: "conversation",
  ownerPrincipal: { type: "user", id: "user" },
  owner: { type: "user", id: "user" },
  participants: [],
  title: "Overdue invoices",
  status: "active",
  activeRunId: null,
  messageCount: 1,
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
}

const question: AgentMessage = {
  id: "message-user",
  projectId: "project",
  threadId: thread.id,
  runId: null,
  role: "user",
  seq: 1,
  parts: [{ type: "text", text: "Which invoices are overdue?" }],
  annotations: [],
  contentVersion: 1,
  createdAt: "2026-10-01T12:00:00.000Z",
}

/** The thread as the API would answer it, fresh so that mounting reads nothing. */
function seeded(): QueryClient {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  queryClient.setQueryData(getAgentOptions().queryKey, {
    name: "Assistant",
    model: { provider: "test", modelId: "test-model" },
  })
  queryClient.setQueryData(listModelsOptions().queryKey, {
    language: [],
    image: [],
    video: [],
    audio: { speech: [], transcription: [] },
    capabilities: { run: false },
  })
  queryClient.setQueryData(
    getAgentThreadOptions({ path: { threadId: thread.id } }).queryKey,
    thread
  )
  queryClient.setQueryData(
    listAgentThreadMessagesOptions({ path: { threadId: thread.id }, query: { order: "asc" } })
      .queryKey,
    { messages: [question], authors: [], hasMore: false, total: 1 }
  )
  queryClient.setQueryData(
    listAgentThreadRunsOptions({ path: { threadId: thread.id }, query: { order: "desc" } })
      .queryKey,
    { runs: [], hasMore: false, total: 0 }
  )
  return queryClient
}

// React Native's global object is its `window`, and it has no events.
beforeEach(() => {
  Object.defineProperty(browser, "addEventListener", { value: undefined, configurable: true })
})

afterEach(() => {
  Reflect.deleteProperty(browser, "addEventListener")
})

// Reproduce by removing the `window.addEventListener` check from the effect that follows other
// tabs in useAgentConversation: mounting throws.
test("useAgentConversation mounts where `window` has no events, as in React Native", () => {
  const queryClient = seeded()
  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )

  try {
    const { result } = renderHook(
      () => useAgentConversation({ threadId: thread.id, onThreadCreated: () => {} }),
      { wrapper }
    )

    expect(result.current.messages.map((message) => message.id)).toEqual([question.id])
  } finally {
    queryClient.clear()
  }
})
