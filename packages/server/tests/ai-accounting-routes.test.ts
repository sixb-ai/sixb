import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  defineGroup,
  type GroupDefinition,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  noopLoggerProvider,
  SixbHost,
} from "@sixb/core"
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import { createTestAgentExecution } from "@sixb/core/testing"
import { Elysia } from "elysia"
import { registerAiAccountingRoutes } from "../src/routes/ai-accounting"

const projectId = "ai-accounting-routes"

async function createApp(inlineCost = false) {
  const storage = new InMemoryStorage()
  await storage.agents.threads.create({
    id: "thread_1",
    projectId,
    ownerPrincipal: { type: "user", id: "user_1" },
  })
  const executionId = await createTestAgentExecution(storage, {
    projectId,
    runId: "run_1",
    executionId: "execution_1",
  })
  await storage.agents.runs.create({
    id: "run_1",
    projectId,
    executionId,
    threadId: "thread_1",
    triggerMessageId: "message_1",
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
  await storage.transaction(async (tx) => {
    const usage = await tx.aiUsage!.recordModelCall({
      id: "usage_1",
      projectId,
      executionId: "execution_1",
      attempt: 1,
      callId: "call_1",
      requesterGroupIds: [],
      providerId: "openai",
      requestedModelId: "gpt-5",
      requestedReasoning: "high",
      responseId: "response_1",
      providerIds: { requestId: "req-native", responseId: "response_1" },
      usage: { inputTokens: 10, outputTokens: 5, reasoningOutputTokens: 2 },
      occurredAt: new Date("2026-09-10T12:30:00.000Z"),
      recordedAt: new Date("2026-09-10T12:30:00.100Z"),
    })
    const base = {
      projectId,
      usageRecordId: usage.record.id,
      billingIdentity: { providerId: "openai", modelId: "gpt-5" },
      pricingContext: { serviceTier: "priority" },
      ratedAt: new Date("2026-09-10T12:30:00.200Z"),
    }
    await tx.aiCosts!.recordModelCallCost(
      inlineCost
        ? {
            ...base,
            status: "rated",
            money: { currency: "USD", amountNanos: "12" },
            components: [],
            priceSource: {
              sourceId: "provider-reported",
              sourceEntryId: "response_1",
              sourceVersion: "v1",
              observedAt: base.ratedAt,
            },
            estimate: {
              status: "rated",
              money: { currency: "USD", amountNanos: "15" },
              components: [
                {
                  meter: "tokens.input.total",
                  quantity: "10",
                  rateAmountNanosPerMillion: "1000000",
                  chargeAmountNanos: "10",
                },
                {
                  meter: "tokens.output.total",
                  quantity: "5",
                  rateAmountNanosPerMillion: "1000000",
                  chargeAmountNanos: "5",
                },
              ],
            },
          }
        : { ...base, status: "unpriceable", reason: "unsupportedPricingDimension" }
    )
  })
  return aiRoutes(createHost(storage))
}

function createHost(storage: InMemoryStorage, groups: readonly GroupDefinition[] = []): SixbHost {
  return new SixbHost({
    id: projectId,
    ontology: [] as const,
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    logger: noopLoggerProvider,
    groups,
  })
}

function aiRoutes(host: SixbHost, authorization?: AuthorizationContext) {
  const app = new Elysia()
  app.derive(({ request }) => ({
    sixb: bindRequestExecution(host, {
      request,
      authorization: authorization
        ? { type: "principal", context: authorization }
        : { type: "disabled" },
    }),
  }))
  return registerAiAccountingRoutes(app, host)
}

async function createSubagentApp(viewer?: { id: string; canRun: boolean }) {
  const storage = new InMemoryStorage()
  const parentRunId = "parent_run_1"
  const childRunId = "child_run_1"
  await storage.agents.threads.create({
    id: "thread_1",
    projectId,
    ownerPrincipal: { type: "user", id: "user_1" },
    title: "Private research",
  })
  const parentExecutionId = await createTestAgentExecution(storage, {
    projectId,
    runId: parentRunId,
    authority: "inherited",
  })
  await storage.agents.runs.create({
    id: parentRunId,
    projectId,
    executionId: parentExecutionId,
    threadId: "thread_1",
    triggerMessageId: "message_1",
    spec: { model: { provider: "test", modelId: "test-model" } },
  })
  await storage.agents.runs.start({
    id: parentRunId,
    projectId,
    execution: {
      token: "parent-token",
      leaseExpiresAt: new Date("2100-01-01T00:00:00.000Z"),
    },
  })
  const childExecutionId = await createTestAgentExecution(storage, {
    projectId,
    actorId: "child",
    runId: childRunId,
    sourceExecutionId: parentExecutionId,
    authority: "inherited",
  })
  await storage.agents.runs.createSubagent({
    id: childRunId,
    projectId,
    executionId: childExecutionId,
    parentRunId,
    parentExecutionToken: "parent-token",
    spawnKey: "research",
    spec: {
      model: { provider: "openai", modelId: "gpt-5" },
      task: "Research the issue.",
      toolNames: [],
    },
    thread: { id: `thread_${childRunId}`, create: true },
    trigger: { id: `task_${childRunId}`, parts: [{ type: "text", text: "Research the issue." }] },
    maxActiveChildren: 4,
  })
  await storage.aiUsage.recordModelCall({
    id: "usage_child_1",
    projectId,
    executionId: childExecutionId,
    attempt: 1,
    callId: "call_1",
    requesterGroupIds: [],
    providerId: "openai",
    requestedModelId: "gpt-5",
    responseId: "response_1",
    usage: { inputTokens: 10, outputTokens: 5 },
    occurredAt: new Date("2026-09-10T12:30:00.000Z"),
  })
  return aiRoutes(
    createHost(storage),
    viewer
      ? {
          principal: { type: "user", id: viewer.id },
          groupIds: [],
          roleIds: [],
          grants: {
            ...emptyGrantIndex(),
            "observe:aiUsage": true,
            "run:agent": viewer.canRun,
          },
        }
      : undefined
  )
}

describe("AI accounting routes", () => {
  test.each([
    { id: "user_1", canRun: true, visible: true },
    { id: "user_1", canRun: false, visible: false },
    { id: "someone_else", canRun: true, visible: false },
  ])("groups child-only matches and protects conversation labels: %j", async (viewer) => {
    // Bypassing the scoped thread lookup exposes Private research / research to other users.
    const app = await createSubagentApp(viewer)
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/model-call-groups?" +
          new URLSearchParams({
            from: "2026-09-10T12:00:00.000Z",
            to: "2026-09-10T14:00:00.000Z",
            modelId: "gpt-5",
            limit: "1",
          })
      )
    )
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result).toMatchObject({
      total: 1,
      hasMore: false,
      items: [
        {
          attribution: { kind: "agent", agentRunId: "parent_run_1", threadId: "thread_1" },
          firstCallAt: "2026-09-10T12:30:00.000Z",
          modelCallCount: 1,
          totalTokens: 15,
          canOpenThread: viewer.visible,
          executions: [
            { attribution: { kind: "subagent", subagentRunId: "child_run_1" }, modelCallCount: 1 },
          ],
        },
      ],
    })
    expect(result.items[0].label).toBe(viewer.visible ? "Private research" : undefined)
    expect(result.items[0].executions[0].label).toBe(viewer.visible ? "research" : undefined)
  })

  test("validates pagination and valuation filters", async () => {
    const app = await createSubagentApp()
    const range = "from=2026-09-10T12:00:00Z&to=2026-09-10T14:00:00Z"
    for (const [path, status] of [
      [`model-call-groups?${range}&limit=201`, 400],
      [`model-call-groups?${range}&offset=-1`, 422],
      [`model-call-groups?${range}&valuationStatus=invalid`, 422],
      [`model-calls?${range}&limit=25garbage`, 422],
    ] as const) {
      const response = await app.handle(new Request(`http://localhost/api/ai/${path}`))
      expect(response.status, path).toBe(status)
    }
  })

  test("returns the selected inline cost and its independent local estimate", async () => {
    // Removal proof: remove estimate from AiModelCallCostSchema; response parsing strips it.
    const app = await createApp(true)
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/model-calls?from=2026-09-10T00:00:00.000Z&to=2026-09-11T00:00:00.000Z"
      )
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [
        {
          cost: {
            source: "provider",
            money: { amountNanos: "12" },
            estimate: { status: "rated", money: { amountNanos: "15" } },
          },
        },
      ],
    })
  })
  test("returns chart-ready project usage with honest pricing coverage", async () => {
    const app = await createApp()
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/accounting/overview?" +
          new URLSearchParams({
            from: "2026-09-10T12:00:00.000Z",
            to: "2026-09-10T14:00:00.000Z",
            bucket: "hour",
          })
      )
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      range: {
        from: "2026-09-10T12:00:00.000Z",
        to: "2026-09-10T14:00:00.000Z",
      },
      totals: {
        modelCallCount: 1,
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          reasoningOutputTokens: 2,
          reportingStatus: "complete",
        },
        usageCoverage: {
          completeCallCount: 1,
          fieldCallCounts: {
            inputTokens: 1,
            outputTokens: 1,
            reasoningOutputTokens: 1,
            cacheReadInputTokens: 0,
          },
        },
        costs: {
          amounts: [],
          ratedCallCount: 0,
          unpriceableCallCount: 1,
          unvaluedCallCount: 0,
        },
      },
      series: [
        { start: "2026-09-10T12:00:00.000Z", modelCallCount: 1 },
        { start: "2026-09-10T13:00:00.000Z", modelCallCount: 0 },
      ],
      models: [{ providerId: "openai", modelId: "gpt-5", modelCallCount: 1 }],
    })
  })

  // Removal proof: drop timeZone from the overview query schema or route; the bars fall back to
  // UTC days and the refused zone is answered as if it were UTC.
  test("buckets a series on the calendar of the requested time zone", async () => {
    const app = await createApp()
    const starts = async (timeZone?: string) => {
      const response = await app.handle(
        new Request(
          "http://localhost/api/ai/accounting/overview?" +
            new URLSearchParams({
              from: "2026-09-10T00:00:00.000Z",
              to: "2026-09-11T00:00:00.000Z",
              bucket: "day",
              ...(timeZone === undefined ? {} : { timeZone }),
            })
        )
      )
      expect(response.status).toBe(200)
      const overview = (await response.json()) as { series: { start: string }[] }
      return overview.series.map((period) => period.start)
    }
    expect(await starts()).toEqual(["2026-09-10T00:00:00.000Z"])
    // Tokyo begins its tenth at 15:00 UTC on the ninth, so the same call is in the first bar.
    expect(await starts("Asia/Tokyo")).toEqual([
      "2026-09-09T15:00:00.000Z",
      "2026-09-10T15:00:00.000Z",
    ])

    const refused = await app.handle(
      new Request(
        "http://localhost/api/ai/accounting/overview?" +
          new URLSearchParams({
            from: "2026-09-10T00:00:00.000Z",
            to: "2026-09-11T00:00:00.000Z",
            bucket: "day",
            timeZone: "Mars/Olympus",
          })
      )
    )
    expect(refused.status).toBe(422)
  })

  // Removal proof: drop accountingFilters from the overview route, requesterDetails' names, or
  // the prompts from serializeGroup; the matching expectation then fails.
  test("names who asked, narrows to a person, source or kind, and says what a turn asked", async () => {
    const storage = new InMemoryStorage()
    await storage.auth.users.create({
      projectId,
      id: "usr_priya",
      email: "priya@example.com",
      displayName: "Priya",
    })
    await storage.agents.threads.create({
      id: "thread_1",
      projectId,
      ownerPrincipal: { type: "user", id: "usr_priya" },
    })
    await storage.agents.messages.append({
      id: "message_1",
      projectId,
      threadId: "thread_1",
      runId: null,
      role: "user",
      parts: [{ type: "text", text: "Summarize the Harbor Foods\n  visits" }],
    })
    await createTestAgentExecution(storage, {
      projectId,
      runId: "run_1",
      executionId: "execution_1",
    })
    await storage.agents.runs.create({
      id: "run_1",
      projectId,
      executionId: "execution_1",
      threadId: "thread_1",
      triggerMessageId: "message_1",
      spec: { model: { provider: "test", modelId: "test-model" } },
    })
    // An action Priya asked for, beside the conversation.
    await storage.executions.create({
      projectId,
      id: "action_1",
      requestedBy: { type: "user", id: "usr_priya" },
      executor: { type: "primitive", kind: "action", runId: "action_1" },
      source: { type: "event", eventId: "action_1" },
      correlationId: "action_1",
      authorizationRef: {
        type: "trustedPrimitive",
        primitive: { kind: "action", id: "close", runId: "action_1" },
      },
    })
    for (const [id, executionId, modelKind] of [
      ["usage_1", "execution_1", "language"],
      ["usage_2", "action_1", "embedding"],
    ] as const) {
      await storage.aiUsage.recordModelCall({
        id,
        projectId,
        executionId,
        attempt: 1,
        callId: id,
        requesterGroupIds: [],
        providerId: "openai",
        requestedModelId: modelKind === "embedding" ? "embed" : "gpt-5",
        modelKind,
        responseId: id,
        usage: { inputTokens: 10, outputTokens: 5 },
        occurredAt: new Date("2026-09-10T12:30:00.000Z"),
      })
    }
    const app = aiRoutes(createHost(storage))
    const get = async (path: string, filters: Record<string, string> = {}) => {
      const response = await app.handle(
        new Request(
          `http://localhost${path}?${new URLSearchParams({
            from: "2026-09-10T12:00:00.000Z",
            to: "2026-09-10T14:00:00.000Z",
            ...(path.endsWith("overview") ? { bucket: "hour" } : {}),
            ...filters,
          })}`
        )
      )
      expect(response.status).toBe(200)
      return (await response.json()) as Record<string, unknown>
    }
    const calls = async (filters: Record<string, string>) =>
      ((await get("/api/ai/accounting/overview", filters)).totals as { modelCallCount: number })
        .modelCallCount

    expect(await calls({ person: "user:usr_priya" })).toBe(1)
    expect(await calls({ person: "none" })).toBe(1)
    expect(await calls({ source: "action" })).toBe(1)
    expect(await calls({ source: "agent" })).toBe(1)
    expect(await calls({ kind: "embedding" })).toBe(1)
    expect((await get("/api/ai/accounting/overview")).people).toContainEqual(
      expect.objectContaining({
        requester: { type: "user", id: "usr_priya", name: "Priya", email: "priya@example.com" },
      })
    )
    const groups = (await get("/api/ai/model-call-groups")).items as {
      executionId: string
      requester?: { name?: string }
      executions: { executionId: string; prompt?: string }[]
    }[]
    expect(groups.find((group) => group.executionId === "execution_1")?.executions[0]?.prompt).toBe(
      "Summarize the Harbor Foods visits"
    )
    expect(groups.find((group) => group.executionId === "action_1")?.requester?.name).toBe("Priya")
  })

  test("lists model calls with pricing context and unpriceable diagnostics", async () => {
    const app = await createApp()
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/model-calls?" +
          new URLSearchParams({
            from: "2026-09-10T00:00:00.000Z",
            to: "2026-09-11T00:00:00.000Z",
            valuationStatus: "unpriceable",
          })
      )
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      total: 1,
      hasMore: false,
      items: [
        {
          usage: {
            id: "usage_1",
            executionId: "execution_1",
            providerId: "openai",
            requestedModelId: "gpt-5",
            requestedReasoning: "high",
            providerIds: { requestId: "req-native", responseId: "response_1" },
          },
          attribution: {
            kind: "agent",
            agentRunId: "run_1",
            threadId: "thread_1",
          },
          cost: {
            status: "unpriceable",
            pricingContext: { serviceTier: "priority" },
            reason: "unsupportedPricingDimension",
          },
          valuationStatus: "unpriceable",
        },
      ],
    })
  })

  test("serializes child-agent attribution", async () => {
    const app = await createSubagentApp()
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/model-calls?" +
          new URLSearchParams({
            from: "2026-09-10T00:00:00.000Z",
            to: "2026-09-11T00:00:00.000Z",
          })
      )
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      items: [
        {
          attribution: {
            kind: "subagent",
            subagentRunId: "child_run_1",
            parentRunId: "parent_run_1",
          },
        },
      ],
    })
  })

  test("reports unavailable AI cost storage explicitly", async () => {
    const storage = new InMemoryStorage()
    Object.defineProperty(storage, "aiCosts", { value: undefined })
    const app = aiRoutes(createHost(storage))
    const response = await app.handle(
      new Request(
        "http://localhost/api/ai/accounting/overview?" +
          new URLSearchParams({
            from: "2026-09-10T00:00:00.000Z",
            to: "2026-09-11T00:00:00.000Z",
            bucket: "day",
          })
      )
    )
    expect(response.status).toBe(501)
  })

  test("requires observe:aiUsage for accounting and limit status", async () => {
    const host = createHost(new InMemoryStorage())
    const app = aiRoutes(host, aiUsageAuthorization())

    const accounting = await app.handle(
      new Request(
        "http://localhost/api/ai/accounting/overview?" +
          new URLSearchParams({
            from: "2026-09-10T00:00:00.000Z",
            to: "2026-09-11T00:00:00.000Z",
            bucket: "day",
          })
      )
    )
    const limits = await app.handle(new Request("http://localhost/api/ai/limits/status"))
    // Regression proof: remove the grouped endpoint's observation check; this returns 200.
    const groups = await app.handle(
      new Request(
        "http://localhost/api/ai/model-call-groups?from=2026-09-10T00:00:00.000Z&to=2026-09-11T00:00:00.000Z"
      )
    )

    expect(accounting.status).toBe(403)
    expect(limits.status).toBe(403)
    expect(groups.status).toBe(403)
  })

  test("exposes status to observers without exposing mutation controls", async () => {
    const host = createHost(new InMemoryStorage())
    const app = aiRoutes(host, aiUsageAuthorization("observe"))

    const status = await app.handle(new Request("http://localhost/api/ai/limits/status"))
    expect(status.status).toBe(200)
    expect(await status.json()).toEqual({ items: [], capabilities: { manage: false } })

    const create = await app.handle(
      jsonRequest("http://localhost/api/ai/limits", "POST", {
        subject: { type: "project" },
        limit: { meter: "tokens.total", amount: 100 },
      })
    )
    expect(create.status).toBe(403)
  })

  test("lists selectable limit subjects only for AI usage managers", async () => {
    const storage = new InMemoryStorage()
    await storage.auth.users.create({
      id: "usr_finance",
      projectId,
      email: "finance@example.com",
      displayName: "Finance Operator",
    })
    await storage.auth.users.create({
      id: "usr_suspended",
      projectId,
      email: "former@example.com",
      status: "suspended",
    })
    await storage.auth.users.addPending({
      id: "usr_pending",
      projectId,
      email: "newcomer@example.com",
    })
    await storage.auth.serviceAccounts.create({
      id: "svc_billing",
      projectId,
      name: "Billing automation",
      description: "Rates monthly invoices",
    })
    const host = createHost(storage, [
      defineGroup("finance", { label: "Finance", description: "Finance team" }),
    ])

    const observer = aiRoutes(host, aiUsageAuthorization("observe"))
    const denied = await observer.handle(new Request("http://localhost/api/ai/limits/subjects"))
    expect(denied.status).toBe(403)

    const manager = aiRoutes(host, aiUsageAuthorization("manage"))
    const response = await manager.handle(new Request("http://localhost/api/ai/limits/subjects"))
    expect(response.status).toBe(200)
    const subjects = (await response.json()) as { users: { id: string }[] }
    subjects.users.sort((left, right) => left.id.localeCompare(right.id))
    expect(subjects as unknown).toEqual({
      groups: [{ id: "finance", label: "Finance", description: "Finance team" }],
      users: [
        {
          id: "usr_finance",
          email: "finance@example.com",
          displayName: "Finance Operator",
          status: "active",
        },
        {
          id: "usr_pending",
          email: "newcomer@example.com",
          status: "pending",
        },
        {
          id: "usr_suspended",
          email: "former@example.com",
          status: "suspended",
        },
      ],
      serviceAccounts: [
        {
          id: "svc_billing",
          name: "Billing automation",
          description: "Rates monthly invoices",
          status: "active",
        },
      ],
    })

    const policies = await manager.handle(new Request("http://localhost/api/ai/limits"))
    expect(policies.status).toBe(200)
    expect(await policies.json()).toEqual({ items: [], capabilities: { manage: true } })
    const status = await manager.handle(new Request("http://localhost/api/ai/limits/status"))
    expect(status.status).toBe(403)
  })

  test("creates, reports, updates, and deletes exact AI usage-limit policies", async () => {
    const host = createHost(new InMemoryStorage())
    const app = aiRoutes(host, aiUsageAuthorization("observe", "manage"))

    const tokenCreate = await app.handle(
      jsonRequest("http://localhost/api/ai/limits", "POST", {
        subject: { type: "project" },
        limit: { meter: "tokens.total", amount: 1_000 },
      })
    )
    expect(tokenCreate.status).toBe(200)
    const tokenPolicy = (await tokenCreate.json()) as { id: string }

    const unsupportedCurrency = await app.handle(
      jsonRequest("http://localhost/api/ai/limits", "POST", {
        subject: { type: "group", id: "europe" },
        limit: {
          meter: "cost.catalogEstimated",
          amount: { currency: "EUR", amountNanos: "1234567890" },
        },
      })
    )
    expect(unsupportedCurrency.status).toBe(422)

    const costCreate = await app.handle(
      jsonRequest("http://localhost/api/ai/limits", "POST", {
        subject: { type: "group", id: "departed-group" },
        limit: {
          meter: "cost.catalogEstimated",
          amount: { currency: "USD", amountNanos: "1234567890" },
        },
        enabled: false,
      })
    )
    expect(costCreate.status).toBe(200)

    const duplicate = await app.handle(
      jsonRequest("http://localhost/api/ai/limits", "POST", {
        subject: { type: "project" },
        limit: { meter: "tokens.total", amount: 2_000 },
      })
    )
    expect(duplicate.status).toBe(409)

    const status = await app.handle(
      new Request(
        "http://localhost/api/ai/limits/status?" +
          new URLSearchParams({
            includeDisabled: "true",
          })
      )
    )
    expect(status.status).toBe(200)
    const statusBody = (await status.json()) as {
      capabilities: { manage: boolean }
      items: Array<Record<string, unknown> & { policy: Record<string, unknown> }>
    }
    expect(statusBody.capabilities).toEqual({ manage: true })
    expect(statusBody.items.find((item) => item.policy.id === tokenPolicy.id)).toMatchObject({
      policy: {
        id: tokenPolicy.id,
        subject: { type: "project" },
        limit: { meter: "tokens.total", amount: 1_000 },
      },
      consumption: {
        actual: { meter: "tokens.total", amount: 0 },
        reserved: { meter: "tokens.total", amount: 0 },
        unknown: { meter: "tokens.total", amount: 0 },
        remaining: { meter: "tokens.total", amount: 1_000 },
      },
      accountingStatus: "complete",
      exhausted: false,
    })
    expect(
      statusBody.items.find((item) => (item.policy.subject as { type?: string })?.type === "group")
    ).toMatchObject({
      policy: {
        subject: { type: "group", id: "departed-group" },
        limit: {
          meter: "cost.catalogEstimated",
          amount: { currency: "USD", amountNanos: "1234567890" },
        },
        enabled: false,
      },
      orphaned: true,
    })

    const update = await app.handle(
      jsonRequest(`http://localhost/api/ai/limits/${tokenPolicy.id}`, "PUT", {
        limit: { meter: "tokens.total", amount: 2_500 },
        enabled: false,
      })
    )
    expect(update.status).toBe(200)
    expect(await update.json()).toMatchObject({
      limit: { meter: "tokens.total", amount: 2_500 },
      enabled: false,
    })

    const deleted = await app.handle(
      new Request(`http://localhost/api/ai/limits/${tokenPolicy.id}`, { method: "DELETE" })
    )
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ success: true })

    const missing = await app.handle(
      new Request(`http://localhost/api/ai/limits/${tokenPolicy.id}`, { method: "DELETE" })
    )
    expect(missing.status).toBe(404)
  })
})

function aiUsageAuthorization(
  ...capabilities: readonly ("observe" | "manage")[]
): AuthorizationContext {
  const grants = {
    ...emptyGrantIndex(),
    "observe:aiUsage": capabilities.includes("observe"),
    "manage:aiUsage": capabilities.includes("manage"),
  }
  return {
    principal: { type: "user", id: "ai-operator" },
    groupIds: [],
    roleIds: [],
    grants,
  }
}

function jsonRequest(url: string, method: "POST" | "PUT", body: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}
