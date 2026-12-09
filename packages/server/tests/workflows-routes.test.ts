import { describe, expect, test } from "bun:test"
import type { SixbHostView, WorkflowDefinition } from "@sixb/core"
import { defineAgentStep, defineWorkflow, defineWorkflowStep } from "@sixb/core"
import type {
  ListLatestWorkflowRunsInput,
  ListWorkflowNodeRunsInput,
  ListWorkflowRunsInput,
  SixbFailure,
  WorkflowNodeRunStorage,
  WorkflowRunFailureCode,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { Elysia } from "elysia"
import { registerWorkflowRoutes } from "../src/routes/workflows"

const step = defineWorkflowStep("review")
  .input({})
  .output({})
  .run(() => ({}))

const workflow = defineWorkflow("review-request").input({}).then(step)

const FAILURE: SixbFailure<WorkflowRunFailureCode> = {
  code: "internal.unexpected",
  message: "Workflow failed",
  retryable: false,
  at: "2026-05-08T10:00:01.000Z",
  details: { workflowId: workflow.id, runId: "run-review" },
}

const CANCELLED_FAILURE: SixbFailure<WorkflowRunFailureCode> = {
  ...FAILURE,
  code: "runtime.cancelled",
  message: "Node cancelled",
  details: {
    workflowId: workflow.id,
    workflowRunId: "run-review",
    nodeRunId: "run-review:node:0",
  },
}

type WorkflowRunStorageStub = Partial<Omit<WorkflowRunStorage, "nodes">> & {
  readonly nodes?: Partial<WorkflowNodeRunStorage>
}

function createSixbStub(
  workflowRuns: WorkflowRunStorageStub,
  workflows: readonly WorkflowDefinition[]
): SixbHostView {
  return {
    id: "my-app",
    storage: { workflowRuns },
    definitions: {
      folders: {},
      workflows: {
        list: () => workflows,
        getById: (id: string) => workflows.find((candidate) => candidate.id === id) ?? null,
      },
    },
  } as unknown as SixbHostView
}

function createTestApp(
  workflowRuns: WorkflowRunStorageStub,
  workflows: readonly WorkflowDefinition[] = [workflow]
) {
  const host = createSixbStub(workflowRuns, workflows)
  const sixbExecution = {
    workflows: {
      list: () => host.definitions.workflows.list(),
      getById: (workflowId: string) => host.definitions.workflows.getById(workflowId),
      runs: {
        async getById(runId: string) {
          return (await workflowRuns.getById?.({ projectId: host.id, id: runId })) ?? null
        },
        async list(input: Omit<ListWorkflowRunsInput, "projectId">) {
          return (
            (await workflowRuns.list?.({ projectId: host.id, ...input })) ?? {
              runs: [],
              hasMore: false,
              total: 0,
            }
          )
        },
        async listLatest(workflowIds: readonly string[]) {
          return (
            (await workflowRuns.listLatestByWorkflowIds?.({
              projectId: host.id,
              workflowIds,
            })) ?? { runs: [] }
          )
        },
        async listNodes(
          runId: string,
          input: Omit<ListWorkflowNodeRunsInput, "projectId" | "workflowRunId" | "workflowId"> = {}
        ) {
          return (
            (await workflowRuns.nodes?.list?.({
              projectId: host.id,
              ...input,
              workflowRunId: runId,
            })) ?? null
          )
        },
      },
    },
  }
  const app = new Elysia()
  app.derive(() => ({ sixb: sixbExecution }))

  return registerWorkflowRoutes(app, host)
}

describe("workflow routes", () => {
  test("list route exposes the specialized latest-run failure", async () => {
    let bulkCalls = 0
    const app = createTestApp({
      async listLatestByWorkflowIds(input: ListLatestWorkflowRunsInput) {
        bulkCalls += 1
        expect(input.workflowIds).toEqual([workflow.id])
        return {
          runs: [
            {
              id: "run-review",
              projectId: "my-app",
              executionId: "exec-review",
              workflowId: workflow.id,
              status: "failed",
              input: {},
              requesterGroupIds: [],
              startedAt: new Date("2026-05-08T10:00:00.000Z"),
              finishedAt: new Date("2026-05-08T10:00:01.000Z"),
              error: FAILURE,
              attempt: 1,
            },
          ],
        }
      },
    })

    const response = await app.handle(new Request("http://localhost/api/workflows"))
    expect(response.status).toBe(200)
    expect(bulkCalls).toBe(1)
    expect(await response.json()).toMatchObject([
      { id: workflow.id, latestRun: { status: "failed", error: FAILURE } },
    ])
  })

  test("list route describes an agent step without its sandbox", async () => {
    // Regression proof: pass node.agentStep.sandbox from serializeWorkflow and declare it in the
    // agent node schema; the factory's recipe then reaches the response.
    const fixIncident = defineAgentStep("fix-incident", {
      instructions: "Fix the bug.",
      sandbox: {
        supportsRequestCredentials: true,
        create: async () => {
          throw new Error("Routes never create sandboxes.")
        },
        configuration: {
          source: { type: "git", url: "https://github.com/acme/app.git" },
          setup: ["bun install"],
          env: { RECIPE_ONLY: "recipe-value" },
        },
      },
    })
      .input({})
      .output({ summary: "string" })
      .prompt(() => "Fix it.")
    const repair = defineWorkflow("repair").input({}).then(fixIncident)
    const app = createTestApp({ listLatestByWorkflowIds: async () => ({ runs: [] }) }, [repair])

    const response = await app.handle(new Request("http://localhost/api/workflows"))
    expect(response.status).toBe(200)
    const [listed] = await response.json()

    expect(Object.keys(listed.nodes[0]).sort()).toEqual(["id", "input", "key", "output", "type"])
    expect(JSON.stringify(listed)).not.toContain("recipe-value")
    expect(JSON.stringify(listed)).not.toContain("github.com")
  })

  test("detail route exposes the same failure contract for runs and nodes", async () => {
    const app = createTestApp({
      async getById() {
        return {
          id: "run-review",
          projectId: "my-app",
          executionId: "exec-review",
          workflowId: workflow.id,
          status: "failed",
          input: {},
          requesterGroupIds: [],
          startedAt: new Date("2026-05-08T10:00:00.000Z"),
          finishedAt: new Date("2026-05-08T10:00:01.000Z"),
          error: FAILURE,
          attempt: 1,
        }
      },
      // What deciding a retry reads: the runs it started.
      async list() {
        return { runs: [], hasMore: false, total: 0 }
      },
      nodes: {
        async list() {
          return {
            nodes: [
              {
                id: "run-review:node:0",
                projectId: "my-app",
                workflowRunId: "run-review",
                workflowId: workflow.id,
                nodeIndex: 0,
                nodeType: "step",
                nodeId: step.id,
                nodeKey: step.id,
                status: "cancelled",
                input: {},
                startedAt: new Date("2026-05-08T10:00:00.100Z"),
                finishedAt: new Date("2026-05-08T10:00:00.900Z"),
                error: CANCELLED_FAILURE,
                attempt: 1,
              },
            ],
            hasMore: false,
            total: 1,
          }
        },
      },
    })

    const response = await app.handle(new Request("http://localhost/api/workflow-runs/run-review"))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      run: {
        status: "failed",
        error: FAILURE,
        // It restarts at the node that ended without succeeding.
        retry: { retryable: true, nodeIndex: 0, node: { id: step.id } },
      },
      nodes: [{ status: "cancelled", error: CANCELLED_FAILURE }],
    })
  })

  // Removal proof: drop `itemIndex` from serializeWorkflowRunSummary; the failed children of a
  // `.forEach()`, listed alone, no longer say which items they ran.
  test("a node's children say which item each ran, whatever the filter leaves of the page", async () => {
    let asked: Omit<ListWorkflowRunsInput, "projectId"> | undefined
    const app = createTestApp({
      async list(input) {
        asked = input
        return {
          runs: [2, 49].map((itemIndex) => ({
            id: `run-parent:workflow:0:${itemIndex}`,
            projectId: "my-app",
            executionId: `exec-${itemIndex}`,
            workflowId: workflow.id,
            status: "failed" as const,
            input: {},
            requesterGroupIds: [],
            startedAt: new Date("2026-05-08T10:00:00.000Z"),
            finishedAt: new Date("2026-05-08T10:00:01.000Z"),
            error: FAILURE,
            attempt: 1,
            parentRunId: "run-parent",
            parentNodeRunId: "run-parent:node:0",
            itemIndex,
          })),
          hasMore: false,
          total: 2,
        }
      },
    })

    const response = await app.handle(
      new Request(
        "http://localhost/api/workflow-runs?parentNodeRunId=run-parent%3Anode%3A0&status=failed"
      )
    )

    expect(response.status).toBe(200)
    expect(asked).toMatchObject({ parentNodeRunId: "run-parent:node:0", statuses: ["failed"] })
    expect(await response.json()).toMatchObject({
      runs: [{ itemIndex: 2 }, { itemIndex: 49 }],
    })
  })
})
