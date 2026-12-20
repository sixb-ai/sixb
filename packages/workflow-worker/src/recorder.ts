import { isDeepStrictEqual } from "node:util"
import type { EventDraft, WorkflowDefinition } from "@sixb/core"
import { writeWithEvents } from "@sixb/core/internal/events"
import type { WorkflowIOSnapshot } from "@sixb/core/internal/workflows"
import {
  endWorkflowRunChildren,
  workflowNodeFinishedEvent,
  workflowNodeSkippedEvent,
  workflowNodeStartedEvent,
  workflowRunFinishedEvent,
} from "@sixb/core/internal/workflows"
import type {
  SixbFailure,
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { isStorageSerializationFailure } from "@sixb/core/storage"
import type { WorkflowPark } from "./execution/park"
import { requireRuns } from "./run-writes"
import type { WorkflowWorkerContext } from "./types"

export class WorkflowRunRecorder {
  private readonly nodeRuns: WorkflowNodeRunRecord[]
  private activeNodeRunId: string | null = null
  private recoveredNodeConsumed = false
  private restartConsumed = false
  private started: boolean
  private finished = false

  constructor(
    private readonly dependencies: {
      readonly runtime: WorkflowWorkerContext
      readonly workflow: WorkflowDefinition
      readonly runId: string
      readonly initialCompletedNodes?: readonly WorkflowNodeRunRecord[]
      readonly initialRunningNode?: WorkflowNodeRunRecord
      /** The failed node a retry of the run restarts, which runs again on its next attempt. */
      readonly initialRestartNode?: WorkflowNodeRunRecord
      readonly alreadyStarted?: boolean
      readonly execution?: WorkflowRunExecution
    }
  ) {
    this.nodeRuns = [...(dependencies.initialCompletedNodes ?? [])]
    this.started = dependencies.alreadyStarted ?? false
  }

  get hasStarted(): boolean {
    return this.started
  }

  get hasFinished(): boolean {
    return this.finished
  }

  get activeNodeId(): string | null {
    return this.activeNodeRunId
  }

  get completedNodes(): readonly WorkflowNodeRunRecord[] {
    return [...this.nodeRuns]
  }

  /**
   * The node a recovered run left running at this index, or the one a retry restarts there, until
   * the run picks it up again: it passed its condition already.
   */
  recoveredNodeAt(nodeIndex: number): WorkflowNodeRunRecord | undefined {
    const restart = this.dependencies.initialRestartNode
    if (restart && !this.restartConsumed && restart.nodeIndex === nodeIndex) return restart

    const recovered = this.dependencies.initialRunningNode
    if (!recovered || this.recoveredNodeConsumed || recovered.nodeIndex !== nodeIndex)
      return undefined

    return recovered
  }

  async startNode(params: {
    readonly nodeIndex: number
    readonly nodeType: WorkflowNodeRunRecord["nodeType"]
    readonly nodeId: string
    readonly nodeKey: string
    readonly input: WorkflowIOSnapshot
  }): Promise<WorkflowNodeRunRecord> {
    const nodeRunId = this.nodeRunIdFor(params.nodeIndex)

    // A retry restarts the node that failed, on its next attempt, with the input it starts from.
    const restart = this.dependencies.initialRestartNode
    if (restart && !this.restartConsumed && restart.nodeIndex === params.nodeIndex) {
      const node = await this.write(
        (runs) =>
          runs.nodes.restart({
            projectId: this.dependencies.runtime.projectId,
            id: restart.id,
            input: params.input,
            executionToken: this.dependencies.execution?.token,
          }),
        (started) => [workflowNodeStartedEvent(started, this.totalNodes)]
      )
      this.restartConsumed = true
      this.activeNodeRunId = node.id
      return node
    }

    const recovered = this.dependencies.initialRunningNode
    if (recovered && !this.recoveredNodeConsumed) {
      assertRecoveredNodeMatches({
        recovered,
        expected: {
          id: nodeRunId,
          workflowRunId: this.dependencies.runId,
          workflowId: this.dependencies.workflow.id,
          nodeIndex: params.nodeIndex,
          nodeType: params.nodeType,
          nodeId: params.nodeId,
          nodeKey: params.nodeKey,
          input: params.input,
        },
      })
      this.recoveredNodeConsumed = true
      this.activeNodeRunId = recovered.id
      return recovered
    }

    const node = await this.write(
      (runs) =>
        runs.nodes.start({
          projectId: this.dependencies.runtime.projectId,
          id: nodeRunId,
          workflowRunId: this.dependencies.runId,
          workflowId: this.dependencies.workflow.id,
          nodeIndex: params.nodeIndex,
          nodeType: params.nodeType,
          nodeId: params.nodeId,
          nodeKey: params.nodeKey,
          input: params.input,
          executionToken: this.dependencies.execution?.token,
        }),
      (started) => [workflowNodeStartedEvent(started, this.totalNodes)]
    )
    this.activeNodeRunId = node.id
    return node
  }

  /** Records a node whose condition was false: one write, the node already finished. */
  async skipNode(params: {
    readonly nodeIndex: number
    readonly nodeType: WorkflowNodeRunRecord["nodeType"]
    readonly nodeId: string
    readonly nodeKey: string
  }): Promise<WorkflowNodeRunRecord> {
    const node = await this.write(
      (runs) =>
        runs.nodes.start({
          projectId: this.dependencies.runtime.projectId,
          id: this.nodeRunIdFor(params.nodeIndex),
          workflowRunId: this.dependencies.runId,
          workflowId: this.dependencies.workflow.id,
          nodeIndex: params.nodeIndex,
          nodeType: params.nodeType,
          nodeId: params.nodeId,
          nodeKey: params.nodeKey,
          input: {},
          status: "skipped",
          executionToken: this.dependencies.execution?.token,
        }),
      (skipped) => [workflowNodeSkippedEvent(skipped, this.totalNodes)]
    )

    this.nodeRuns.push(node)
    return node
  }

  /** A node its park left waiting, with the run. */
  recordParkedNode(park: WorkflowPark): void {
    this.nodeRuns.push(park.node)
    if (this.activeNodeRunId === park.node.id) this.activeNodeRunId = null
  }

  async finishNodeSucceeded(params: {
    readonly nodeRunId: string
    readonly output?: WorkflowIOSnapshot
  }): Promise<WorkflowNodeRunRecord> {
    const node = await this.write(
      (runs) =>
        runs.nodes.finish({
          projectId: this.dependencies.runtime.projectId,
          id: params.nodeRunId,
          status: "succeeded",
          output: params.output,
          executionToken: this.dependencies.execution?.token,
        }),
      (finished) => [workflowNodeFinishedEvent(finished, this.totalNodes)]
    )
    this.recordFinishedNode(node)
    return node
  }

  /** A node that finished, here or in a write elsewhere: a sleep, as the run resumed. */
  recordFinishedNode(node: WorkflowNodeRunRecord): void {
    this.nodeRuns.push(node)
    this.activeNodeRunId = null
  }

  async finishActiveNodeAfterError(params: {
    readonly status: "failed" | "cancelled"
    readonly error: SixbFailure<WorkflowRunFailureCode>
  }): Promise<void> {
    const { activeNodeRunId } = this
    if (!activeNodeRunId) return

    const node = await this.write(
      (runs) =>
        runs.nodes.finish({
          projectId: this.dependencies.runtime.projectId,
          id: activeNodeRunId,
          status: params.status,
          error: params.error,
          executionToken: this.dependencies.execution?.token,
        }),
      (finished) => [workflowNodeFinishedEvent(finished, this.totalNodes)]
    ).catch(() => null)

    if (node) this.recordFinishedNode(node)
  }

  async finishRunSucceeded(output: WorkflowIOSnapshot): Promise<WorkflowRunRecord> {
    return this.finishRun({ status: "succeeded", output })
  }

  async finishRunAfterError(params: {
    readonly status: "failed" | "cancelled"
    readonly error: SixbFailure<WorkflowRunFailureCode>
    readonly onTransition?: (run: WorkflowRunRecord) => void
  }): Promise<WorkflowRunRecord> {
    const run = await this.finishRun({ status: params.status, error: params.error })
    params.onTransition?.(run)

    await endWorkflowRunChildren(this.dependencies.runtime, run)
    return run
  }

  nodeRunIdFor(nodeIndex: number): string {
    return `${this.dependencies.runId}:node:${nodeIndex}`
  }

  private get totalNodes(): number {
    return this.dependencies.workflow.nodes.length
  }

  private async finishRun(
    end:
      | { readonly status: "succeeded"; readonly output: WorkflowIOSnapshot }
      | {
          readonly status: "failed" | "cancelled"
          readonly error: SixbFailure<WorkflowRunFailureCode>
        }
  ): Promise<WorkflowRunRecord> {
    const run = await writeAgainOnConflict(() =>
      this.write(
        (runs) =>
          runs.finish({
            projectId: this.dependencies.runtime.projectId,
            id: this.dependencies.runId,
            executionToken: this.dependencies.execution?.token,
            ...end,
          }),
        (finished) => [workflowRunFinishedEvent(finished)]
      )
    )
    this.finished = true
    return run
  }

  private write<T>(
    write: (runs: WorkflowRunStorage) => Promise<T>,
    events: (written: T) => readonly EventDraft[]
  ): Promise<T> {
    const { projectId, storage, sixb } = this.dependencies.runtime
    const { correlationId } = sixb.execution
    return writeWithEvents(
      { projectId, storage, correlationId },
      (tx) => write(requireRuns(tx)),
      events
    )
  }
}

const FINISH_ATTEMPTS = 3

/**
 * A run must not lose its end to a lock race: a succeeded one would end `failed`, a failed or
 * cancelled one would stay `running` until its lease is reclaimed. A conflict the storage says
 * clears on a fresh attempt, a deadlock's victim for one, writes again. No pause: the next attempt
 * waits on the lock the winner holds.
 */
async function writeAgainOnConflict<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write()
    } catch (error) {
      if (!isStorageSerializationFailure(error) || attempt >= FINISH_ATTEMPTS) throw error
    }
  }
}

function assertRecoveredNodeMatches(input: {
  readonly recovered: WorkflowNodeRunRecord
  readonly expected: Pick<
    WorkflowNodeRunRecord,
    | "id"
    | "workflowRunId"
    | "workflowId"
    | "nodeIndex"
    | "nodeType"
    | "nodeId"
    | "nodeKey"
    | "input"
  >
}): void {
  const { recovered, expected } = input
  if (
    recovered.status !== "running" ||
    recovered.id !== expected.id ||
    recovered.workflowRunId !== expected.workflowRunId ||
    recovered.workflowId !== expected.workflowId ||
    recovered.nodeIndex !== expected.nodeIndex ||
    recovered.nodeType !== expected.nodeType ||
    recovered.nodeId !== expected.nodeId ||
    recovered.nodeKey !== expected.nodeKey ||
    !isDeepStrictEqual(recovered.input, expected.input)
  ) {
    throw new Error(
      `[SixbWorkflowWorker] Running workflow node '${recovered.id}' does not match its recovered definition and input.`
    )
  }
}
