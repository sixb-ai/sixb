import type { Storage } from "../storage/types"

const productionStorages = new WeakMap<object, Storage>()

/**
 * Hands a host on a branch production's own storage, which createSixb() was given and opened the
 * branch from. The host reaches only its connections through it, and only for a writeback its
 * request runs for real (`simulate: false`): the connection stays production's, which refreshes
 * its token, and the branch stores nothing of it.
 */
export function attachProductionStorage(host: object, storage: Storage): void {
  productionStorages.set(host, storage)
}

/** Production's storage, for a host on a branch that was handed it. */
export function productionStorageOf(host: object): Storage | undefined {
  return productionStorages.get(host)
}
