import { describe, expect, test } from "bun:test"
import type {
  RunExecution,
  Storage,
  TakenRun,
  WorkflowRunRecord,
  WorkflowRunStorage,
  WorkflowShape,
} from "../storage"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkflowRunShapeContractStorage = Pick<Storage, "executions" | "workflowRuns">

export interface WorkflowRunShapeContractSuiteOptions<
  TStorage extends WorkflowRunShapeContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "workflow-shape-contract"
// In the future, so the leases these resumes take are live whatever the clock says.
const later = new Date("2100-06-01T12:10:00.000Z")
const registeredAt = new Date("2026-06-01T12:00:00.000Z")

const reminderV1: WorkflowShape = {
  id: "reminder",
  input: { thread: { type: "objectRef", objectTypeId: "EmailThread" } },
  triggers: [],
  nodes: [
    {
      type: "agent",
      id: "draft",
      key: "draft",
      input: {},
      output: { body: "string" },
      instructions: "Draft the reminder.",
      groups: [],
      tools: [],
      skills: [],
    },
  ],
}

const reminderV2: WorkflowShape = {
  ...reminderV1,
  nodes: [
    ...reminderV1.nodes,
    { type: "action", id: "send", key: "send", action: { kind: "action", id: "send" } },
  ],
}

function held(token: string, leaseExpiresAt: Date = later): RunExecution {
  return { token, leaseExpiresAt }
}

/** The next run a worker that defines these workflows claims, if any. */
function claim(runs: WorkflowRunStorage, definitionHashes: ReadonlyMap<string, string>) {
  return runs.claimNext({ projectId, definitionHashes })
}

/** The token a claim took its run under. */
function tokenOf(taken: TakenRun<WorkflowRunRecord> | null): string {
  const token = taken?.run.execution?.token
  if (!token) throw new Error("[Test] The claim took no run.")
  return token
}

function startNode(runs: WorkflowRunStorage, runId: string, nodeIndex: number, token: string) {
  return runs.nodes.start({
    projectId,
    id: `${runId}:node:${nodeIndex}`,
    workflowRunId: runId,
    workflowId: "reminder",
    nodeIndex,
    nodeType: "agent",
    nodeId: `draft-${nodeIndex}`,
    nodeKey: `draft${nodeIndex}`,
    input: {},
    executionToken: token,
  })
}

/** Starts node `nodeIndex` and parks the run on it, as an agent step does. */
async function parkOnNewNode(
  runs: WorkflowRunStorage,
  runId: string,
  nodeIndex: number,
  token: string
): Promise<void> {
  await startNode(runs, runId, nodeIndex, token)
  await runs.park({
    projectId,
    id: runId,
    nodeRunId: `${runId}:node:${nodeIndex}`,
    reason: "agent",
    executionToken: token,
  })
}

/**
 * What a store keeps of a workflow's shapes: each one registered once, by hash, and on each run the
 * hash of the shape it last ran on and the node it is at. A claim takes no run of a workflow the
 * claimer doesn't know.
 */
