import { createSixbError } from "../../errors/internal"
import { uniqueLookupKeyOf } from "../../execution/unique-lookup"
import type { Logger } from "../../logging"
import type { Property, ValueType } from "../../ontology"
import type { ObjectTypeWithPropertyTokens } from "../../ontology/tokens"
import { coerceSchemaValueToTyped } from "../../ontology/validation"
import { ObjectNotFoundError, type ObjectRow } from "../../storage"
import type { ActionReadRecorder } from "../read-facade"
import { createActionReadFacade } from "../read-facade"
import type {
  ActionDefinition,
  ActionObjectSubject,
  ActionReadFacade,
  ActionRuntimeFacade,
  ActionSubject,
  ActionTargetObject,
} from "../types"
import { coerceActionParamsToTyped, isObjectActionDefinition } from "../validation"
import type { LoadedObjectTarget } from "./phase-types"
import type { ActionRunState } from "./state"
import type { ActionRunContext, PendingActionRun } from "./types"

export function toActionRuntimeFacade(runtime: ActionRunContext): ActionRuntimeFacade {
  return {
    artifacts: runtime.artifactsAsRequester,
    blobs: {
      put(input) {
        return runtime.sixb.blobs.put(input)
      },
      open(blobId) {
        return runtime.sixb.blobs.open(blobId)
      },
      stat(blobId) {
        return runtime.sixb.blobs.stat(blobId)
      },
      createDownloadUrl(file, options) {
        return runtime.sixb.blobs.createDownloadUrl(file, options)
      },
      revokeDownloadUrl(id) {
        return runtime.sixb.blobs.revokeDownloadUrl(id)
      },
    },
    connector: runtime.sixb.connector,
    models: runtime.sixb.models,
    users: runtime.sixb.users,
    shares: {
      revoke(grantId) {
        return runtime.sixb.shares.revoke(grantId)
      },
    },
    objects(objectType) {
      return {
        appendTelemetryBatch(items) {
          return runtime.sixb.objects.appendTelemetry(objectType.id, items)
        },
      }
    },
  }
}

export function toActionReadFacade(
  runtime: ActionRunContext,
  recorder: ActionReadRecorder
): ActionReadFacade {
  return createActionReadFacade(runtime.sixb, {
    recorder,
    resolveLinkIds: (objectTypeId) =>
      runtime.sixb.objects.resolveType(objectTypeId).links.map((definition) => definition.id),
    uniqueValueKey: (objectTypeId, propertyId, value) =>
      uniqueLookupKeyOf(
        runtime.sixb.objects.resolveType(objectTypeId),
        propertyId,
        value,
        runtime.sixb.objects.getValueTypesById()
      ),
    telemetry: {
      resolveObjectType: (objectTypeId) => runtime.sixb.objects.resolveType(objectTypeId),
      getHistoryBatch: (input) => runtime.sixb.objects.getTelemetryHistoryBatch(input),
    },
  })
}

