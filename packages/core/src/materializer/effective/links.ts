import type { EffectiveLinkChange, OntologyLinkRef } from "../../materialization/model"
import { linkRefSortKey, objectRefKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type {
  MaterializationLinkState,
  MaterializationPlanWorkItem,
  MaterializationWorkRecord,
  OntologyCommitWrite,
} from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import { appendEffectiveLinkWork, eventWork, planWork } from "../execution/work-records"
import { buildLinkMaterializationEventDraft } from "./build-events"
import { diffEffectiveLink } from "./diff"
import {
  resolveEffectiveLink,
  resolveEffectiveLinkSlotMember,
  type SourceLinkAssertion,
  usableLinkSlotOverride,
} from "./resolve"

/** The change of one link, from what asserts it once the commit applied and from its edits. */
export function planLink(
  context: Pick<MaterializerContext, "ontology">,
  commit: Pick<OntologyCommitWrite, "id" | "committedAt">,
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
    commitId: commit.id,
    committedAt: commit.committedAt,
  })
}

export function linkWork(
  context: Pick<MaterializerContext, "ruleProperties">,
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

export function isCardinalityOne(
  ontology: OntologyRegistry,
  ref: Pick<OntologyLinkRef, "source" | "linkId">
): boolean {
  const link = ontology
    .resolveObjectType(ref.source.objectTypeId)
    .links.find((candidate) => candidate.id === ref.linkId)
  return link?.cardinality === "one"
}
