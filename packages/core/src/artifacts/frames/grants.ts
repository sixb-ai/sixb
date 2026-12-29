import { createHash, randomBytes } from "node:crypto"
import type {
  ArtifactFrameTarget,
  ArtifactStorage,
  ArtifactVersionRecord,
} from "../../storage/artifacts/types"
import { parseArtifactAddress } from "../address"
import { CANVAS_FILE } from "../canvas"
import { ArtifactRequestError } from "../errors"
import { readArtifactVersion } from "../version-ref"
import { frameLayout } from "./entries"

/** Path prefix of the route that serves a version's files to its frame. */
export const ARTIFACT_FRAME_ROUTE_PREFIX = "/api/artifact-frames/"

/** A frame link lasts an hour; the app asks for a new one before it runs out. */
const FRAME_LIFETIME_MS = 60 * 60 * 1000
/** 32 random bytes in base64url. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

export interface ArtifactFrame {
  /** The frame's base, ending in `/`: the version's files are served under it by their paths. */
  readonly path: string
  readonly expiresAt: Date
  /** What it may show from other artifacts. */
  readonly targets: readonly ArtifactFrameTarget[]
}

type ReadArtifactVersion = (
  artifactId: string,
  version: number | "latest"
) => Promise<ArtifactVersionRecord | null>

/**
 * Issues a link that serves a version, as its files are now, to a sandboxed frame, with the files it
 * embeds from other artifacts that `read` finds. The token in the link is the credential: only its
 * hash is stored. Whoever asks must already have been allowed to read the version, and `read`
 * reads as them. Only a kind with a frame layout opens in one, since the frame serves its entry as
 * a page.
 */
export async function createArtifactFrame(input: {
  readonly projectId: string
  readonly storage: ArtifactStorage
  readonly version: ArtifactVersionRecord
  readonly read?: ReadArtifactVersion
  readonly now?: Date
}): Promise<ArtifactFrame> {
  const { version } = input
  if (!frameLayout(version)) {
    throw new ArtifactRequestError(
      "artifact_kind_mismatch",
      `[Sixb] '${version.artifactId}' is a ${version.outline.kind}, which does not open in a frame. Read its files instead.`
    )
  }
  const createdAt = input.now ?? new Date()
  const expiresAt = new Date(createdAt.getTime() + FRAME_LIFETIME_MS)
  const token = randomBytes(32).toString("base64url")
  const targets = input.read ? await frameTargets(version, input.read) : []
  await input.storage.createFrameGrant({
    projectId: input.projectId,
    tokenHash: hashToken(token),
    artifactId: version.artifactId,
    version: version.version,
    ...(version.restorePoint ? { restorePoint: version.revision } : {}),
    filesDigest: frameFilesDigest(version),
    targets,
    createdAt,
    expiresAt,
  })
  return { path: `${ARTIFACT_FRAME_ROUTE_PREFIX}${token}/`, expiresAt, targets }
}

/**
 * The files from other artifacts a version's frame may show its reader: each file it embeds
 * (`<img src="artifact:…/figure.svg">`) that `read`, as the reader, finds. A pinned address shows
 * the created version it names, which never changes; an unpinned one follows its artifact's latest
 * version as it changes, the way the app shows it. A chart, range, or section is drawn by the app
 * over the frame, under the reader's own session, and needs nothing here.
 */
async function frameTargets(
  version: ArtifactVersionRecord,
  read: ReadArtifactVersion
): Promise<ArtifactFrameTarget[]> {
  const targets: ArtifactFrameTarget[] = []
  for (const reference of version.references) {
    if (
      reference.as !== "embed" ||
      targets.some((target) => target.address === reference.address)
    ) {
      continue
    }
    const address = parseArtifactAddress(reference.address)
    if (!address?.path) continue
    const target = await read(address.artifactId, address.version ?? "latest").catch(() => null)
    if (!target?.files.some((file) => file.path === address.path)) continue
    targets.push({
      address: reference.address,
      artifactId: target.artifactId,
      version: address.version ?? "latest",
    })
  }
  return targets
}

/**
 * What a frame link serves: its version, and what it may show from other artifacts; `null` once
 * the link is unknown, expired, or its version gone or its files changed since, so a frame never
 * mixes two contents, and for a kind that does not open in a frame. A canvas written again with
 * only its items moved serves the same files, so its boards keep running.
 */
export async function resolveArtifactFrame(input: {
  readonly projectId: string
  readonly storage: ArtifactStorage
  readonly token: string
  readonly now?: Date
}): Promise<{
  readonly version: ArtifactVersionRecord
  readonly targets: readonly ArtifactFrameTarget[]
} | null> {
  if (!TOKEN_PATTERN.test(input.token)) return null
  const grant = await input.storage.findFrameGrant({
    projectId: input.projectId,
    tokenHash: hashToken(input.token),
  })
  if (!grant || grant.expiresAt <= (input.now ?? new Date())) return null
  const version = await readArtifactVersion(
    input.storage,
    { projectId: input.projectId, artifactId: grant.artifactId },
    grant.restorePoint === undefined ? grant.version : `r${grant.restorePoint}`
  )
  if (!version || frameFilesDigest(version) !== grant.filesDigest) return null

  return frameLayout(version) ? { version, targets: grant.targets } : null
}

/**
 * The files a version's frame serves, as a SHA-256 hex of their paths and digests. A canvas's
 * `canvas.json` is left out: no board loads it, and a canvas edited live writes it every few
 * seconds.
 */
function frameFilesDigest(version: ArtifactVersionRecord): string {
  const served = version.files
    .filter((entry) => version.outline.kind !== "canvas" || entry.path !== CANVAS_FILE)
    .map((entry) => [entry.path, entry.file.digest] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return createHash("sha256").update(JSON.stringify(served)).digest("hex")
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}
