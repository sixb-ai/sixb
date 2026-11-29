import { isDeepStrictEqual } from "node:util"
import type { WorkflowDefinition } from "@sixb/core"
import type { WorkflowIOSnapshot } from "@sixb/core/internal/workflows"
import type {
  SixbFailure,
  WorkflowInterventionRecord,
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import type { WorkflowPark } from "./execution/park"
import type { WorkflowNodeLifecycleContext, WorkflowRunObserver } from "./types"

export const noopWorkflowRunObserver: WorkflowRunObserver = {
  onRunStarted: async () => undefined,
  onNodeStarted: async () => undefined,
  onRunWaiting: async () => undefined,
  onNodeWaiting: async () => undefined,
  onInterventionRequested: async () => undefined,
  onNodeSkipped: async () => undefined,
  onNodeFinished: async () => undefined,
  onRunFinished: async () => undefined,
}

export class WorkflowRunRecorder {
  private readonly nodeRuns: WorkflowNodeRunRecord[]
  private activeNodeRunId: string | null = null
  private recoveredNodeConsumed = false
  private restartConsumed = false
  private started: boolean
  private finished = false

  constructor(
    private readonly dependencies: {
      readonly projectId: string
      readonly workflow: WorkflowDefinition
      readonly runId: string
      readonly workflowRuns: WorkflowRunStorage
      readonly observer: WorkflowRunObserver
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

  async announceStarted(run: WorkflowRunRecord): Promise<void> {
    await this.notify(() => this.dependencies.observer.onRunStarted(run))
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
      const node = await this.dependencies.workflowRuns.nodes.restart({
        projectId: this.dependencies.projectId,
        id: restart.id,
        input: params.input,
        executionToken: this.dependencies.execution?.token,
      })
      this.restartConsumed = true
      this.activeNodeRunId = node.id
      await this.notify(() => this.dependencies.observer.onNodeStarted(node, this.nodeContext()))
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
    const node = await this.dependencies.workflowRuns.nodes.start({
      projectId: this.dependencies.projectId,
      id: nodeRunId,
      workflowRunId: this.dependencies.runId,
      workflowId: this.dependencies.workflow.id,
      nodeIndex: params.nodeIndex,
      nodeType: params.nodeType,
      nodeId: params.nodeId,
      nodeKey: params.nodeKey,
      input: params.input,
      executionToken: this.dependencies.execution?.token,
    })
    this.activeNodeRunId = node.id
    await this.notify(() => this.dependencies.observer.onNodeStarted(node, this.nodeContext()))
    return node
  }

  /** Records a node whose condition was false: one write, the node already finished. */
  async skipNode(params: {
    readonly nodeIndex: number
    readonly nodeType: WorkflowNodeRunRecord["nodeType"]
    readonly nodeId: string
    readonly nodeKey: string
  }): Promise<WorkflowNodeRunRecord> {
    const node = await this.dependencies.workflowRuns.nodes.start({
      projectId: this.dependencies.projectId,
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
    })

    this.nodeRuns.push(node)
    await this.notify(async () => {
      await this.dependencies.observer.onNodeSkipped?.(node, this.nodeContext())
    })
    return node
  }

  /** Announces a park: the node, then the run, waiting for the same reason. */
  async recordParkedNode(park: WorkflowPark<unknown>): Promise<void> {
    const waiting = {
      waitingAt: park.waitingAt,
      reason: park.reason,
      ...(park.run.wait?.wakeAt ? { wakeAt: park.run.wait.wakeAt } : {}),
    }

    this.nodeRuns.push(park.node)
    if (this.activeNodeRunId === park.node.id) this.activeNodeRunId = null

    await this.notify(async () => {
      await this.dependencies.observer.onNodeWaiting?.(park.node, {
        ...this.nodeContext(),
        ...waiting,
      })
    })
    await this.notify(async () => {
      await this.dependencies.observer.onRunWaiting?.(park.run, waiting)
    })
  }

  async finishNodeSucceeded(params: {
    readonly nodeRunId: string
    readonly output?: WorkflowIOSnapshot
  }): Promise<WorkflowNodeRunRecord> {
    const node = await this.dependencies.workflowRuns.nodes.finish({
      projectId: this.dependencies.projectId,
      id: params.nodeRunId,
      status: "succeeded",
      output: params.output,
      executionToken: this.dependencies.execution?.token,
    })
    await this.recordFinishedNode(node)
    return node
  }

  /** Announces a node a write elsewhere finished: a review or a sleep, as the run resumed. */
  async recordFinishedNode(node: WorkflowNodeRunRecord): Promise<void> {
    this.nodeRuns.push(node)
    this.activeNodeRunId = null
    await this.notify(() => this.dependencies.observer.onNodeFinished(node, this.nodeContext()))
  }

  async finishActiveNodeAfterError(params: {
    readonly status: "failed" | "cancelled"
    readonly error: SixbFailure<WorkflowRunFailureCode>
  }): Promise<void> {
    if (!this.activeNodeRunId) {
      return
    }

    const node = await this.dependencies.workflowRuns.nodes
      .finish({
        projectId: this.dependencies.projectId,
        id: this.activeNodeRunId,
        status: params.status,
        error: params.error,
        executionToken: this.dependencies.execution?.token,
      })
      .catch(() => null)

    if (!node) {
      return
    }

    this.nodeRuns.push(node)
    this.activeNodeRunId = null
    await this.notify(() => this.dependencies.observer.onNodeFinished(node, this.nodeContext()))
  }

  async finishRunSucceeded(output: WorkflowIOSnapshot): Promise<WorkflowRunRecord> {
    const run = await this.dependencies.workflowRuns.finish({
      projectId: this.dependencies.projectId,
      id: this.dependencies.runId,
      status: "succeeded",
      output,
      executionToken: this.dependencies.execution?.token,
    })
    this.finished = true
    await this.notify(() => this.dependencies.observer.onRunFinished(run))
    return run
  }

  async recordInterventionRequested(intervention: WorkflowInterventionRecord): Promise<void> {
    await this.notify(async () => {
      await this.dependencies.observer.onInterventionRequested?.(intervention)
    })
  }

  async finishRunAfterError(params: {
    readonly status: "failed" | "cancelled"
    readonly error: SixbFailure<WorkflowRunFailureCode>
    readonly onTransition?: (run: WorkflowRunRecord) => void
  }): Promise<WorkflowRunRecord> {
    const run = await this.dependencies.workflowRuns.finish({
      projectId: this.dependencies.projectId,
      id: this.dependencies.runId,
      status: params.status,
      error: params.error,
      executionToken: this.dependencies.execution?.token,
    })
    this.finished = true
    params.onTransition?.(run)
    await this.notify(() => this.dependencies.observer.onRunFinished(run))
    return run
  }

  nodeRunIdFor(nodeIndex: number): string {
    return `${this.dependencies.runId}:node:${nodeIndex}`
  }

  private nodeContext(): WorkflowNodeLifecycleContext {
    return {
      totalNodes: this.dependencies.workflow.nodes.length,
    }
  }

  private async notify(fn: () => Promise<void>): Promise<void> {
    try {
      await fn()
    } catch (error) {
      // Lost event batches are reported by the observer itself. Anything reaching here is a broken
      // invariant in a custom observer, not a delivery failure.
      console.error("[SixbWorkflowWorker] Workflow lifecycle observer failed:", error)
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
