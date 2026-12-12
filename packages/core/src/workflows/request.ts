import { updatableArtifactIds } from "../artifacts/execution"
import { assertAuthorized } from "../authorization"
import { resolveExecutionScopeAuthorization } from "../execution/authorization"
import {
  createPrimitiveExecutionRecord,
  ensureExecutionRecord,
  executionRecordInputFromRuntime,
} from "../execution/durable"
import type { ExecutionContext } from "../execution/types"
import { assertValidFileRefs } from "../ontology/validation"
import type { SixbRuntimeContext } from "../runtime/types"
import type { WorkflowRunSimulation } from "../storage"
import { dispatchWorkflowRun } from "./run-dispatch"
import { admitWorkflowSimulation } from "./simulation"
import { snapshotWorkflowInput } from "./snapshot"
import type { WorkflowDefinition, WorkflowIOSnapshot, WorkflowRunSource } from "./types"

export interface WorkflowRunRequestOptions {
  readonly input?: Readonly<Record<string, unknown>>
  readonly runId?: string
  /**
   * On a branch, what the writebacks of the actions its steps request do instead of each action's
   * `.simulate()`, by step key. Production refuses it.
   */
  readonly simulate?: WorkflowRunSimulation
  readonly source?: WorkflowRunSource
}

export interface RequestWorkflowRunInput extends WorkflowRunRequestOptions {
  readonly workflowId: string
}

export interface WorkflowRunRequestResult {
  readonly workflowId: string
  readonly runId: string
  readonly queuedAt: string
  readonly jobId?: string
  /**
   * `false` when a deterministic `runId` already existed for the same workflow, so no second
   * queue job was enqueued, or when the request joined a run of its concurrency key that had not
   * started (`.concurrency({ join: true })`): `runId` is then that run's.
   */
  readonly created: boolean
}

/**
 * Validate, snapshot, persist, queue, and announce a workflow run request.
 *
 * Operates on an already-resolved workflow definition and the shared runtime
 * context, so it stays decoupled from how workflows are registered or looked up.
 */
export async function requestWorkflowRun(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  workflow: WorkflowDefinition,
  options: WorkflowRunRequestOptions = {}
): Promise<WorkflowRunRequestResult> {
  const simulate = admitWorkflowRequest(runtime, execution, workflow, options)
  return dispatchWorkflowRun({
    errorReporterHost: runtime,
    projectId: runtime.projectId,
    workflow,
    valueTypesById: runtime.ontology.getValueTypesById(),
    storage: runtime.storage,
    queue: runtime.queues.workflows,
    events: runtime.events,
    runId: options.runId,
    input: options.input,
    ...(simulate === undefined ? {} : { simulate }),
    source: options.source,
    updatableArtifacts: (artifactIds) => updatableArtifactIds(runtime, artifactIds),
    createExecution: async (executionId, runId) => {
      const caller = await ensureExecutionRecord(
        runtime.storage.executions,
        executionRecordInputFromRuntime({
          execution,
          runtimeAuthorization: runtime.runtimeAuthorization,
        })
      )
      return createPrimitiveExecutionRecord({
        id: executionId,
        primitive: { kind: "workflow", id: workflow.id, runId },
        origin: { type: "execution", parent: caller },
      })
    },
  })
}

/** A workflow start as it would run: authorized, with its input as the run would snapshot it. */
export interface PreparedWorkflowRequest {
  readonly workflowId: string
  readonly input: WorkflowIOSnapshot
  /** What the request decided for its steps' writebacks on a branch, when it decided. */
  readonly simulate?: WorkflowRunSimulation
}

/**
 * Admit a workflow start without starting it: the checks `requestWorkflowRun` applies, and the
 * input snapshot the run would store. The agent API gateway prepares the starts it holds for
 * approval.
 */
export function prepareWorkflowRequest(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  workflow: WorkflowDefinition,
  request: Pick<WorkflowRunRequestOptions, "input" | "simulate"> = {}
): PreparedWorkflowRequest {
  const simulate = admitWorkflowRequest(runtime, execution, workflow, request)
  return {
    workflowId: workflow.id,
    input: snapshotWorkflowInput({
      workflow,
      value: request.input ?? {},
      valueTypesById: runtime.ontology.getValueTypesById(),
    }),
    ...(simulate === undefined ? {} : { simulate }),
  }
}

function admitWorkflowRequest(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  workflow: WorkflowDefinition,
  request: Pick<WorkflowRunRequestOptions, "input" | "simulate">
): WorkflowRunSimulation | undefined {
  resolveExecutionScopeAuthorization(runtime.projectId, {
    execution,
    authorization: runtime.runtimeAuthorization,
  })
  assertAuthorized(runtime, { kind: "workflow.run", workflowId: workflow.id })
  // Only caller input: automatic runs carry stored data, which may predate the rule.
  assertValidFileRefs(request.input, `Workflow "${workflow.id}" input`)

  return admitWorkflowSimulation(runtime.branch, workflow, request.simulate)
}