function toActionTargetObject(
  row: {
    primaryId: string
    objectTypeId: string
    properties: Record<string, unknown>
    createdAt: Date
    updatedAt: Date
  },
  declaredObjectTypeId: string,
  declaredProperties: readonly Property[],
  valueTypesById: ReadonlyMap<string, ValueType>
): ActionTargetObject {
  // Properties are stored as JSON (date/timestamp -> ISO string); the target's type promises
  // `Date`, as a handler's params do, so re-hydrate them before a handler sees them.
  const properties: Record<string, unknown> = {}
  for (const property of declaredProperties) {
    if (!Object.hasOwn(row.properties, property.id)) continue

    properties[property.id] = coerceSchemaValueToTyped(
      property.schema,
      row.properties[property.id],
      valueTypesById
    )
  }

  return {
    primaryId: row.primaryId,
    objectTypeId: declaredObjectTypeId,
    properties,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** The handler context every phase shares. Each phase adds the `signal` it runs under. */
export function createBasePhaseContext(input: {
  readonly runtime: ActionRunContext
  readonly action: ActionDefinition
  readonly state: ActionRunState
  readonly logger: Logger
}) {
  const { run, startedAt } = input.state
  return {
    run: {
      id: run.id,
      startedAt,
      idempotencyKey: run.idempotencyKey,
    },
    logger: input.logger,
    // Params are stored as JSON (date/timestamp -> ISO string); handler types
    // promise `Date`, so re-hydrate them before the handler sees them.
    params: coerceActionParamsToTyped(
      input.action.params,
      run.params,
      input.runtime.sixb.objects.getValueTypesById()
    ),
    subject: run.subject,
    user: input.runtime.user,
    requestedBy: input.runtime.requestedBy,
    client: input.runtime.client,
  }
}

export type BasePhaseContext = ReturnType<typeof createBasePhaseContext>

export async function loadObjectTarget(input: {
  readonly runtime: ActionRunContext
  readonly action: ActionDefinition
  readonly run: PendingActionRun
}): Promise<LoadedObjectTarget | null> {
  if (!isObjectActionDefinition(input.action)) {
    if (input.run.subject.kind !== "none") {
      throw createSixbError(
        "internal.unexpected",
        `[Sixb] Action '${input.action.id}' does not accept a subject.`,
        { details: { actionId: input.action.id, runId: input.run.id } }
      )
    }
    return null
  }

  const subject = requireObjectSubject(input.run.subject, {
    actionId: input.action.id,
    runId: input.run.id,
  })
  const subjectObjectType = input.runtime.sixb.objects.resolveType(subject.objectTypeId)
  const actionAppliesToSubject = input.runtime.sixb.actions
    .listForType(subjectObjectType)
    .some((candidate) => candidate.id === input.action.id)
  if (!actionAppliesToSubject) {
    throw createSixbError(
      "internal.unexpected",
      `[Sixb] Action '${input.action.id}' is not valid for object type '${subjectObjectType.id}'.`,
      { details: { actionId: input.action.id, runId: input.run.id } }
    )
  }

  const targetRow = await input.runtime.storage.objects.getByPrimaryId({
    projectId: input.runtime.id,
    objectTypeId: subjectObjectType.id,
    primaryId: subject.primaryId,
  })
  if (!targetRow) {
    throw new ObjectNotFoundError(
      subject.objectTypeId,
      subject.primaryId,
      "Object not found for action run"
    )
  }

  await assertRequesterSees(input.runtime, targetRow, {
    actionId: input.action.id,
    runId: input.run.id,
  })

  // The handler reads what the object's own type declares, as every reader does: a value it still
  // holds under a property the code no longer has is refused if the handler writes it back. The
  // commit fences on the row as stored.
  const rowType = input.runtime.sixb.objects.resolveType(targetRow.objectTypeId)

  return {
    subjectObjectType,
    snapshot: toActionTargetObject(
      targetRow,
      input.action.binding.objectType.id,
      rowType.properties,
      input.runtime.sixb.objects.getValueTypesById()
    ),
    row: targetRow,
  }
}

/**
 * Handlers run on, and the commit fences on, the state just read. A requester that views the type
 * through a condition must see that very state: hidden, it is not found, as a missing subject is,
 * and on a replay too. A state that changed between the two reads conflicts, and the run replays
 * on what it finds then.
 */
async function assertRequesterSees(
  runtime: ActionRunContext,
  row: ObjectRow,
  ids: { readonly actionId: string; readonly runId: string }
): Promise<void> {
  if (!runtime.readSubjectAsRequester) return

  const seen = await runtime.readSubjectAsRequester(row)
  if (!seen) {
    throw new ObjectNotFoundError(
      row.objectTypeId,
      row.primaryId,
      "Object not found for action run"
    )
  }

  if (seen.version !== row.version) {
    throw createSixbError(
      "action.read_conflict",
      `[Sixb] Action run '${ids.runId}' read its subject while it changed.`,
      { details: ids }
    )
  }
}

export function requireObjectSubject<
  TObjectType extends ObjectTypeWithPropertyTokens = ObjectTypeWithPropertyTokens,
>(
  subject: ActionSubject,
  input: { readonly actionId: string; readonly runId: string }
): ActionObjectSubject<TObjectType> {
  if (subject.kind !== "object") {
    throw createSixbError(
      "internal.unexpected",
      `[Sixb] Action '${input.actionId}' requires an object subject.`,
      { details: input }
    )
  }
  return subject as ActionObjectSubject<TObjectType>
}

export function requireObjectTarget(
  target: LoadedObjectTarget | null,
  input: { readonly actionId: string; readonly runId: string }
): LoadedObjectTarget {
  if (!target) {
    throw createSixbError(
      "internal.unexpected",
      `[Sixb] Action '${input.actionId}' requires an object target.`,
      { details: input }
    )
  }
  return target
}
