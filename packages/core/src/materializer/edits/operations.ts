import { stableJsonStringify } from "../../json"
import { MaterializationValidationError } from "../../materialization/errors"
import type { OntologyEditOperation, OntologyOperationOutcome } from "../../materialization/model"
import { linkRefKey, linkScopeKey, objectRefKey } from "../../materialization/refs"
import type { MaterializerContext } from "../context"
import { diffEffectiveObject } from "../effective/diff"
import type { ResolvedObjectValue } from "../effective/resolve"
import {
  validateEffectiveObject,
  validateLinkAuthorityProperties,
  validateLinkRef,
  validateObjectAuthorityProperties,
  validateObjectPatchPropertyIds,
  validateObjectRef,
} from "../effective/validate"
import type { TimedCommitIdentity } from "../shared/identity"
import { applyLinkEdit, applyObjectEdit } from "./apply"
import { assertIntroducedArtifactsReachable, type ReferencedArtifacts } from "./artifact-refs"
import { assertIntroducedGroupsDefined } from "./group-refs"
import { linkCardinality } from "./read-set"
import { assertIntroducedUserRefs, type ReferencedUsers } from "./user-refs"
import {
  type EditWorkingState,
  resolveLinkEdge,
  resolveLinkSlot,
  resolveObject,
  validateWorkingCardinality,
  type WorkingLinkEdge,
  type WorkingObject,
} from "./working-state"

type ObjectOperation = Extract<OntologyEditOperation, { readonly kind: `object.${string}` }>
type LinkOperation = Extract<OntologyEditOperation, { readonly kind: `link.${string}` }>

/**
 * Undo record for one override the current operation group replaced.
 *
 * Only the mutable override moves; loaded snapshots stay pinned for the whole commit, so restoring
 * the overrides in reverse returns the working set to its pre-group state. Incident links loaded
 * along the way are a read cache and are deliberately left in place.
 */
interface EditUndoEntry {
  readonly restore: () => void
}

/** What a commit read before its transaction about the users and artifacts it references. */
export interface ReferencedValues {
  readonly users: ReferencedUsers
  readonly artifacts: ReferencedArtifacts
}

/** Collects undo records while a grouped item applies. */
export type EditUndoJournal = EditUndoEntry[]

export function undoEditJournal(journal: EditUndoJournal): void {
  for (let index = journal.length - 1; index >= 0; index -= 1) {
    journal[index]?.restore()
  }
}

export function applyEditOperation(
  context: MaterializerContext,
  state: EditWorkingState,
  operation: OntologyEditOperation,
  identity: TimedCommitIdentity,
  references: ReferencedValues,
  journal?: EditUndoJournal
): OntologyOperationOutcome {
  validateOperationRef(context, operation)
  if (isObjectOperation(operation)) {
    return applyObjectOperation(context, state, operation, identity, references, journal)
  }
  return applyLinkOperation(
    context,
    state,
    operation,
    linkCardinality(context.ontology, operation.ref),
    journal
  )
}

function validateOperationRef(
  context: Pick<MaterializerContext, "ontology">,
  operation: OntologyEditOperation
): void {
  if (isObjectOperation(operation)) {
    validateObjectRef(context.ontology, operation.ref)
    return
  }
  validateLinkRef(context.ontology, operation.ref)
}

function applyObjectOperation(
  context: MaterializerContext,
  state: EditWorkingState,
  operation: ObjectOperation,
  identity: TimedCommitIdentity,
  references: ReferencedValues,
  journal?: EditUndoJournal
): OntologyOperationOutcome {
  const working = requireWorkingObject(state, operation)
  const normalized = validateObjectOperation(context, operation)
  const currentEffective = resolveObject(context.ontology, working)
  const transition = applyObjectEdit({
    operation,
    sourceProperties: working.source?.assertion.properties ?? null,
    authority: working.override,
    editedAt: working.editedAt,
    committedAt: identity.committedAt,
    effectiveExists: currentEffective !== null,
    ...normalized,
  })

  // A reset brings back what the source holds, so neither its users nor its groups are new.
  const held = [currentEffective?.properties, working.source?.assertion.properties]

  // Restore brings back values the object already held; only caller-written values are new.
  const assertReferences =
    operation.kind === "object.restore"
      ? undefined
      : (resolved: ResolvedObjectValue) => {
          assertIntroducedUserRefs(
            context.ontology,
            operation.ref.objectTypeId,
            held,
            resolved.properties,
            references.users
          )
          assertIntroducedArtifactsReachable(
            context.ontology,
            operation.ref.objectTypeId,
            currentEffective?.properties,
            resolved.properties,
            references.artifacts
          )
          assertIntroducedGroupsDefined(
            context.ontology,
            operation.ref.objectTypeId,
            held,
            resolved.properties,
            context.groups
          )
        }

  applyObjectTransition(
    context,
    state,
    working,
    currentEffective,
    transition.next,
    transition.editedAt,
    journal,
    assertReferences
  )

  return objectOperationOutcome(operation, working, transition.changed, context, identity)
}

