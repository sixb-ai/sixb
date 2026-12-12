import type { SixbBranch } from "../../branch-mode/mode"
import { branchRefusals } from "../../branch-mode/refusals"
import { type ConnectorRuntime, productionConnectorOf } from "../../connectors/execution"
import { withFailureMessage } from "../../errors/failure-message"
import { createSixbError } from "../../errors/internal"
import type { JsonValue } from "../../json"
import { assertJsonValue, cloneJsonValue } from "../../json"
import type { ActionRunSimulation } from "../../storage"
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
 * irreversible boundary. On a branch the writeback runs only when its request asks for it
 * (`simulate: false`), through production's connectors. Otherwise the request's reply or its
 * `.simulate()` answers in its place, and the run goes on as from a succeeded one, so that what
 * follows behaves as in production.
 */
export async function runWritebackPhase(input: WritebackPhaseInput): Promise<void> {
  const handler = input.action.phases.writeback as RuntimePhaseHandler | undefined
  if (!handler) return

  const { state } = input
  const ids = { actionId: input.action.id, runId: state.run.id }
  const branch = input.runtime.branch
  state.enter("writeback")

  const requested = state.run.simulate
  const real = !branch || requested === false

  let result: JsonValue
  try {
    const reply = !branch
      ? await callWriteback(input, handler, input.runtime.sixb.connector)
      : requested === false
        ? await callWriteback(input, handler, productionConnector(input, branch))
        : requested
          ? answerAsRequested(requested, ids)
          : await simulateWriteback(input)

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
    real
      ? { status: "succeeded", completedAt, result }
      : { status: "simulated", source: requested ? "request" : "declared", completedAt, result }
  )
}

function callWriteback(
  input: WritebackPhaseInput,
  handler: RuntimePhaseHandler,
  connector: ConnectorRuntime
): unknown {
  // Reads are side-effect-free, so the writeback phase can safely enrich its external payload
  // before the edit batch exists. Object, link-scope, and returned query/list rows share the edits
  // phase's recorder and are fenced by the same CAS. Query membership and telemetry history remain
  // call-level snapshots.
  return handler({
    ...phaseContext(input),
    sixb: { ...toActionRuntimeFacade(input.runtime), connector },
  })
}

/**
 * The connectors a writeback its request runs for real reaches on a branch: production's, which
 * the branch refuses everything else. Its requester opens only what they open in production.
 */
function productionConnector(input: WritebackPhaseInput, branch: SixbBranch): ConnectorRuntime {
  const connector = productionConnectorOf(input.runtime.sixb.connector)
  if (!connector) throw branchRefusals.productionConnectors(branch, input.action.id)
  return connector
}

/**
 * The writeback as its request decided it: the reply to use, or the failure to fail with. The
 * failure is a writeback's own, so the run ends as a failed writeback does, and its message is the
 * requester's: it is the run's request, which whoever reads the run reads already.
 */
function answerAsRequested(
  requested: Exclude<ActionRunSimulation, false>,
  ids: { readonly actionId: string; readonly runId: string }
): unknown {
  if (requested.fail === undefined) return requested.writeback

  const message = `Simulated writeback failure: ${requested.fail}`
  throw withFailureMessage(
    createSixbError("action.phase_failed", message, { details: { ...ids, phase: "writeback" } }),
    message
  )
}

/**
 * A branch reaches no outside system, and the writeback is the Action's call to one: its
 * `.simulate()` answers in its place. Without one the writeback returns nothing, which the
 * builder's types guarantee (edits that read a reply need `.simulate()`), so the branch answers
 * with no reply, as production gets from it.
 */
function simulateWriteback(input: WritebackPhaseInput): unknown {
  const simulate = input.action.phases.simulate as RuntimePhaseHandler | undefined
  if (!simulate) return undefined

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
