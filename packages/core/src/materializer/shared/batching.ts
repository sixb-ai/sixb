import { MaterializationValidationError } from "../../materialization/errors"

export interface MaterializationBatching {
  readonly statePageRows: number
  readonly planChunkRows: number
  readonly planChunkBytes: number
  /**
   * Links around the objects an edit brings or takes away that it holds in memory: it writes them
   * by parts of this size, in its one commit.
   */
  readonly editPartLinks: number
  /** Roots one commit of a projection changes at most. */
  readonly projectionChunkRows: number
  /**
   * How long one commit of a projection should take: an edit of one of its objects waits for it.
   * Past this, the next ones take fewer roots and links.
   */
  readonly projectionChunkMillis: number
  /** What they assert, at most: a chunk of wide objects holds fewer. One object is never split. */
  readonly projectionChunkBytes: number
  /** Links around the objects it brings or takes away that one commit changes at most. */
  readonly projectionChunkLinks: number
  /** Commits of one projection run in progress at once. */
  readonly projectionChunksInFlight: number
  /**
   * What a run holds in memory, of the entries it sets aside and of the roots it compares a whole
   * version with, before each goes to a temporary file.
   */
  readonly projectionSpillBytes: number
  /** Objects that may exchange unique values in one circle, in one commit then. */
  readonly projectionCircleRows: number
  /** What those objects may weigh. */
  readonly projectionCircleBytes: number
}

export const DEFAULT_MATERIALIZATION_BATCHING: MaterializationBatching = Object.freeze({
  statePageRows: 1_000,
  planChunkRows: 1_000,
  planChunkBytes: 4 * 1024 * 1024,
  editPartLinks: 5_000,
  projectionChunkRows: 1_000,
  projectionChunkMillis: 2_000,
  projectionChunkBytes: 4 * 1024 * 1024,
  projectionChunkLinks: 5_000,
  projectionChunksInFlight: 2,
  projectionSpillBytes: 32 * 1024 * 1024,
  projectionCircleRows: 20_000,
  projectionCircleBytes: 64 * 1024 * 1024,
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