function requireWorkingObject(state: EditWorkingState, operation: ObjectOperation): WorkingObject {
  const working = state.objects.get(objectRefKey(operation.ref))
  if (!working) throw new MaterializationValidationError("Object state was not loaded.")
  return working
}

function validateObjectOperation(
  context: Pick<MaterializerContext, "ontology">,
  operation: ObjectOperation
): {
  readonly normalizedProperties?: ReturnType<typeof validateObjectAuthorityProperties>
  readonly normalizedSet?: ReturnType<typeof validateObjectAuthorityProperties>
} {
  switch (operation.kind) {
    case "object.create":
    case "object.upsert":
      return {
        normalizedProperties: validateObjectAuthorityProperties(
          context.ontology,
          operation.ref,
          operation.properties
        ),
      }
    case "object.patch":
      validateObjectPatchPropertyIds(context.ontology, operation.ref, operation.unset, "unset")
      validateObjectPatchPropertyIds(context.ontology, operation.ref, operation.reset, "reset")
      return {
        normalizedSet: validateObjectAuthorityProperties(
          context.ontology,
          operation.ref,
          operation.set
        ),
      }
    case "object.delete":
    case "object.restore":
      return {}
  }
}

function applyObjectTransition(
  context: MaterializerContext,
  state: EditWorkingState,
  working: WorkingObject,
  before: ResolvedObjectValue | null,
  next: WorkingObject["override"],
  nextEditedAt: Readonly<Record<string, string>>,
  journal?: EditUndoJournal,
  validateResolved?: (resolved: ResolvedObjectValue) => void
): void {
  const previous = working.override
  const previousEditedAt = working.editedAt
  working.override = next
  working.editedAt = { ...nextEditedAt }

  let undoUniqueValues: () => void
  try {
    const resolved = resolveObject(context.ontology, working)
    if (resolved) {
      validateEffectiveObject(context.ontology, resolved.ref, resolved.properties)
      validateResolved?.(resolved)
    }
    validateWorkingCardinality(state.links.slots)
    // Last, so an operation refused above leaves the index as it was.
    undoUniqueValues = state.uniqueValues.transition(
      working.ref,
      before?.properties,
      resolved?.properties
    )
  } catch (error) {
    working.override = previous
    working.editedAt = previousEditedAt
    throw error
  }

  journal?.push({
    restore: () => {
      working.override = previous
      working.editedAt = previousEditedAt
      undoUniqueValues()
    },
  })
}

function objectOperationOutcome(
  operation: ObjectOperation,
  working: WorkingObject,
  changed: boolean,
  context: Pick<MaterializerContext, "ontology">,
  identity: TimedCommitIdentity
): OntologyOperationOutcome {
  const outcome: OntologyOperationOutcome = {
    id: operation.id,
    ok: true,
    authority: authorityOutcome(changed),
  }
  const resolved = resolveObject(context.ontology, working)
  if (!resolved) return outcome
  const change = diffEffectiveObject({
    before: working.before,
    resolved,
    commitId: identity.commitId,
    committedAt: identity.committedAt,
  })
  const object = change?.after ?? working.before
  if (!object) {
    throw new MaterializationValidationError("Effective object outcome could not be resolved.")
  }
  return { ...outcome, object }
}

