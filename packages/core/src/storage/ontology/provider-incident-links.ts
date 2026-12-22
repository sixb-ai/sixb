import type { OntologyLinkRef, OntologyObjectRef } from "../../materialization/model"
import { objectRefKey } from "../../materialization/refs"
import type { IncidentLinkPage, ListIncidentLinksInput } from "./materializations"
import { assertPositiveInteger } from "./provider-validation"

/**
 * One end of an object's links: those it is the source of, or those it is the target of. Each is
 * a range of an index, in order of `IncidentLinkKey`, so a page reads the ends one after another,
 * and each from the link it stopped at.
 */
export interface IncidentLinkEnd {
  /** Its object's place in the request. */
  readonly object: number
  readonly ref: OntologyObjectRef
  readonly side: "source" | "target"
  /** What its links come after: before the first one, both the link and its far end are empty. */
  readonly after: IncidentLinkKey
}

/** A link of one end, told by what the end leaves out: its id, and the object at its far end. */
export interface IncidentLinkKey {
  readonly linkId: string
  readonly farTypeId: string
  readonly farId: string
}

/** A link a provider found, at which end. */
export interface FoundIncidentLink extends IncidentLinkKey {
  /** The end's place among those of `incidentLinkEnds`. */
  readonly end: number
}

const FIRST: IncidentLinkKey = { linkId: "", farTypeId: "", farId: "" }

/**
 * The ends to read, in order. A link from an object to itself belongs to the end it is the source
 * of: the other one leaves it out.
 */
export function incidentLinkEnds(input: ListIncidentLinksInput): IncidentLinkEnd[] {
  assertPositiveInteger(input.limit, "Incident links limit")
  const { objects, after } = input

  return objects.flatMap((ref, object): IncidentLinkEnd[] => {
    const start = object === 0 && after ? keyAt(ref, after) : null
    const source = { object, ref, side: "source", after: FIRST } as const
    const target = { object, ref, side: "target", after: FIRST } as const

    if (!start) return [source, target]
    if (start.side === "target") return [{ ...target, after: start.key }]
    return [{ ...source, after: start.key }, target]
  })
}

/**
 * The page a provider's rows make. It reads one link past the limit, in order of their ends: that
 * many say there are more, and where the page stops. An end cut short gives no link unless it is
 * alone, when its links are its first ones: a query only promises the order of the ends.
 */
export function incidentLinkPage(
  input: ListIncidentLinksInput,
  ends: readonly IncidentLinkEnd[],
  found: readonly FoundIncidentLink[]
): IncidentLinkPage {
  const linkOf = (row: FoundIncidentLink) => incidentLinkRef(ends[row.end]!, row)
  if (found.length <= input.limit) return { links: found.map(linkOf), next: null }

  const cut = found[found.length - 1]!.end
  const whole = found.filter(({ end }) => end !== cut)
  const kept = whole.length > 0 ? whole : found.slice(0, input.limit)

  const { object } = ends[cut]!
  const last = kept[kept.length - 1]!
  return {
    links: kept.map(linkOf),
    next: { object, after: ends[last.end]!.object === object ? linkOf(last) : null },
  }
}

function incidentLinkRef(
  { ref, side }: IncidentLinkEnd,
  { linkId, farTypeId, farId }: IncidentLinkKey
): OntologyLinkRef {
  const far = { objectTypeId: farTypeId, primaryId: farId }
  return side === "source"
    ? { source: { ...ref }, linkId, target: far }
    : { source: far, linkId, target: { ...ref } }
}

function keyAt(
  ref: OntologyObjectRef,
  { source, linkId, target }: OntologyLinkRef
): { readonly side: IncidentLinkEnd["side"]; readonly key: IncidentLinkKey } {
  const side = objectRefKey(source) === objectRefKey(ref) ? "source" : "target"
  const far = side === "source" ? target : source
  return { side, key: { linkId, farTypeId: far.objectTypeId, farId: far.primaryId } }
}
