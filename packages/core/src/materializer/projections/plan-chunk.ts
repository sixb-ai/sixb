import { MaterializationConflictError } from "../../materialization/errors"
import type {
  EffectiveLinkChange,
  EffectiveObjectChange,
  ObjectOverride,
  OntologyLinkRef,
  ProjectionEntityRef,
  ProjectionSourceRef,
} from "../../materialization/model"
import {
  linkRefKey,
  linkRefSortKey,
  objectRefKey,
  objectRefSortKey,
} from "../../materialization/refs"
import { uniqueValueKey } from "../../ontology/unique-values"
import type {
  ExactObjectOverrideWrite,
  MaterializationLinkState,
  MaterializationObjectState,
  MaterializationPlanWorkItem,
  MaterializationWorkRecord,
  OntologyCommitWrite,
  UniqueValueRef,
} from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import {
  buildLinkMaterializationEventDraft,
  buildObjectMaterializationEventDraft,
} from "../effective/build-events"
import { diffEffectiveLink, diffEffectiveObject } from "../effective/diff"
import {
  resolveEffectiveLink,
  resolveEffectiveLinkSlotMember,
  resolveEffectiveObject,
  type SourceLinkAssertion,
  type SourceObjectAssertion,
  storedObjectEditedAt,
  usableLinkSlotOverride,
} from "../effective/resolve"
import { validateEffectiveObject } from "../effective/validate"
import {
  appendArtifactHolderWork,
  appendEffectiveLinkWork,
  appendEffectiveObjectWork,
  appendUniqueValueWork,
  eventWork,
  planWork,
} from "../execution/work-records"
import {
  type Claim,
  type ClaimingRoot,
  isCardinalityOne,
  linkPlaceClaim,
  linkPlaceClaimKey,
  uniqueValueClaim,
  uniqueValueClaimKey,
} from "./claims"
import type { SourceEntry } from "./source-entries"

/** What a chunk does to one root, decided from the committed state before anything is written. */
export interface RootPlan extends ClaimingRoot<SourceEntry> {
  readonly object: ObjectPlan | null
}

interface ObjectPlan {
  readonly state: MaterializationObjectState
  readonly exists: boolean
  readonly change: EffectiveObjectChange | null
  readonly withdrawn: ExactObjectOverrideWrite | null
}

export interface ChunkPlanInput {
  readonly source: ProjectionSourceRef
  readonly commit: OntologyCommitWrite
  /** An object an edit created before this instant, and that the dataset misses, is withdrawn. */
  readonly withdrawCreatesBefore?: string
}

type PlanContext = Pick<MaterializerContext, "ontology" | "ruleProperties">

/** The unique values an entry asserts, as far as they show before its object's edits are read. */
export function assertedUniqueValues(
  ontology: MaterializerContext["ontology"],
  entry: SourceEntry
): UniqueValueRef[] {
  if (entry.kind !== "assert" || entry.root.kind !== "object") return []

  const { objectTypeId } = entry.root.ref
  const { properties } = assertedObject(entry)!.assertion
  return ontology.listUniqueProperties(objectTypeId).flatMap(({ propertyId, kind }) => {
    const valueKey = uniqueValueKey(kind, properties[propertyId])
    return valueKey === null ? [] : [{ objectTypeId, propertyId, valueKey }]
  })
}

export function planObjectRoot(
  context: PlanContext,
  input: ChunkPlanInput,
  entry: SourceEntry,
  state: MaterializationObjectState
): RootPlan {
  const source = entry.kind === "withdraw" ? state.source : assertedObject(entry)
  if (entry.kind === "assert" && state.source) {
    assertOwnSource(input.source, state.source.source, entry.root)
  }

  const withdrawn = source ? null : withdrawnCreate(input, state)
  const override = withdrawn ? withdrawn.value : (state.override?.value ?? null)
  const resolved = resolveRootObject(context, state, source, override)
  if (resolved) validateEffectiveObject(context.ontology, resolved.ref, resolved.properties)

  const change = diffEffectiveObject({
    before: state.effective,
    resolved,
    commitId: input.commit.id,
    committedAt: input.commit.committedAt,
  })

  return {
    entry,
    object: { state, exists: resolved !== null, change, withdrawn },
    ...uniqueValueMoves(context.ontology, change),
  }
}

/** A root of a link projection: the link it asserts holds its place alone when the link is one. */
export function planLinkRoot(context: PlanContext, entry: SourceEntry): RootPlan {
  if (entry.root.kind !== "link") throw new Error("[Sixb] Expected a link root.")

  const { ref } = entry.root
  if (!isCardinalityOne(context.ontology, ref)) {
    return { entry, object: null, claims: [], releases: new Set() }
  }
  return {
    entry,
    object: null,
    claims: entry.kind === "assert" ? [linkPlaceClaim(ref)] : [],
    releases: new Set(entry.kind === "assert" ? [] : [linkPlaceClaimKey(ref)]),
  }
}

/** The object work of the roots a chunk applies. */
export function objectWork(context: PlanContext, plan: ObjectPlan): MaterializationWorkRecord[] {
  const { state, change, withdrawn } = plan
  const sortKey = objectRefSortKey(state.ref)
  const work: MaterializationWorkRecord[] = []

  if (withdrawn) {
    work.push(planWork({ kind: "object-override-upsert", value: withdrawn }, sortKey))
  }
  if (!change) return work

  const items: MaterializationPlanWorkItem[] = []
  appendEffectiveObjectWork(items, change)
  for (const item of items) work.push(planWork(item, sortKey))
  appendUniqueValueWork(work, change, context.ontology)
  appendArtifactHolderWork(work, change, context.ontology)
  work.push(eventWork(buildObjectMaterializationEventDraft(change, context.ruleProperties)))
  return work
}