function applyLinkOperation(
  context: MaterializerContext,
  state: EditWorkingState,
  operation: LinkOperation,
  cardinality: "one" | "many" | undefined,
  journal?: EditUndoJournal
): OntologyOperationOutcome {
  validateLinkEndpoints(context, state, operation)
  const normalizedProperties = validateLinkOperation(context, operation)
  if (cardinality === "one") {
    return applyLinkSlotOperation(context, state, operation, normalizedProperties, journal)
  }
  const working = requireWorkingLinkEdge(state, operation)
  const currentEffective = resolveLinkEdge(context.ontology, working, state.objects)
  const transitionInput = {
    operation,
    hasSource: working.source !== null,
    authority: working.override,
    effectiveExists: currentEffective !== null,
  }
  const transition = applyLinkEdit({ ...transitionInput, normalizedProperties })
  applyLinkEdgeTransition(working, transition.next, journal)
  return { id: operation.id, ok: true, authority: authorityOutcome(transition.changed) }
}

function applyLinkSlotOperation(
  context: MaterializerContext,
  state: EditWorkingState,
  operation: LinkOperation,
  normalizedProperties: ReturnType<typeof validateLinkAuthorityProperties> | undefined,
  journal?: EditUndoJournal
): OntologyOperationOutcome {
  const key = linkScopeKey(operation.ref.source, operation.ref.linkId)
  const working = state.links.slots.get(key)
  if (!working) {
    throw new MaterializationValidationError("Link slot state was not loaded.")
  }
  const current = resolveLinkSlot(context.ontology, working, state.objects)
  const previous = working.override
  let next = previous

  switch (operation.kind) {
    case "link.upsert":
      if (current && linkRefKey(current.ref) !== linkRefKey(operation.ref)) {
        throw new MaterializationValidationError(
          `Link scope '${operation.ref.source.objectTypeId}.${operation.ref.linkId}' has cardinality one.`
        )
      }
      next = {
        kind: "set",
        target: operation.ref.target,
        ...(normalizedProperties !== undefined ? { properties: normalizedProperties } : {}),
      }
      break
    case "link.delete":
      if (current && linkRefKey(current.ref) === linkRefKey(operation.ref)) {
        next = { kind: "clear", target: operation.ref.target }
      }
      break
    case "link.reset":
      if (previous && objectRefKey(previous.target) === objectRefKey(operation.ref.target)) {
        next = null
      }
      break
  }

  const changed = stableJsonStringify(previous) !== stableJsonStringify(next)
  working.override = next
  journal?.push({
    restore: () => {
      working.override = previous
    },
  })
  return { id: operation.id, ok: true, authority: authorityOutcome(changed) }
}

function requireWorkingLinkEdge(
  state: EditWorkingState,
  operation: LinkOperation
): WorkingLinkEdge {
  const working = state.links.edges.get(linkRefKey(operation.ref))
  if (!working) throw new MaterializationValidationError("Link state was not loaded.")
  return working
}

function validateLinkEndpoints(
  context: Pick<MaterializerContext, "ontology">,
  state: EditWorkingState,
  operation: LinkOperation
): void {
  if (operation.kind !== "link.upsert") return
  const source = state.objects.get(objectRefKey(operation.ref.source))
  const target = state.objects.get(objectRefKey(operation.ref.target))
  const sourceExists = source && resolveObject(context.ontology, source)
  const targetExists = target && resolveObject(context.ontology, target)
  if (sourceExists && targetExists) return
  throw new MaterializationValidationError("Link upsert requires both endpoints to be effective.")
}

function validateLinkOperation(
  context: Pick<MaterializerContext, "ontology">,
  operation: LinkOperation
): ReturnType<typeof validateLinkAuthorityProperties> | undefined {
  if (operation.kind !== "link.upsert") return undefined
  return validateLinkAuthorityProperties(context.ontology, operation.ref, operation.properties)
}

function applyLinkEdgeTransition(
  working: WorkingLinkEdge,
  next: WorkingLinkEdge["override"],
  journal?: EditUndoJournal
): void {
  const previous = working.override
  working.override = next
  journal?.push({
    restore: () => {
      working.override = previous
    },
  })
}

function authorityOutcome(changed: boolean): "changed" | "unchanged" {
  if (changed) return "changed"
  return "unchanged"
}

function isObjectOperation(operation: OntologyEditOperation): operation is ObjectOperation {
  switch (operation.kind) {
    case "object.create":
    case "object.upsert":
    case "object.patch":
    case "object.delete":
    case "object.restore":
      return true
    case "link.upsert":
    case "link.delete":
    case "link.reset":
      return false
  }
}
