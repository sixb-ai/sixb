import type { EventDraft } from "../events/types"
import type { DatasetProducer, DatasetVersion } from "../lake-storage"

/**
 * A lake commit, which no transaction of storage spans: it is said once the version is there,
 * keyed by dataset and version, so that whoever finds it again says it once.
 */
export function datasetVersionCommittedEvent(
  version: DatasetVersion,
  producer: DatasetProducer
): EventDraft {
  const { datasetId, versionId } = version

  return {
    type: "dataset.version.committed",
    idempotencyKey: `dataset.version.committed:${datasetId}:${versionId}`,
    payload: {
      datasetId,
      versionId,
      createdAt: version.createdAt.toISOString(),
      producer,
      rowsChanged: version.rowsChanged,
      lineageChanged: version.lineageChanged,
    },
  }
}
