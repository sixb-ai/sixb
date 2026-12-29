import type {
  ArtifactRestorePointRecord,
  ArtifactStorage,
  ArtifactVersionRecord,
} from "../storage/artifacts/types"

/** A restore point's name among an artifact's versions: `r` and the revision it holds. */
export type ArtifactRestorePointRef = `r${number}`

/** What names one state of an artifact: a version by its number, or a restore point, as `r12`. */
export type ArtifactVersionRef = number | ArtifactRestorePointRef

/** The revision a ref names a restore point by; `null` for a version's number. */
export function restorePointRevision(ref: ArtifactVersionRef): number | null {
  return typeof ref === "number" ? null : Number(ref.slice(1))
}

/** Reads a ref as an address writes it, `2` or `r12`; `null` for anything else. */
export function parseArtifactVersionRef(value: string): ArtifactVersionRef | null {
  if (!/^r?[1-9]\d{0,8}$/.test(value)) return null
  return value.startsWith("r") ? `r${Number(value.slice(1))}` : Number(value)
}

/** What names a version read earlier, so reading it again finds the same one. */
export function artifactVersionRef(version: {
  readonly version: number
  readonly revision: number
  readonly restorePoint?: unknown
}): ArtifactVersionRef {
  return version.restorePoint ? `r${version.revision}` : version.version
}

/** One state of an artifact, by its ref: a version, or a restore point read as one. */
export async function readArtifactVersion(
  storage: Pick<ArtifactStorage, "getRestorePoint" | "getVersion">,
  input: { readonly projectId: string; readonly artifactId: string },
  ref: ArtifactVersionRef
): Promise<ArtifactVersionRecord | null> {
  const { projectId, artifactId } = input
  const revision = restorePointRevision(ref)
  if (revision === null) {
    return storage.getVersion({ projectId, artifactId, version: ref as number })
  }

  const point = await storage.getRestorePoint({ projectId, artifactId, revision })
  if (!point) return null
  return restorePointVersion(
    point,
    await storage.getVersion({ projectId, artifactId, version: point.version })
  )
}

/**
 * A restore point as the version it was taken of held it then. `version` is that version now, for
 * when it was opened, and who created it if it already was; undoing a turn may have taken it away.
 */
function restorePointVersion(
  point: ArtifactRestorePointRecord,
  version: ArtifactVersionRecord | null
): ArtifactVersionRecord {
  const { frozen, reason, turnRunId: _turnRunId, createdAt, ...content } = point
  return {
    ...content,
    createdAt: version?.createdAt ?? point.updatedAt,
    ...(frozen && version?.frozenAt
      ? { frozenAt: version.frozenAt, frozenBy: version.frozenBy }
      : {}),
    restorePoint: { reason, createdAt },
  }
}
