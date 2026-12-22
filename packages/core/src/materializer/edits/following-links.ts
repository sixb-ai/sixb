import type {
  EffectiveLinkChange,
  OntologyEditOperation,
  OntologyLinkRef,
  OntologyObjectRef,
} from "../../materialization/model"
import { linkRefKey, linkScopeKey, objectRefKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type { MaterializationSession, OntologyMaterializationStorage } from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import { planLink } from "../effective/links"
import { incidentLinkPages, loadState, readFarEnds } from "../effective/load-state"
import type { TimedCommitIdentity } from "../shared/identity"
import { isKnownLinkRef } from "./read-set"
import { type EditWorkingState, resolveObject } from "./working-state"

/** The objects whose links follow them, once the operations applied. */
export interface FollowedObjects {
  /** They exist from now on: every link something asserts of them shows, once its far end exists. */
  readonly appearing: readonly OntologyObjectRef[]
  /** They exist no more: every link they have goes. */
  readonly leaving: readonly OntologyObjectRef[]
  /** Whether each object the operations read exists now, by object key. */
  readonly exists: ReadonlyMap<string, boolean>
}

/** The objects these operations bring into existence, and those they take out of it. */
export function followedObjects(
  ontology: OntologyRegistry,
  operations: readonly OntologyEditOperation[],
  objects: EditWorkingState["objects"]
): FollowedObjects {
  const exists = new Map(
    [...objects].map(([key, working]) => [key, resolveObject(ontology, working) !== null])
  )
  const edited = new Set(
    operations.flatMap(({ ref }) => ("source" in ref ? [] : [objectRefKey(ref)]))
  )
  const refsOf = (exist: boolean) =>
    [...edited].flatMap((key) => {
      const working = objects.get(key)
      const changes = working && exists.get(key) === exist && (working.before !== null) !== exist
      return changes ? [working.ref] : []
    })

  return { appearing: refsOf(true), leaving: refsOf(false), exists }
}

/**
 * Pages of the links around those objects. A link between two of them can come twice. Those the
 * operations name are left out: they are planned with them.
 */
export async function* followingLinks(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  {
    objects: { appearing, leaving },
    named,
  }: {
    readonly objects: FollowedObjects
    readonly named: EditWorkingState["links"]
  }
): AsyncIterable<readonly OntologyLinkRef[]> {
  const limit = context.batching.editPartLinks
  const follows = (ref: OntologyLinkRef): boolean =>
    isKnownLinkRef(context.ontology, ref) &&
    !named.edges.has(linkRefKey(ref)) &&
    !named.slots.has(linkScopeKey(ref.source, ref.linkId))

  for (const [kind, objects] of [
    ["effective", leaving],
    ["asserted", appearing],
  ] as const) {
    for await (const page of incidentLinkPages(storage, session, { kind, objects, limit })) {
      yield page.filter(follows)
    }
  }
}

/** What happens to some of those links, decided from both their ends as the commit leaves them. */
export async function planFollowingLinks(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  input: {
    readonly links: readonly OntologyLinkRef[]
    readonly objects: FollowedObjects
    readonly identity: TimedCommitIdentity
  }
): Promise<EffectiveLinkChange[]> {
  if (input.links.length === 0) return []

  const { identity, objects } = input
  const { links } = await loadState(context, storage, session, {
    objects: [],
    links: [],
    linkScopes: [],
    points: [],
    incidentLinks: input.links,
  })
  const farEnds = await readFarEnds(context, storage, session, links, objects.exists)
  const exists = (key: string) => objects.exists.get(key) ?? farEnds.get(key) ?? false

  const commit = { id: identity.commitId, committedAt: identity.committedAt }
  return links.flatMap((link) => planLink(context, commit, link, link.source, exists) ?? [])
}
