import type { SixbBranch } from "../../branch-mode/mode"
import { branchRefusals } from "../../branch-mode/refusals"
import type { JsonValue } from "../../json"
import { assertJsonValue, cloneJsonValue } from "../../json"
import type { ActionReadRecorder } from "../read-facade"
import { isObjectActionDefinition } from "../validation"
import {
  type BasePhaseContext,
  requireObjectTarget,
  toActionReadFacade,
  toActionRuntimeFacade,
} from "./context"
import { toActionRunFailure, translateActionPhaseError } from "./normalize"
import type { LoadedObjectTarget, PhaseExecutionBase, RuntimePhaseHandler } from "./phase-types"
import { createSimulationTools } from "./simulation"
import type { ActionRunState } from "./state"

type WritebackPhaseInput = PhaseExecutionBase & {
  readonly state: ActionRunState
  readonly baseContext: BasePhaseContext
  readonly objectTarget: LoadedObjectTarget | null
  readonly reads: ActionReadRecorder
}

/**
 * Calls the Action's writeback, when it has one, and keeps how it ended on the run's state.
 *
 * A failed writeback fails the run with the writeback's own failure; a succeeded one is the run's
 * irreversible boundary. On a branch the writeback never runs: its `.simulate()` answers in its
 * place, and the run goes on as from a succeeded one, so that what follows behaves as in
 * production.
 */
export async function runWritebackPhase(input: WritebackPhaseInput): Promise<void> {
  const handler = input.action.phases.writeback as RuntimePhaseHandler | undefined
  if (!handler) return

  const { state } = input
  const ids = { actionId: input.action.id, runId: state.run.id }
  const branch = input.runtime.branch
  state.enter("writeback")

  let result: JsonValue
  try {
    const reply = branch
      ? await simulateWriteback(input, branch)
      : await callWriteback(input, handler)

    result = normalizeWritebackResult(reply)
  } catch (error) {
    const completedAt = new Date()
    const phaseError = translateActionPhaseError(error, "writeback", {
      ...ids,
      signal: input.signal,
    })
    state.recordWriteback({
      status: "failed",
      completedAt,
      error: toActionRunFailure(phaseError, "writeback", { ...ids, at: completedAt }),
    })
    throw error
  }

  const completedAt = new Date()
  state.recordWriteback(
    branch
      ? { status: "simulated", source: "declared", completedAt, result }
      : { status: "succeeded", completedAt, result }
  )
}

function callWriteback(input: WritebackPhaseInput, handler: RuntimePhaseHandler): unknown {
  // Reads are side-effect-free, so the writeback phase can safely enrich its external payload
  // before the edit batch exists. Object, link-scope, and returned query/list rows share the edits
  // phase's recorder and are fenced by the same CAS. Query membership and telemetry history remain
  // call-level snapshots.
  return handler({
    ...phaseContext(input),
    sixb: toActionRuntimeFacade(input.runtime),
  })
}

/**
 * A branch reaches no outside system, and the writeback is the Action's call to one. Its edits
 * depend on the reply, so an Action without `.simulate()` fails here, as a failed writeback.
 */
function simulateWriteback(input: WritebackPhaseInput, branch: SixbBranch): unknown {
  const simulate = input.action.phases.simulate as RuntimePhaseHandler | undefined
  if (!simulate) throw branchRefusals.writeback(branch, input.action.id)

  return simulate({
    ...phaseContext(input),
    simulated: createSimulationTools(input.state.run.id),
  })
}

/** What the writeback and its simulation both get: the run, its reads and, bound, its target. */
function phaseContext(input: WritebackPhaseInput): Record<string, unknown> {
  const context = {
    ...input.baseContext,
    signal: input.signal,
    read: toActionReadFacade(input.runtime, input.reads),
  }
  if (!isObjectActionDefinition(input.action)) return context

  const ids = { actionId: input.action.id, runId: input.state.run.id }
  return { ...context, target: requireObjectTarget(input.objectTarget, ids).snapshot }
}

function normalizeWritebackResult(result: unknown): JsonValue {
  if (result === undefined) {
    return null
  }

  assertJsonValue(result, "Action writeback result")
  return cloneJsonValue(result)
}
