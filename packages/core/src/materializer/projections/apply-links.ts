import type { OntologyObjectRef, ProjectionCommitResult } from "../../materialization/model"
import { objectRefKey } from "../../materialization/refs"
import type { IncidentLinkPosition } from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { linkWork, planLink } from "../effective/links"
import { loadState } from "../effective/load-state"
import { incidentLinkLocks } from "../execution/commit-locks"
import {
  finishSourceCommit,
  lockSourceCommit,
  RolledBackCommit,
  runSourceCommit,
  type SourceCommit,
} from "./source-commit"

/** Which links a commit changes: a page of those around some objects. */
export interface LinkWalk {
  /**
   * `shows` the links of objects that exist, as everything asserted has them. `hides` those of
   * objects that are to go, as if they were gone already.
   */
  readonly kind: "shows" | "hides"
  readonly objects: readonly OntologyObjectRef[]
  readonly from: IncidentLinkPosition
}

export interface LinksOutcome {
  /** Null when every link of the page already was right, and no object is done: nothing commits. */
  readonly result: ProjectionCommitResult | null
  /** How many links the page holds. */
  readonly links: number
  /** Where the next commit starts, or null once the objects' links are done. */
  readonly next: IncidentLinkPosition | null
}

/**
 * One commit of the links around objects that have more than one commit should hold.
 *
 * It decides each link from what it locked, as an edit of that link does: the link's source, which
 * owns it, and its target, which has to stay. So commits on other links of the object, and edits of
 * the object where it is the target, go on beside this one; whoever touches one of these links in
 * the meantime decides it from the same state, and this one then finds it right.
 */
export async function applyLinks(
  context: MaterializerContext,
  commit: SourceCommit,
  walk: LinkWalk
): Promise<LinksOutcome> {
  return runSourceCommit(context, commit, (storage, alone) =>
    applyInTransaction(context, storage, commit, walk, alone)
  )
}

async function applyInTransaction(
  context: MaterializerContext,
  storage: MaterializerTransaction,
  commit: SourceCommit,
  walk: LinkWalk,
  alone: boolean
): Promise<LinksOutcome> {
  const { kind, objects, from } = walk
  const { materializations } = storage.ontology
  const locks = incidentLinkLocks(context.ontology, objects, alone)
  const header = await lockSourceCommit(storage, commit, locks)
  const session = await materializations.begin(header)

  const page = await materializations.listIncidentLinks({
    session,
    kind: kind === "shows" ? "asserted" : "effective",
    objects: objects.slice(from.object),
    after: from.after,
    limit: commit.mostLinks,
  })
  const ends = new Map(
    page.links.flatMap(({ source, target }) =>
      [source, target].map((ref) => [objectRefKey(ref), ref] as const)
    )
  )
  const state = await loadState(context, materializations, session, {
    objects: kind === "shows" ? [...ends.values()] : [],
    existenceOnly: kind === "shows" ? [...ends.values()] : [],
    links: page.links,
    linkScopes: [],
    points: [],
  })

  const exists = new Set(
    state.objects.flatMap(({ ref, effective }) => (effective ? [objectRefKey(ref)] : []))
  )
  const work = state.links.flatMap((link) => {
    const change = planLink(context, commit.commit, link, link.source, (key) => exists.has(key))
    return change ? linkWork(context, change) : []
  })

  const next = nextPosition(walk, page.next, exists)
  const settled = kind === "shows" ? objects.slice(from.object, next?.object) : []
  if (work.length + settled.length === 0) {
    throw new RolledBackCommit<LinksOutcome>({ result: null, links: page.links.length, next })
  }

  const added =
    kind === "hides" ? objects.slice(from.object, next ? next.object + 1 : undefined) : []
  const result = await finishSourceCommit(context, storage, session, commit, {
    write: { writes: [], deletes: [], linksPending: { added, settled } },
    work,
  })
  return { result, links: page.links.length, next }
}

/** An object that no longer exists has no link to show: the page that found it gone was its last. */
function nextPosition(
  { kind, objects, from }: LinkWalk,
  next: IncidentLinkPosition | null,
  exists: ReadonlySet<string>
): IncidentLinkPosition | null {
  if (!next) return null

  const object = from.object + next.object
  const gone = kind === "shows" && next.after && !exists.has(objectRefKey(objects[object]!))
  if (!gone) return { object, after: next.after }
  return object + 1 < objects.length ? { object: object + 1, after: null } : null
}
