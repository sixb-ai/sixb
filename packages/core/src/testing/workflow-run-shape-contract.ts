import { describe, expect, test } from "bun:test"
import type { RunExecution, Storage, WorkflowRunStorage, WorkflowShape } from "../storage"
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
// In the future, so the leases these claims take are live whatever the clock says.
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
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

function held(token: string, queueLeaseExpiresAt: Date = later): RunExecution {
  return { token, queueLeaseExpiresAt }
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

        const started = await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("first"),
          claimedAt,
          definitionHashes: new Map([["reminder", "hash-v1"]]),
        })
        expect(started).toMatchObject({
          outcome: "started",
          run: { status: "running", definitionHash: "hash-v1" },
        })

        await runs.releaseExecution({
          projectId,
          id: "run",
          executionToken: "first",
          spentAttempt: true,
          releasedAt: claimedAt,
        })

        // A deploy between the two: the claim keeps the shape the run ran on, until it is checked.
        const reclaimed = await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("second"),
          claimedAt,
          definitionHashes: new Map([["reminder", "hash-v2"]]),
        })
        expect(reclaimed).toMatchObject({ outcome: "resumed", run: { definitionHash: "hash-v1" } })

        await expect(
          runs.recordDefinition({
            projectId,
            id: "run",
            executionToken: "first",
            definitionHash: "hash-v2",
          })
        ).rejects.toThrow("no longer current")
        await expect(
          runs.recordDefinition({
            projectId,
            id: "run",
            executionToken: "second",
            definitionHash: "hash-v2",
          })
        ).resolves.toMatchObject({ definitionHash: "hash-v2" })
        await expect(runs.getById({ projectId, id: "run" })).resolves.toMatchObject({
          definitionHash: "hash-v2",
        })
      })
    })

    test("a claim without hashes records none and keeps the one the run has", async () => {
      await withRuns(async (runs, queue) => {
        await queue("unrecorded")
        await queue("recorded")

        const unrecorded = await runs.startOrReclaim({
          projectId,
          id: "unrecorded",
          execution: held("first"),
          claimedAt,
        })
        expect(unrecorded.run.definitionHash).toBeUndefined()

        await runs.startOrReclaim({
          projectId,
          id: "recorded",
          execution: held("first"),
          claimedAt,
          definitionHashes: new Map([["reminder", "hash-v1"]]),
        })
        await runs.releaseExecution({
          projectId,
          id: "recorded",
          executionToken: "first",
          spentAttempt: true,
          releasedAt: claimedAt,
        })
        const reclaimed = await runs.startOrReclaim({
          projectId,
          id: "recorded",
          execution: held("second"),
          claimedAt,
        })
        expect(reclaimed.run.definitionHash).toBe("hash-v1")
      })
    })

    test("a run of a workflow the claimer doesn't know is left as it is", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        const queued = await runs.getById({ projectId, id: "run" })

        // Another workflow is known: this run's isn't, as in a rolling deploy that adds `reminder`.
        const claim = await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("old-worker"),
          claimedAt,
          definitionHashes: new Map([["triage", "hash-triage"]]),
        })

        expect(claim.outcome).toBe("unknown")
        expect(claim.run).toMatchObject({ status: "queued", attempt: 0 })
        await expect(runs.getById({ projectId, id: "run" })).resolves.toEqual(queued)

        // The newer worker takes it, as if nothing had asked before.
        await expect(
          runs.startOrReclaim({
            projectId,
            id: "run",
            execution: held("new-worker"),
            claimedAt,
            definitionHashes: new Map([["reminder", "hash-v1"]]),
          })
        ).resolves.toMatchObject({ outcome: "started", run: { attempt: 1 } })
      })
    })

    test("a held or finished run of an unknown workflow is held or settled, as any run", async () => {
      await withRuns(async (runs, queue) => {
        await queue("held")
        await queue("finished")
        const known = new Map([["reminder", "hash-v1"]])
        const unknown = new Map([["triage", "hash-triage"]])

        await runs.startOrReclaim({
          projectId,
          id: "held",
          execution: held("first"),
          claimedAt,
          definitionHashes: known,
        })
        await expect(
          runs.startOrReclaim({
            projectId,
            id: "held",
            execution: held("second"),
            claimedAt,
            definitionHashes: unknown,
          })
        ).resolves.toMatchObject({ outcome: "held" })

        await runs.finish({ projectId, id: "finished", status: "cancelled" })
        await expect(
          runs.startOrReclaim({
            projectId,
            id: "finished",
            execution: held("second"),
            claimedAt,
            definitionHashes: unknown,
          })
        ).resolves.toMatchObject({ outcome: "settled" })
      })
    })

    test("a resume records the shape it was checked against, and keeps the run's without one", async () => {
      await withRuns(async (runs, queue) => {
        await queue("run")
        await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("first"),
          claimedAt,
          definitionHashes: new Map([["reminder", "hash-v1"]]),
        })

        await parkOnNewNode(runs, "run", 0, "first")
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
        const claim = await runs.startOrReclaim({
          projectId,
          id: "run",
          execution: held("first"),
          claimedAt,
        })
        expect(claim.run.currentNodeIndex).toBeUndefined()

        await startNode(runs, "run", 0, "first")
        await parkOnNewNode(runs, "run", 1, "first")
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