/** The change of one link, from what asserts it once the chunk applied and from its edits. */
export function planLink(
  context: PlanContext,
  input: ChunkPlanInput,
  state: MaterializationLinkState,
  source: SourceLinkAssertion | null,
  exists: (objectKey: string) => boolean
): EffectiveLinkChange | null {
  const endpointExists = (ref: OntologyLinkRef["source"]) => exists(objectRefKey(ref))
  const resolved = isCardinalityOne(context.ontology, state.ref)
    ? resolveEffectiveLinkSlotMember({
        ref: state.ref,
        source,
        override: usableLinkSlotOverride(state.slotOverride),
        endpointExists,
      })
    : resolveEffectiveLink({
        ref: state.ref,
        source,
        override: state.override?.value ?? null,
        sourceEndpointExists: endpointExists(state.ref.source),
        targetEndpointExists: endpointExists(state.ref.target),
      })

  return diffEffectiveLink({
    before: state.effective,
    resolved,
    commitId: input.commit.id,
    committedAt: input.commit.committedAt,
  })
}

export function linkWork(
  context: PlanContext,
  change: EffectiveLinkChange
): MaterializationWorkRecord[] {
  const sortKey = linkRefSortKey(change.ref)
  const items: MaterializationPlanWorkItem[] = []
  appendEffectiveLinkWork(items, change)

  return [
    ...items.map((item) => planWork(item, sortKey)),
    eventWork(buildLinkMaterializationEventDraft(change, context.ruleProperties)),
  ]
}

/** The links an entry asserts, by link key. */
export function assertedLinks(entry: SourceEntry): Map<string, SourceLinkAssertion> {
  const links = new Map<string, SourceLinkAssertion>()
  if (entry.kind !== "assert") return links

  for (const assertion of entry.assertions) {
    if (assertion.kind === "link") links.set(linkRefKey(assertion.ref), { assertion })
  }
  return links
}

function assertedObject(entry: SourceEntry): SourceObjectAssertion | null {
  if (entry.kind !== "assert") return null
  const assertion = entry.assertions.find((candidate) => candidate.kind === "object")
  return assertion?.kind === "object" ? { assertion } : null
}

/**
 * Refuses to assert what another source does: an object, a link, or the place of a cardinality-one
 * link. Two projections never own the same, so the other source is one the code left behind.
 */
export function assertOwnSource(
  source: ProjectionSourceRef,
  owner: ProjectionSourceRef,
  { kind, ref }: ProjectionEntityRef
): void {
  if (owner.projectionId === source.projectionId) return

  const subject =
    kind === "object"
      ? `Object '${ref.objectTypeId}' '${ref.primaryId}'`
      : `Link '${ref.linkId}' of '${ref.source.objectTypeId}' '${ref.source.primaryId}'`
  throw new MaterializationConflictError(
    "source-materialization",
    `${subject} is already asserted by projection '${owner.projectionId}'.`
  )
}

/**
 * An edit's create gives its object existence until the source is read after it. A dataset read
 * later that does not hold the object decides: the create becomes a patch, as an edit of a source
 * object would. It keeps every value the edits set and leaves existence to the source, so the
 * object goes like any object its projection withdraws, and comes back with those values if the
 * dataset holds it again. An edit after the read keeps the create until the next one.
 */
function withdrawnCreate(
  input: ChunkPlanInput,
  state: MaterializationObjectState
): ExactObjectOverrideWrite | null {
  const { withdrawCreatesBefore, commit } = input
  const override = state.override
  if (!withdrawCreatesBefore) return null
  if (override?.value.kind !== "create" || override.updatedAt >= withdrawCreatesBefore) return null

  return {
    ref: state.ref,
    value: { kind: "patch", set: override.value.properties, unset: [] },
    editedAt: storedObjectEditedAt(override),
    expectedLastCommitId: override.lastCommitId,
    lastCommitId: commit.id,
    updatedAt: commit.committedAt,
  }
}

function resolveRootObject(
  context: Pick<MaterializerContext, "ontology">,
  state: MaterializationObjectState,
  source: SourceObjectAssertion | null,
  override: ObjectOverride | null
) {
  return resolveEffectiveObject({
    ref: state.ref,
    primaryPropertyId: context.ontology.getPrimaryPropertyId(state.ref.objectTypeId),
    source,
    override,
    editedAt: storedObjectEditedAt(state.override),
    latestTelemetry: state.latestTelemetry,
  })
}

/** The unique values the object's change takes and gives up. */
function uniqueValueMoves(
  ontology: MaterializerContext["ontology"],
  change: EffectiveObjectChange | null
): Pick<RootPlan, "claims" | "releases"> {
  const claims: Claim[] = []
  const releases = new Set<string>()
  if (!change) return { claims, releases }

  const { objectTypeId } = change.ref
  const after = change.kind === "deleted" ? undefined : change.after.properties
  for (const { propertyId, kind } of ontology.listUniqueProperties(objectTypeId)) {
    const before = uniqueValueKey(kind, change.before?.properties[propertyId])
    const taken = uniqueValueKey(kind, after?.[propertyId])
    if (before === taken) continue

    const value = (valueKey: string) => ({ objectTypeId, propertyId, valueKey })
    if (before !== null) releases.add(uniqueValueClaimKey(value(before)))
    if (taken !== null) claims.push(uniqueValueClaim(value(taken), change.ref))
  }
  return { claims, releases }
}
