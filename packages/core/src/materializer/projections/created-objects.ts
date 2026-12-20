import type { MaterializerContext } from "../context"
import { type SourceReading, type WithdrawnObject, withdrawnObject } from "./source-entries"

/**
 * The objects a projection that removes what its dataset misses may have to withdraw: an edit
 * created them before the dataset was read, and the version, read whole by now, does not hold
 * them. The chunk that applies each one decides again from the object it locked.
 */
export async function* createdObjectsToWithdraw(
  context: Pick<MaterializerContext, "projectId" | "storage" | "batching">,
  input: { readonly objectTypeId: string; readonly editedBefore: string },
  reading: SourceReading
): AsyncIterable<WithdrawnObject> {
  const limit = context.batching.statePageRows
  let after: string | undefined

  while (true) {
    const page = await context.storage.ontology.sources.listCreatedObjects({
      projectId: context.projectId,
      ...input,
      ...(after === undefined ? {} : { after }),
      limit,
    })
    for (const ref of page) {
      const object = withdrawnObject(ref)
      if (!reading.holds(object.rootKey)) yield object
    }

    if (page.length < limit) return
    after = page[page.length - 1]!.primaryId
  }
}
