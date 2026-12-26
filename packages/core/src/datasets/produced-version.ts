import type { DatasetVersion, LakeStorage } from "../lake-storage/types"

/** The newest versions a lookup reads first, then four times as many. */
const LOOKUP_VERSIONS = 200
/** How far writers' clocks may disagree on when a version committed. */
const LOOKUP_CLOCK_SKEW_MS = 60_000

export interface FindProducedVersionInput {
  readonly lakeStorage: Pick<LakeStorage, "listVersions">
  readonly datasetId: string
  /** The producer that may have committed, and what any commit of its says about itself. */
  readonly producer: {
    readonly kind: "sync" | "pipeline" | "ingest"
    readonly runId: string
    readonly stepId?: string
  }
  /** Started no later than the commit could have landed. */
  readonly since: Date
}

/**
 * A dataset's versions, newest first, for as long as the caller asks: the window widens until it gets
 * there. An answer of "no" that hadn't read that far could write the same data twice. One committed
 * meanwhile may give a version twice, never leave one out.
 */
export async function* newestVersions(
  lakeStorage: Pick<LakeStorage, "listVersions">,
  datasetId: string
): AsyncGenerator<DatasetVersion, void> {
  let read = 0

  for (let limit = LOOKUP_VERSIONS; ; limit *= 4) {
    const versions = await lakeStorage.listVersions(datasetId, limit)
    yield* versions.slice(read)

    if (versions.length < limit) return
    read = versions.length
  }
}

/**
 * Whether a producer's commit landed, for one that cannot remember: a lake commit and the record
 * of it are not one transaction, so whoever takes over after a crash asks the lake. Reads the
 * dataset's versions back to `since`.
 */
export async function findProducedVersion(
  input: FindProducedVersionInput
): Promise<DatasetVersion | null> {
  const { datasetId, producer } = input
  const oldestPossible = input.since.getTime() - LOOKUP_CLOCK_SKEW_MS

  for await (const version of newestVersions(input.lakeStorage, datasetId)) {
    if (isProducedBy(version, producer)) return version

    if (version.createdAt.getTime() < oldestPossible) return null
  }
  return null
}

function isProducedBy(
  version: DatasetVersion,
  producer: FindProducedVersionInput["producer"]
): boolean {
  return (
    version.producer?.kind === producer.kind &&
    version.producer.runId === producer.runId &&
    version.producer.stepId === producer.stepId
  )
}
