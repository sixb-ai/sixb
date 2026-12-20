import type {
  EditCommitResult,
  EffectiveLinkChange,
  OntologyEditOperation,
} from "../../materialization/model"
import { linkRefKey } from "../../materialization/refs"
import type { MaterializationSession } from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { linkWork } from "../effective/links"
import { applyStagedWork, stageWorkBounded } from "../execution/work-executor"
import type { TimedCommitIdentity } from "../shared/identity"
import { followedObjects, followingLinks, planFollowingLinks } from "./following-links"
import { stageEditPlan } from "./plan"
import type { EditWorkingState } from "./working-state"

/**
 * Writes what the operations changed: the objects and links they name, then the links that follow
 * the objects they brought or took away.
 *
 * Those links are written by parts, since an object can have hundreds of thousands: the commit reads
 * one, writes it with its events, and forgets it before the next. It stays one commit: others see
 * every part, or none.
 */
export async function applyEditPlan(
  context: MaterializerContext,
  storage: MaterializerTransaction,
  session: MaterializationSession,
  input: {
    readonly operations: readonly OntologyEditOperation[]
    readonly state: EditWorkingState
    readonly identity: TimedCommitIdentity
    readonly readUniqueValues: boolean
  }
): Promise<Pick<EditCommitResult, "changes" | "eventCount">> {
  const { operations, state, identity, readUniqueValues } = input
  const { materializations } = storage.ontology
  const named = await stageEditPlan(context, materializations, session, state, identity)
  const objects = followedObjects(context.ontology, operations, state.objects)

  const mostLinks = context.batching.editPartLinks
  const part = new Set<string>()
  const followed: EffectiveLinkChange[] = []
  let omittedLinks = 0
  let eventCount = 0

  const pages = followingLinks(context, materializations, session, { objects, named: state.links })
  for await (const page of pages) {
    if (part.size > 0 && part.size + page.length > mostLinks) {
      const options = { readUniqueValues, continues: true }
      eventCount += await applyStagedWork(context, storage, session, options)
      part.clear()
    }

    const links = page.filter((ref) => !part.has(linkRefKey(ref)))
    for (const ref of links) part.add(linkRefKey(ref))
    context.observeCoreBuffer?.("edits.following-links", part.size)

    const changes = await planFollowingLinks(context, materializations, session, {
      links,
      objects,
      identity,
    })
    const work = changes.flatMap((change) => linkWork(context, change))
    await stageWorkBounded(context, materializations, session, work)

    const listed = changes.slice(0, mostLinks - followed.length)
    followed.push(...listed)
    omittedLinks += changes.length - listed.length
  }
  eventCount += await applyStagedWork(context, storage, session, { readUniqueValues })

  return {
    eventCount,
    changes: {
      objects: named.objects,
      links: [...named.links, ...followed],
      ...(omittedLinks > 0 ? { omittedLinks } : {}),
    },
  }
}
