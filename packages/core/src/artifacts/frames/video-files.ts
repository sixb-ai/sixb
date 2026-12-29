import type {
  ArtifactFile,
  ArtifactFrameTarget,
  ArtifactMediaRecord,
  ArtifactStorage,
  ArtifactVersionRecord,
} from "../../storage/artifacts/types"
import { parseArtifactAddress } from "../address"
import { isMediaFile } from "../media/media"
import { FRAME_REFERENCE_PREFIX } from "./assets"

/**
 * The files a video's frame plays, at the paths it serves them: the version's own, and each one a
 * target lends it under `__sixb/ref/`, with what is derived of each recording, by the digest of its
 * bytes. Only a file a target names is lent, so only one its reader may read.
 */
export async function videoFrameFiles(
  storage: ArtifactStorage,
  projectId: string,
  frame: {
    readonly version: ArtifactVersionRecord
    readonly targets: readonly ArtifactFrameTarget[]
  }
): Promise<{
  readonly files: readonly ArtifactFile[]
  readonly media: ReadonlyMap<string, ArtifactMediaRecord>
}> {
  const files = [...frame.version.files]
  for (const target of frame.targets) {
    const path = parseArtifactAddress(target.address)?.path
    const lender = path ? await frameLender(storage, projectId, target) : null
    const lent = lender?.files.find((candidate) => candidate.path === path)
    if (!lent) continue

    files.push({
      path: `${FRAME_REFERENCE_PREFIX}${target.artifactId}@${target.version}/${path}`,
      file: lent.file,
    })
  }
  const digests = new Set(files.filter(isMediaFile).map(({ file }) => file.digest))
  if (digests.size === 0) return { files, media: new Map() }

  const records = await storage.listMedia({ projectId, digests: [...digests] })
  return { files, media: new Map(records.map((record) => [record.digest, record])) }
}

/**
 * The version a target lends its files from: the created one a pinned address names, or the
 * lender's latest, as it is now.
 */
export async function frameLender(
  storage: ArtifactStorage,
  projectId: string,
  target: ArtifactFrameTarget
): Promise<ArtifactVersionRecord | null> {
  const { artifactId } = target
  const version =
    target.version === "latest"
      ? (await storage.get({ projectId, id: artifactId }))?.latestVersion
      : target.version
  if (version === undefined) return null

  return storage.getVersion({ projectId, artifactId, version })
}
