import { MaterializationValidationError } from "../../materialization/errors"

export interface MaterializationBatching {
  readonly sourceStageRows: number
  readonly sourceStageBytes: number
  readonly statePageRows: number
  readonly planChunkRows: number
  readonly planChunkBytes: number
  /**
   * Stale identities a projection commit plans again inside its own transaction. A refresh that
   * finds more gives them back to a round outside it.
   */
  readonly transactionReplanRows: number
  /** Roots one commit of a projection changes at most. */
  readonly projectionChunkRows: number
  /** What they assert, at most: a chunk of wide objects holds fewer. One object is never split. */
  readonly projectionChunkBytes: number
  /** Links around the objects one commit creates or deletes, past which it is split in two. */
  readonly projectionChunkLinks: number
  /** Commits of one projection run in progress at once. */
  readonly projectionChunksInFlight: number
}

export const DEFAULT_MATERIALIZATION_BATCHING: MaterializationBatching = Object.freeze({
  // Source staging pays execution fencing, manifest locking, conflict reconciliation, and one
  // provider transaction per chunk. Two thousand rows cuts that fixed cost without the large RSS
  // increase observed when every materialization boundary was raised to five thousand.
  sourceStageRows: 2_000,
  sourceStageBytes: 4 * 1024 * 1024,
  statePageRows: 1_000,
  planChunkRows: 1_000,
  planChunkBytes: 4 * 1024 * 1024,
  // One state page: a few hundred milliseconds of planning while the commit holds its locks.
  transactionReplanRows: 1_000,
  projectionChunkRows: 1_000,
  projectionChunkBytes: 4 * 1024 * 1024,
  projectionChunkLinks: 20_000,
  projectionChunksInFlight: 2,
})

/** Internal test/provider override. Application configuration never exposes these chunk targets. */
export function resolveMaterializationBatching(
  overrides: Partial<MaterializationBatching> = {}
): MaterializationBatching {
  const resolved = { ...DEFAULT_MATERIALIZATION_BATCHING, ...overrides }
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new MaterializationValidationError(
        `Materialization batching '${name}' must be a positive safe integer.`
      )
    }
  }
  return Object.freeze(resolved)
}
