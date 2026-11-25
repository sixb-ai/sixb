import { createHash, randomBytes, randomUUID } from "node:crypto"
import type {
  LakeBranchFilesPage,
  LakeFile,
  LakeForks,
  LakeSliceVersion,
  ListLakeBranchFilesInput,
} from "../lake-storage/forks"
import type { DatasetVersionRef, LakeStorage } from "../lake-storage/types"
import type { DefinitionCatalog } from "../runtime/definitions"
import type {
  LakeSliceCredentialMinter,
  LakeSliceRecord,
  LakeSliceStorage,
  Storage,
} from "../storage"
import type { DatasetDefinition } from "./types"

/**
 * A branch reads production's datasets in place: production cuts a slice of its lake's catalog
 * for the person who opens the branch, and serves the files of that slice to a short-lived token.
 *
 * The slice holds every dataset production declares, at its version as of the point, whatever
 * that person reads: opening a branch takes a grant that trusts them with all of production's
 * data, and whoever cuts or renews a slice checks it (`branches/copy.ts`, `branches/credential.ts`).
 */

/** Path prefix of the production route that serves a slice's files. */
export const LAKE_SLICE_FILES_ROUTE_PREFIX = "/api/lake/slice-files/"

/** Path prefix of the production route that keeps the files a branch writes to its lake. */
export const LAKE_BRANCH_FILES_ROUTE_PREFIX = "/api/lake/branch-files/"

/**
 * How long a slice stays live after its last token expired (or after it was cut, with none): as
 * long as a branch may go unopened. Production keeps its versions and its files that long.
 */
export const LAKE_SLICE_KEEP_MS = 14 * 24 * 60 * 60_000

/**
 * How long a branch's copy may go unconfirmed: long enough to stream and spool the largest copy.
 * Past it, the slice of a copy its branch never confirmed holding is no longer live.
 */
export const UNRECEIVED_COPY_LIVES_MS = 60 * 60_000

/** Whether a slice is a branch's copy that its branch never confirmed, and its grace is over. */
export function isUnreceivedCopy(slice: LakeSliceRecord, now = new Date()): boolean {
  return (
    slice.credentialHash !== undefined &&
    slice.receivedAt === undefined &&
    slice.createdAt.getTime() + UNRECEIVED_COPY_LIVES_MS <= now.getTime()
  )
}

const DEFAULT_TOKEN_EXPIRY_MS = 15 * 60_000
const LONGEST_TOKEN_EXPIRY_MS = 24 * 60 * 60_000
/** 32 random bytes in base64url. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

/** What a branch's lake holds of production's. */
export interface LakeSlice {
  /** The slice's record, which its tokens are issued for. */
  readonly id: string
  /** The point in the lake's history the slice was cut at. */
  readonly point: string
  /** Each dataset that has a version at the point, at that version. */
  readonly versions: readonly DatasetVersionRef[]
}

export interface LakeSliceToken {
  readonly token: string
  readonly expiresAt: Date
}

export interface WriteLakeSliceOptions {
  /** The person the slice is cut for: its record names them. */
  readonly userId: string
  readonly point: string
  /** A local file the slice's catalog is written to. */
  readonly path: string
  /** The branch the slice is for. */
  readonly branch: string
  /**
   * Versions to hold instead of a dataset's latest at the point, one per dataset, such as the one
   * a projection applied to the objects the branch copied: the branch's projection then continues
   * from it.
   */
  readonly pinned?: readonly DatasetVersionRef[]
  /** SHA-256 of the branch's credential, recorded with the slice it reads production for. */
  readonly credentialHash?: string
  /** The groups the credential reads with at most: those the copy read with. */
  readonly credentialGroupIds?: readonly string[]
  /** What the person signed in with: the credential dies when it is revoked or signed out. */
  readonly credentialMintedBy?: LakeSliceCredentialMinter
}

export interface IssueLakeSliceTokenInput {
  /** The slice, as `writeLakeSlice` returned it. */
  readonly sliceId: string
  /** Defaults to 15 minutes. At most a day. */
  readonly expiresInMs?: number
}

export type LakeSliceFileResult =
  | { readonly kind: "file"; readonly file: LakeFile }
  /** The token is unknown or expired: the branch asks for a new one. */
  | { readonly kind: "unauthorized" }
  /** No file of the slice has this path. */
  | { readonly kind: "not_found" }
  /** This production cannot serve branches: its providers lack what it takes. */
  | { readonly kind: "unavailable"; readonly message: string }

/**
 * The files a branch wrote, as its slice token reaches them: under the slice's own prefix, never
 * another's. Paths are relative to that prefix.
 */
