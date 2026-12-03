import { createHash } from "node:crypto"
import { assertBranchName, type Branches } from "../provider-branches"
import { BlobStorageError } from "./errors"
import type {
  BlobStorage,
  DirectUploadBlobStorage,
  FileRef,
  PutBlobInput,
  RangeReadableBlobStorage,
} from "./types"
import { supportsDirectUpload, supportsRangeRead } from "./validation"

/** The object that marks a branch folder, at its root, beside `blobs/`. */
export const BLOB_BRANCH_MARKER = "branch.json"

const MAX_SLUG_LENGTH = 48

/**
 * What a provider does with its own folders. The branches built on it keep a branch's writes in
 * its folder, read the folder before main's files and refuse a name that does not fit.
 */
export interface BlobBranchFolders {
  /** Error prefix, such as `[BlobS3]`. */
  readonly label: string
  /** The storage the branches are made from. A branch reads it after its own folder. */
  readonly main: BlobStorage
  /** The provider rooted at a branch folder: everything it writes lands there. */
  open(folder: string): BlobStorage
  /** Writes the folder's marker. Returns false, writing nothing, when the folder already has one. */
  mark(folder: string, marker: string): Promise<boolean>
  /** The folder's marker, or null when it has none. */
  marker(folder: string): Promise<string | null>
  /** The folders under the branches root. Folders without a marker may be listed too. */
  folders(): Promise<readonly string[]>
  /**
   * Deletes everything in the folder, its marker last, so a drop cut short leaves a branch that is
   * still listed and can be dropped again. Deleting a folder that does not exist does nothing.
   */
  remove(folder: string): Promise<void>
}

/**
 * The folder of a branch: a readable slug of its name and a hash of the exact name, so two names
 * that slug alike, such as `feature/churn` and `feature-churn`, never share a folder.
 */
export function blobBranchFolder(name: string): string {
  assertBranchName(name, (message) => new BlobStorageError(`[BlobStorage] ${message}`))

  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, MAX_SLUG_LENGTH)
      .replace(/^-+|-+$/g, "") || "branch"
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 16)

  return `${slug}_${hash}`
}

/** `Branches<BlobStorage>` over a provider's folders. */
export function blobStorageBranches(folders: BlobBranchFolders): Branches<BlobStorage> {
  const { label } = folders

  const recordedName = async (folder: string): Promise<string | null> => {
    const marker = await folders.marker(folder)
    if (marker === null) {
      return null
    }

    const name = parseMarker(marker)

    // A marker whose name does not hash to its folder was not written here: ignore it.
    return name !== null && blobBranchFolder(name) === folder ? name : null
  }

  return {
    async create(name) {
      const folder = blobBranchFolder(name)
      const created = await folders.mark(folder, JSON.stringify({ name }))

      if (!created) {
        throw new BlobStorageError(
          `${label} Branch '${name}' already exists. Drop it first to start it again from main.`
        )
      }
    },

    async open(name) {
      const folder = blobBranchFolder(name)

      if ((await recordedName(folder)) !== name) {
        throw new BlobStorageError(`${label} Branch '${name}' does not exist. Create it first.`)
      }

      return readThroughBlobStorage(folders.open(folder), folders.main)
    },

    async list() {
      const names: string[] = []

      for (const folder of await folders.folders()) {
        const name = await recordedName(folder)
        if (name !== null) {
          names.push(name)
        }
      }

      return names.sort()
    },

    async drop(name) {
      await folders.remove(blobBranchFolder(name))
    },
  }
}

/**
 * A branch's storage: writes go to `branch` only, reads look there first, then in `main`. It has
 * the optional capabilities `branch` has, and none of `main`'s writes: direct uploads stage and
 * publish in the branch too. Blob ids are content hashes, so a blob found in either is the same
 * bytes.
 */
export function readThroughBlobStorage(branch: BlobStorage, main: BlobStorage): BlobStorage {
  // It connects where both do, each place once.
  const endpoints = [...(branch.endpoints ?? []), ...(main.endpoints ?? [])].filter(
    (endpoint, index, all) => all.findIndex((other) => other.url === endpoint.url) === index
  )

  const storage: BlobStorage & Partial<RangeReadableBlobStorage & DirectUploadBlobStorage> = {
    ...(endpoints.length > 0 ? { endpoints } : {}),

    put: (input: PutBlobInput): Promise<FileRef> => branch.put(input),

    open: (blobId) =>
      readFirst(
        () => branch.open(blobId),
        () => main.open(blobId)
      ),

    async stat(blobId) {
      return (await branch.stat(blobId)) ?? main.stat(blobId)
    },
  }

  if (supportsRangeRead(branch) && supportsRangeRead(main)) {
    storage.openRange = (blobId, range) =>
      readFirst(
        () => branch.openRange(blobId, range),
        () => main.openRange(blobId, range)
      )
  }

  if (supportsDirectUpload(branch)) {
    storage.createUpload = (input) => branch.createUpload(input)
    storage.signUploadPart = (input) => branch.signUploadPart(input)
    storage.completeUpload = (input) => branch.completeUpload(input)
    storage.abortUpload = (input) => branch.abortUpload(input)
  }

  return storage
}

/**
 * Providers report a blob they do not hold with a `BlobStorageError` before any byte is read, so
 * that error sends the read to main. Any other failure is the branch's and is not hidden.
 */
async function readFirst(
  branch: () => Promise<ReadableStream<Uint8Array>>,
  main: () => Promise<ReadableStream<Uint8Array>>
): Promise<ReadableStream<Uint8Array>> {
  try {
    return await branch()
  } catch (error) {
    if (!(error instanceof BlobStorageError)) {
      throw error
    }

    return main()
  }
}

function parseMarker(marker: string): string | null {
  try {
    const parsed: unknown = JSON.parse(marker)

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "name" in parsed &&
      typeof parsed.name === "string"
    ) {
      return parsed.name
    }

    return null
  } catch {
    return null
  }
}