export function runWorkflowRunShapeContractSuite<TStorage extends WorkflowRunShapeContractStorage>(
  label: string,
  options: WorkflowRunShapeContractSuiteOptions<TStorage>
): void {
  const withRuns = async (
    body: (runs: WorkflowRunStorage, queue: (id: string) => Promise<void>) => Promise<void>
  ): Promise<void> => {
    const storage = await options.createStorage()
    const runs = storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured for this suite.")

    const queue = async (id: string) => {
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId: "reminder",
        runId: id,
      })
      await runs.queue({ id, projectId, executionId, workflowId: "reminder", input: {} })
    }

    try {
      await body(runs, queue)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("registers each shape once, moves its last registration, and reads it back by hash", async () => {
      await withRuns(async (runs) => {
        await runs.definitions.register({
          projectId,
          definitions: [
            { workflowId: "reminder", hash: "hash-v1", shape: reminderV1 },
            { workflowId: "reminder", hash: "hash-v2", shape: reminderV2 },
          ],
          registeredAt,
        })

        // A worker of the same release starts later: the shape stays, its last registration moves.
        // Removal proof: leave `last_registered_at` as it is on conflict; it stays `registeredAt`.
        await runs.definitions.register({
          projectId,
          definitions: [{ workflowId: "reminder", hash: "hash-v1", shape: reminderV2 }],
          registeredAt: later,
        })
        // One that started before it, registering only now, never moves it back.
        await runs.definitions.register({
          projectId,
          definitions: [{ workflowId: "reminder", hash: "hash-v1", shape: reminderV1 }],
          registeredAt,
        })
        await runs.definitions.register({ projectId, definitions: [] })

        await expect(runs.definitions.get({ projectId, hash: "hash-v1" })).resolves.toEqual({
          projectId,
          hash: "hash-v1",
          workflowId: "reminder",
          shape: reminderV1,
          registeredAt,
          lastRegisteredAt: later,
        })
        await expect(runs.definitions.get({ projectId, hash: "hash-v2" })).resolves.toMatchObject({
          shape: reminderV2,
        })
        await expect(runs.definitions.get({ projectId, hash: "missing" })).resolves.toBeNull()
        await expect(
          runs.definitions.get({ projectId: "another-project", hash: "hash-v1" })
        ).resolves.toBeNull()
      })
    })

    test("a run records its shape when it starts; one taken back records it once checked", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")

        const started = await claim(runs, new Map([["reminder", "hash-v1"]]))
        expect(started).toMatchObject({
          outcome: "started",
          run: { id: "run", status: "running", definitionHash: "hash-v1" },
        })
        const first = tokenOf(started)

        await runs.handBack({ projectId, id: "run", executionToken: first, spentAttempt: true })

        // A deploy between the two: the claim keeps the shape the run ran on, until it is checked.
        const reclaimed = await claim(runs, new Map([["reminder", "hash-v2"]]))
        expect(reclaimed).toMatchObject({ outcome: "resumed", run: { definitionHash: "hash-v1" } })
        const second = tokenOf(reclaimed)

        await expect(
          runs.recordDefinition({
            projectId,
            id: "run",
            executionToken: first,
            definitionHash: "hash-v2",
          })
        ).rejects.toThrow("no longer current")
        await expect(
          runs.recordDefinition({
            projectId,
            id: "run",
            executionToken: second,
            definitionHash: "hash-v2",
          })
        ).resolves.toMatchObject({ definitionHash: "hash-v2" })
        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          definitionHash: "hash-v2",
        })
      })
    })

    test("a run of a workflow the claimer doesn't know is left as it is", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        const queued = await runs.getById({ projectId, id: "run" })

        // Another workflow is known: this run's isn't, as in a rolling deploy that adds `reminder`.
        expect(await claim(runs, new Map([["triage", "hash-triage"]]))).toBeNull()
        await expect(runs.getById({ projectId, id: "run" })).resolves.toEqual(queued)

        // The newer worker takes it, as if nothing had asked before.
        await expect(claim(runs, new Map([["reminder", "hash-v1"]]))).resolves.toMatchObject({
          outcome: "started",
          run: { id: "run", attempt: 1 },
        })
      })
    })

    test("a claimer that doesn't know a workflow takes none of its runs, held or handed back", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        const known = new Map([["reminder", "hash-v1"]])
        const unknown = new Map([["triage", "hash-triage"]])

        const first = tokenOf(await claim(runs, known))
        expect(await claim(runs, unknown)).toBeNull()

        await runs.handBack({ projectId, id: "run", executionToken: first, spentAttempt: true })
        expect(await claim(runs, unknown)).toBeNull()
        await expect(claim(runs, known)).resolves.toMatchObject({
          outcome: "resumed",
          run: { id: "run" },
        })
      })
    })

    test("a resume records the shape it was checked against, and keeps the run's without one", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        const first = tokenOf(await claim(runs, new Map([["reminder", "hash-v1"]])))

        await parkOnNewNode(runs, "run", 0, first)
        await runs.resume({ projectId, id: "run", execution: held("second") })
        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          status: "running",
          definitionHash: "hash-v1",
        })

        await parkOnNewNode(runs, "run", 1, "second")
        const resumed = await runs.resume({
          projectId,
          id: "run",
          execution: held("third"),
          definitionHash: "hash-v2",
        })
        expect(resumed).toMatchObject({ outcome: "resumed", run: { definitionHash: "hash-v2" } })
      })
    })

    test("a run's current node is the last one it started", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        const claimed = await claim(runs, new Map([["reminder", "hash-v1"]]))
        expect(claimed?.run.currentNodeIndex).toBeUndefined()
        const first = tokenOf(claimed)

        await startNode(runs, "run", 0, first)
        await parkOnNewNode(runs, "run", 1, first)
        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          status: "waiting",
          currentNodeIndex: 1,
        })

        // A node that can't start moves nothing.
        await runs.resume({ projectId, id: "run", execution: held("second") })
        await expect(
          runs.nodes.start({
            projectId,
            id: "run:node:1",
            workflowRunId: "run",
            workflowId: "reminder",
            nodeIndex: 5,
            nodeType: "agent",
            nodeId: "draft-1",
            nodeKey: "draft1",
            input: {},
            executionToken: "second",
          })
        ).rejects.toThrow("already exists")
        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          currentNodeIndex: 1,
        })
      })
    })
  })
}