export interface SliceBranchFiles {
  open(path: string): Promise<LakeFile | null>
  write(path: string, body: ReadableStream<Uint8Array>): Promise<void>
  delete(path: string): Promise<void>
  list(input: ListLakeBranchFilesInput): Promise<LakeBranchFilesPage>
}

export type LakeBranchFilesAccess =
  | { readonly kind: "files"; readonly files: SliceBranchFiles }
  /** The token is unknown or expired: the branch asks for a new one. */
  | { readonly kind: "unauthorized" }
  /** This production cannot keep a branch's files: its providers lack what it takes. */
  | { readonly kind: "unavailable"; readonly message: string }

/** What production's side of a branch reads. */
export interface LakeSliceHost {
  readonly id: string
  readonly lakeStorage: Pick<LakeStorage, "forks" | "fork">
  readonly storage: Pick<Storage, "lakeSlices">
}

/** What production cuts a slice from: its lake and the datasets it declares. */
export interface LakeSliceCutHost extends LakeSliceHost {
  readonly lakeStorage: Pick<LakeStorage, "forks" | "fork" | "getVersion">
  readonly definitions: { readonly datasets: Pick<DefinitionCatalog<DatasetDefinition>, "list"> }
}

/**
 * The lake's position now. Take it right after the snapshot of the objects began: every dataset
 * version an object was derived from is then at or before it.
 */
export async function currentLakePoint(host: LakeSliceHost): Promise<string> {
  return requireForks(host).currentPoint()
}

/**
 * Cuts the slice of every dataset at `point`, writes its catalog to the local file `path`, and
 * records it. The record, with the exact files the slice serves, is written before the cut writes
 * any of them: production's retention holds those files, and keeps the copies, from that moment.
 * A cut that fails leaves no record.
 */
export async function writeLakeSlice(
  host: LakeSliceCutHost,
  input: WriteLakeSliceOptions
): Promise<LakeSlice> {
  const forks = requireForks(host)
  const slices = requireSlices(host)
  if (input.userId.trim().length === 0) {
    throw new Error("[Sixb] A lake slice is cut for a person: name the user it is for.")
  }
  if (input.branch.trim().length === 0) {
    throw new Error("[Sixb] A lake slice needs the name of the branch it is for.")
  }

  const datasets = host.definitions.datasets.list()
  const versions = await forks.versionsAt({
    point: input.point,
    datasetIds: datasets.map((dataset) => dataset.id),
  })

  const pinned = pinnedVersions(input.pinned ?? [], datasets)
  const held: LakeSliceVersion[] = []
  for (const dataset of datasets) {
    const pin = pinned.get(dataset.id)
    const version =
      pin === undefined
        ? versions.get(dataset.id)
        : await host.lakeStorage.getVersion(dataset.id, pin)

    if (pin !== undefined && !version) {
      throw new Error(
        `[Sixb] The slice pins version '${pin}' of '${dataset.id}', which no longer exists. Take the version the projection applies now.`
      )
    }
    if (!version) continue

    held.push({
      datasetId: dataset.id,
      versionId: version.versionId,
      ...(version.producer === undefined ? {} : { producer: version.producer }),
    })
  }

  const id = `lakeslice_${randomUUID()}`
  const refs = held.map(({ datasetId, versionId }) => ({ datasetId, versionId }))
  let recorded = false
  try {
    await forks.writeSlice({
      point: input.point,
      versions: held,
      path: input.path,
      record: async (files) => {
        await slices.create({
          id,
          projectId: host.id,
          userId: input.userId,
          branch: input.branch,
          ...(input.credentialHash ? { credentialHash: input.credentialHash } : {}),
          ...(input.credentialGroupIds ? { credentialGroupIds: input.credentialGroupIds } : {}),
          ...(input.credentialMintedBy ? { credentialMintedBy: input.credentialMintedBy } : {}),
          point: input.point,
          versions: refs,
          files: [...files],
          createdAt: new Date(),
        })
        recorded = true
      },
    })
  } catch (error) {
    if (recorded) await slices.delete({ projectId: host.id, id })
    throw error
  }

  return { id, point: input.point, versions: refs }
}

/**
 * Issues a token that reads the files of a slice. It checks nothing of the slice's person: its
 * caller does, as cutting the slice or authorizing the branch's credential (`branches/credential.ts`).
 */
export async function issueLakeSliceToken(
  host: LakeSliceHost,
  input: IssueLakeSliceTokenInput
): Promise<LakeSliceToken> {
  requireForks(host)
  const slices = requireSlices(host)

  const slice = await slices.get({ projectId: host.id, id: input.sliceId })
  if (!slice) {
    throw new Error(`[Sixb] There is no lake slice '${input.sliceId}'. Take a new slice.`)
  }

  const createdAt = new Date()
  const expiresAt = new Date(createdAt.getTime() + tokenExpiry(input.expiresInMs))
  const token = randomBytes(32).toString("base64url")
  await slices.createGrant({
    id: `lakeslicegrant_${randomUUID()}`,
    projectId: host.id,
    tokenHash: hashToken(token),
    sliceId: slice.id,
    createdAt,
    expiresAt,
  })

  return { token, expiresAt }
}

