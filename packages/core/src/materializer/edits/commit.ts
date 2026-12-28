import {
  MaterializationConflictError,
  MaterializationValidationError,
  UniqueValueViolationError,
} from "../../materialization/errors"
import type {
  EditCommitResult,
  MaterializationItemError,
  OntologyEditCommit,
  OntologyEditOperation,
  OntologyMaterializationOrigin,
  OntologyOperationOutcome,
} from "../../materialization/model"
import type { RecordActionRunInput, StorageTransaction } from "../../storage"
import type {
  MaterializationPlanHeader,
  MaterializationSession,
  OntologyCommitWrite,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { holdLeftAbsent } from "../effective/load-state"
import { replayCommit, withSerializationRetry } from "../execution/commit-lifecycle"
import { editLocks } from "../execution/commit-locks"
import {
  assertMaterializerRunExecution,
  assertRuntimeMutationExecution,
  assertTrustedPrimitiveMutationExecution,
  ensureMaterializerExecution,
  type MaterializerExecution,
  prepareMaterializerExecution,
} from "../execution/scope"
import type { MaterializerCommand } from "../materializer"
import {
  createActionIdempotencyKey,
  createRuntimeIdempotencyKey,
  createTimedCommitIdentity,
  type TimedCommitIdentity,
} from "../shared/identity"
import { normalizeOntologyEditCommit } from "../shared/normalize"
import { together } from "../shared/together"
import { applyEditPlan } from "./apply-plan"
import { loadReferencedArtifacts } from "./artifact-refs"
import { compileEditExecutionUnits, type EditExecutionUnit } from "./execution-units"
import { leftAbsent, loadEditWorkingState } from "./load-state"
import {
  applyEditOperation,
  type EditUndoJournal,
  type ReferencedValues,
  undoEditJournal,
} from "./operations"
import { assertValuesUnclaimed } from "./unique-values"
import { loadReferencedUsers } from "./user-refs"
import { authorizeVectorIndexingCommit } from "./vector-authority"
import { commitVectorWrites } from "./vectors"
import type { EditWorkingState } from "./working-state"

type NormalizedEditCommit = ReturnType<typeof normalizeOntologyEditCommit>

interface PreparedEditCommit {
  readonly input: NormalizedEditCommit
  readonly identity: TimedCommitIdentity
  readonly origin: OntologyMaterializationOrigin
  readonly execution: MaterializerExecution
  /** Read before the transaction opens; see `user-refs.ts` and `artifact-refs.ts`. */
  readonly references: ReferencedValues
}

export async function commitEdits(
  context: MaterializerContext,
  raw: MaterializerCommand<OntologyEditCommit>
): Promise<EditCommitResult> {
  const command = await prepareEditCommit(context, raw)
  return executeEditCommit(context, command)
}

async function prepareEditCommit(
  context: Pick<MaterializerContext, "projectId" | "clock" | "ontology" | "storage">,
  raw: MaterializerCommand<OntologyEditCommit>
): Promise<PreparedEditCommit> {
  const input = normalizeOntologyEditCommit(raw.input)
  const idempotencyKey = editIdempotencyKey(input)
  const identity = createTimedCommitIdentity({
    projectId: context.projectId,
    idempotencyKey,
    normalizedCallerIntent: editIntent(input),
    now: context.clock(),
  })
  return {
    input,
    identity,
    origin: input.source,
    execution: prepareMaterializerExecution(context.projectId, raw.scope),
    references: {
      users: await loadReferencedUsers(context, input.operations),
      artifacts: await loadReferencedArtifacts(
        context,
        input.operations,
        "unchangeableArtifactIds" in input ? input.unchangeableArtifactIds : undefined
      ),
    },
  }
}

function editIdempotencyKey(input: NormalizedEditCommit): string {
  if (input.source.kind === "action") {
    return createActionIdempotencyKey(input.source.runId)
  }
  return createRuntimeIdempotencyKey(input.source.requestId)
}

/**
 * What a replay of the commit must repeat: its edits, without the run record an Action commit
 * carries. That record is written by the commit that inserts it, and its timestamps differ on
 * every attempt.
 */
function editIntent(input: NormalizedEditCommit): unknown {
  if (!("run" in input)) return input
  const { run: _run, ...intent } = input
  return intent
}

async function validateMutationExecution(
  storage: StorageTransaction,
  projectId: string,
  input: NormalizedEditCommit,
  execution: MaterializerExecution
): Promise<void> {
  if (await authorizeVectorIndexingCommit(storage, projectId, input, execution)) return
  if (input.source.kind !== "action") {
    assertRuntimeMutationExecution(execution)
    return
  }
  assertTrustedPrimitiveMutationExecution(execution, {
    kind: "action",
    id: input.source.actionId,
    runId: input.source.runId,
  })
  const run = requireActionRun(input)
  if (run.projectId !== projectId || run.id !== input.source.runId) {
    throw new MaterializationValidationError(
      `The record carried by Action run '${input.source.runId}' belongs to another run.`
    )
  }
  if (run.actionId !== input.source.actionId) {
    throw new MaterializationConflictError(
      "run-correlation",
      `Action run '${run.id}' does not belong to action '${input.source.actionId}'.`
    )
  }
  if (run.status !== "succeeded" || run.phase !== "commit") {
    throw new MaterializationValidationError(
      `Action run '${run.id}' commits its edits only as a succeeded run in its commit phase.`
    )
  }
  assertMaterializerRunExecution(execution, run.executionId, `Action run '${run.id}'`)
}

/**
 * Insert the run that made these edits, in the commit's transaction: the edits, their events,
 * and the run record land together or not at all. A run already recorded fails the commit, since a
 * run id is recorded once.
 */
async function recordActionRun(
  storage: StorageTransaction,
  input: NormalizedEditCommit
): Promise<void> {
  if (input.source.kind !== "action") return
  if (!storage.actionRuns) {
    throw new MaterializationValidationError(
      "Storage does not provide Action run capabilities required by this commit."
    )
  }
  await storage.actionRuns.record(requireActionRun(input))
}

function requireActionRun(input: NormalizedEditCommit): RecordActionRunInput {
  if (!("run" in input)) {
    throw new MaterializationValidationError("An Action commit must carry its run's record.")
  }
  return input.run
}

async function executeEditCommit(
  context: MaterializerContext,
  command: PreparedEditCommit
): Promise<EditCommitResult> {
  return withSerializationRetry(context, ({ alone }) =>
    context.storage.transaction(
      (storage) => executeEditTransaction(context, storage, command, alone),
      { isolation: "readCommitted" }
    )
  )
}

async function executeEditTransaction(
  context: MaterializerContext,
  storage: MaterializerTransaction,
  command: PreparedEditCommit,
  alone: boolean
): Promise<EditCommitResult> {
  const { input } = command
  await validateMutationExecution(storage, context.projectId, input, command.execution)

  // Sent at once, and run in this order: the replay is read under the locks of its identity.
  const header = editHeader(context, command)
  const [, , replay] = await together([
    ensureMaterializerExecution(storage.executions, command.execution),
    storage.ontology.materializations.lock({
      header,
      ...editLocks(context.ontology, input, header.expected, alone),
    }),
    replayCommit<EditCommitResult>(
      context,
      command.identity,
      command.execution.executionId,
      storage
    ),
  ])
  if (replay) return replay

  await recordActionRun(storage, input)

  const session = await storage.ontology.materializations.begin(header)
  const expectedUnclaimed = input.mode === "atomic" ? (input.expectedUnclaimedValues ?? []) : []
  await assertValuesUnclaimed(
    context,
    storage.ontology.materializations,
    session,
    expectedUnclaimed
  )
  const workingState = await loadEditWorkingState(
    context,
    storage.ontology.materializations,
    session,
    input.operations,
    { checkUniqueValuesPerItem: input.mode === "continue" }
  )
  const outcomes = applyEditOperations(context, workingState, command)
  await holdLeftAbsent(
    context,
    storage.ontology.materializations,
    session,
    leftAbsent(context.ontology, input.operations, workingState.objects)
  )
  const { changes, eventCount } = await applyEditPlan(context, storage, session, {
    operations: input.operations,
    state: workingState,
    identity: command.identity,
    readUniqueValues: input.mode === "continue" || expectedUnclaimed.length > 0,
  })
  await commitVectorWrites(context, storage, input, command.identity.commitId, session)

  const result: EditCommitResult = {
    kind: "edit",
    commitId: command.identity.commitId,
    created: true,
    eventCount,
    committedAt: command.identity.committedAt,
    outcomes,
    changes,
  }
  return finalizeEditMaterialization(storage, session, result)
}

function editHeader(
  context: Pick<MaterializerContext, "projectId" | "projectionRegistry">,
  command: PreparedEditCommit
): MaterializationPlanHeader {
  return {
    commit: buildEditCommit(context, command),
    expected: { sources: [], ...editExpectations(command.input), points: [] },
  }
}

function buildEditCommit(
  context: Pick<MaterializerContext, "projectId" | "projectionRegistry">,
  command: PreparedEditCommit
): OntologyCommitWrite {
  return {
    projectId: context.projectId,
    id: command.identity.commitId,
    idempotencyKey: command.identity.idempotencyKey,
    requestHash: command.identity.requestHash,
    executionId: command.execution.executionId,
    origin: command.origin,
    ontologyRevision: context.projectionRegistry.ontologyRevision,
    intent: {
      kind: "edit",
      mode: command.input.mode,
      operationCount: command.input.operations.length,
      ...(command.input.mode === "atomic" && command.input.vectorWrites?.length
        ? { vectorWriteCount: command.input.vectorWrites.length }
        : {}),
    },
    committedAt: command.identity.committedAt,
  }
}

function editExpectations(input: NormalizedEditCommit) {
  if (input.mode === "atomic") {
    return {
      objects: input.expectedObjects,
      links: input.expectedLinks,
      linkScopes: input.expectedLinkScopes,
    }
  }
  return { objects: input.expectedObjects ?? [], links: [], linkScopes: [] }
}

function applyEditOperations(
  context: MaterializerContext,
  state: EditWorkingState,
  command: PreparedEditCommit
): OntologyOperationOutcome[] {
  const outcomes: OntologyOperationOutcome[] = []
  const units = compileEditExecutionUnits(command.input)
  for (const unit of units) {
    outcomes.push(...applyEditExecutionUnit(context, state, command, unit))
  }

  return outcomes
}

function applyEditExecutionUnit(
  context: MaterializerContext,
  state: EditWorkingState,
  command: PreparedEditCommit,
  unit: EditExecutionUnit
): OntologyOperationOutcome[] {
  if (unit.kind === "atomic-group") {
    return applyEditOperationGroup(context, state, command, unit.operations)
  }
  return [applyOneEditOperation(context, state, unit.operation, command)]
}

function applyOneEditOperation(
  context: MaterializerContext,
  state: EditWorkingState,
  operation: OntologyEditOperation,
  command: PreparedEditCommit
): OntologyOperationOutcome {
  const journal: EditUndoJournal = []
  try {
    const outcome = applyEditOperation(
      context,
      state,
      operation,
      command.identity,
      command.references,
      journal
    )
    if (command.input.mode === "continue") state.uniqueValues.assertDistinct()
    return outcome
  } catch (error) {
    if (!isRecoverableEditValidation(command.input, error)) throw error
    undoEditJournal(journal)
    return { id: operation.id, ok: false, error: itemError(error) }
  }
}

/**
 * Applies one grouped item, rolling the whole group back if any operation in it fails.
 *
 * Without this, continue mode would leave an item half-applied: a cardinality-one reassignment
 * whose `link.delete` succeeded and whose `link.upsert` failed would report an item error while the
 * original edge stayed deleted.
 */
function applyEditOperationGroup(
  context: MaterializerContext,
  state: EditWorkingState,
  command: PreparedEditCommit,
  group: readonly OntologyEditOperation[]
): OntologyOperationOutcome[] {
  const journal: EditUndoJournal = []
  const applied: OntologyOperationOutcome[] = []

  for (const operation of group) {
    let outcome: OntologyOperationOutcome
    try {
      outcome = applyEditOperation(
        context,
        state,
        operation,
        command.identity,
        command.references,
        journal
      )
    } catch (error) {
      if (!isRecoverableEditValidation(command.input, error)) throw error
      undoEditJournal(journal)
      return failedEditGroup(group, itemError(error))
    }
    if (!outcome.ok) {
      undoEditJournal(journal)
      return failedEditGroup(group, outcome.error)
    }
    applied.push(outcome)
  }

  // A group applies as a whole: values may move between its objects.
  if (command.input.mode === "continue") {
    try {
      state.uniqueValues.assertDistinct()
    } catch (error) {
      if (!isRecoverableEditValidation(command.input, error)) throw error
      undoEditJournal(journal)
      return failedEditGroup(group, itemError(error))
    }
  }
  return applied
}

/** Reports every id in a rolled-back group as failed, so no position looks applied. */
function failedEditGroup(
  group: readonly OntologyEditOperation[],
  error: MaterializationItemError
): OntologyOperationOutcome[] {
  return group.map((operation) => ({ id: operation.id, ok: false as const, error }))
}

/** Keeps a unique collision recognizable, as the same refusal is from a single write. */
function itemError(error: MaterializationValidationError): MaterializationItemError {
  if (error instanceof UniqueValueViolationError) {
    return {
      code: "unique_violation",
      message: error.message,
      objectTypeId: error.objectTypeId,
      propertyId: error.propertyId,
    }
  }
  return { code: "validation", message: error.message }
}

function isRecoverableEditValidation(
  input: NormalizedEditCommit,
  error: unknown
): error is MaterializationValidationError {
  if (input.mode === "atomic") return false
  return error instanceof MaterializationValidationError
}

async function finalizeEditMaterialization(
  storage: MaterializerTransaction,
  session: MaterializationSession,
  result: EditCommitResult
): Promise<EditCommitResult> {
  const applied = await storage.ontology.materializations.finalize({
    session,
    result,
  })
  return applied.commit.result as EditCommitResult
}