/** The file a token may read at `path`, if any: one its slice recorded serving. */
export async function openLakeSliceFile(
  host: LakeSliceHost,
  input: { readonly token: string; readonly path: string }
): Promise<LakeSliceFileResult> {
  const forks = host.lakeStorage.forks
  const slices = host.storage.lakeSlices
  if (!forks) return { kind: "unavailable", message: NO_FORKS }
  if (!slices) return { kind: "unavailable", message: NO_SLICES }

  const sliceId = await grantedSlice(slices, host.id, input.token)
  if (sliceId === null) return { kind: "unauthorized" }

  const files = await sliceFiles(slices, host.id, sliceId)
  if (!files.has(input.path)) return { kind: "not_found" }

  const file = await forks.openFile(input.path)
  return file ? { kind: "file", file } : { kind: "not_found" }
}

/**
 * The files a token's branch wrote: those under its slice's own prefix, for as long as the token
 * lasts. Reading, writing and deleting them is all a branch does with production's storage.
 */
export async function openLakeBranchFiles(
  host: LakeSliceHost,
  input: { readonly token: string }
): Promise<LakeBranchFilesAccess> {
  const forks = host.lakeStorage.forks
  const slices = host.storage.lakeSlices
  if (!forks || host.lakeStorage.fork) return { kind: "unavailable", message: NO_BRANCH_FILES }
  if (!slices) return { kind: "unavailable", message: NO_SLICES }

  const sliceId = await grantedSlice(slices, host.id, input.token)
  if (sliceId === null) return { kind: "unauthorized" }

  const { branchFiles } = forks
  const checked = (path: string) => assertBranchFilePath(path, "file")
  return {
    kind: "files",
    files: {
      open: async (path) => branchFiles.open(sliceId, checked(path)),
      write: async (path, body) => branchFiles.write(sliceId, checked(path), body),
      delete: async (path) => branchFiles.delete(sliceId, checked(path)),
      list: async (listing) =>
        branchFiles.list(sliceId, {
          ...listing,
          prefix: assertBranchFilePath(listing.prefix, "prefix"),
        }),
    },
  }
}

/** A path a branch names that is not one under its slice's prefix. */
export class LakeBranchFilePathError extends Error {
  readonly name = "LakeBranchFilePathError"
}

/**
 * A file's path under the slice's prefix: segments that are neither empty, `.` nor `..`. A prefix
 * may also be empty or end with `/`.
 */
function assertBranchFilePath(path: string, kind: "file" | "prefix"): string {
  const segments = (kind === "prefix" && path.endsWith("/") ? path.slice(0, -1) : path).split("/")
  const empty = kind === "prefix" && path === ""
  if (
    !empty &&
    (path.length > 1024 ||
      /[\\\u0000-\u001f\u007f]/.test(path) ||
      segments.some((segment) => segment === "" || segment === "." || segment === ".."))
  ) {
    throw new LakeBranchFilePathError(
      `[Sixb] '${path}' is not a path under the branch's own files. Name a file of the branch, such as 'main/orders/data.parquet'.`
    )
  }
  return path
}

/** The slice an unexpired token was issued for, or null. */
async function grantedSlice(
  slices: LakeSliceStorage,
  projectId: string,
  token: string
): Promise<string | null> {
  if (!TOKEN_PATTERN.test(token)) return null

  const grant = await slices.findGrantByTokenHash({ projectId, tokenHash: hashToken(token) })
  if (!grant || grant.expiresAt.getTime() <= Date.now()) return null
  return grant.sliceId
}

/**
 * The slices a branch may still open: cut, or holding a token, less than `LAKE_SLICE_KEEP_MS`
 * ago, less a copy no branch confirmed. Production's retention keeps their versions and files.
 */
export async function liveLakeSlices(
  host: Pick<LakeSliceHost, "id" | "storage">
): Promise<readonly LakeSliceRecord[]> {
  const now = new Date()
  const live =
    (await host.storage.lakeSlices?.listLive({
      projectId: host.id,
      liveAfter: new Date(now.getTime() - LAKE_SLICE_KEEP_MS),
    })) ?? []
  return live.filter((slice) => !isUnreceivedCopy(slice, now))
}

/**
 * Deletes the files production made for slices no branch may still open, and those such branches
 * wrote. Returns how many.
 */
export async function releaseLakeSliceFiles(host: LakeSliceHost): Promise<number> {
  const forks = host.lakeStorage.forks
  // A branch's lake cuts no slice: it has no file made for one, and production's are not its own.
  if (!forks || host.lakeStorage.fork || !host.storage.lakeSlices) return 0

  const live = await liveLakeSlices(host)
  return forks.releaseFiles({
    liveSlices: live.map((slice) => ({ id: slice.id, files: slice.files })),
  })
}

/** One version per declared dataset: a slice holds a single version of each. */
function pinnedVersions(
  pins: readonly DatasetVersionRef[],
  datasets: readonly { readonly id: string }[]
): ReadonlyMap<string, string> {
  const pinned = new Map<string, string>()
  for (const { datasetId, versionId } of pins) {
    const earlier = pinned.get(datasetId)
    if (earlier !== undefined && earlier !== versionId) {
      throw new Error(
        `[Sixb] The slice pins '${datasetId}' at both '${earlier}' and '${versionId}'. A slice holds one version of each dataset: pin one.`
      )
    }
    if (!datasets.some((dataset) => dataset.id === datasetId)) {
      throw new Error(
        `[Sixb] The slice pins '${datasetId}', which production does not declare. Pin only its datasets.`
      )
    }
    pinned.set(datasetId, versionId)
  }

  return pinned
}

/**
 * Deletes a slice, its tokens and the files its branch wrote, such as a slice whose branch was
 * never made or is gone: its versions and copies are released by the next retention pass instead
 * of two weeks later. Deleting a missing slice does nothing.
 *
 * The tokens go first, so no new request of the branch is accepted. A write accepted before may
 * still land after the files went, and a file that cannot be deleted now stays: retention deletes
 * the files of a slice that is gone once they are an hour old.
 *
 * With `branch`, a slice production cut for another branch is left as it is: an id a branch's
 * row holds came from what the branch's own code reported, and may name another branch's slice.
 */
export async function dropLakeSlice(
  host: LakeSliceHost,
  sliceId: string,
  options: { readonly branch?: string } = {}
): Promise<void> {
  const slices = requireSlices(host)
  if (options.branch !== undefined) {
    const slice = await slices.get({ projectId: host.id, id: sliceId })
    if (slice && slice.branch !== options.branch) return
  }

  await slices.delete({ projectId: host.id, id: sliceId })

  const forks = host.lakeStorage.forks
  if (!forks || host.lakeStorage.fork) return

  try {
    await forks.branchFiles.drop(sliceId)
  } catch (error) {
    console.warn(
      `[Sixb] The files branch slice '${sliceId}' wrote could not be deleted now; lake retention deletes them later. ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

// A slice's files never change, and every request of a scan asks for them: kept for the last
// slices asked about.
const LISTED_SLICES_KEPT = 64
const listedFiles = new WeakMap<LakeSliceStorage, Map<string, Promise<ReadonlySet<string>>>>()

function sliceFiles(
  slices: LakeSliceStorage,
  projectId: string,
  sliceId: string
): Promise<ReadonlySet<string>> {
  let listed = listedFiles.get(slices)
  if (!listed) {
    listed = new Map()
    listedFiles.set(slices, listed)
  }

  const cached = listed.get(sliceId)
  if (cached) return cached

  const files = slices
    .get({ projectId, id: sliceId })
    .then((slice): ReadonlySet<string> => new Set(slice?.files ?? []))
  listed.set(sliceId, files)
  files.catch(() => listed.delete(sliceId))
  if (listed.size > LISTED_SLICES_KEPT) listed.delete(listed.keys().next().value as string)
  return files
}

const NO_FORKS =
  "[Sixb] This lake provider cannot be read from a branch. Use @sixb/ducklake for production's lake."
const NO_BRANCH_FILES =
  "[Sixb] This lake cannot keep a branch's files. Use @sixb/ducklake for production's lake, and keep branches on production."
const NO_SLICES =
  "[Sixb] A branch reads production's lake through slices kept in storage.lakeSlices, which this storage does not provide. Use @sixb/pg or @sixb/sqlite."

function requireForks(host: LakeSliceHost): LakeForks {
  if (!host.lakeStorage.forks) throw new Error(NO_FORKS)
  return host.lakeStorage.forks
}

function requireSlices(host: Pick<LakeSliceHost, "storage">): LakeSliceStorage {
  if (!host.storage.lakeSlices) throw new Error(NO_SLICES)
  return host.storage.lakeSlices
}

function tokenExpiry(expiresInMs: number | undefined): number {
  const value = expiresInMs ?? DEFAULT_TOKEN_EXPIRY_MS
  if (!Number.isSafeInteger(value) || value <= 0 || value > LONGEST_TOKEN_EXPIRY_MS) {
    throw new Error("[Sixb] A lake slice token lasts a positive whole number of ms, at most a day.")
  }
  return value
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}
