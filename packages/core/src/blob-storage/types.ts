import type { Branches } from "../provider-branches"
import type { BranchEndpoint } from "../provider-endpoints"
export type BlobDigest = `sha256:${string}`

/**
 * Dataset-safe reference to immutable blob bytes stored outside lake rows.
 *
 * `blobId`, `digest`, and `sizeBytes` are the blob's content-addressed identity:
 * `blobId` is always `blob_<sha256 hex>` derived from `digest`. `fileName`,
 * `mediaType`, and `logicalPath` are caller-supplied per-reference metadata (not
 * part of blob identity) and are untrusted — consumers must sanitize them before
 * using them for paths, headers, or rendering. A caller storing a reference must give a
 * single media type such as `image/png` (`isValidFileRef`); references stored earlier may
 * hold anything, so file routes re-parse it before serving.
 */
export interface FileRef {
  readonly blobId: string
  readonly digest: BlobDigest
  readonly sizeBytes: number
  readonly fileName?: string
  readonly mediaType?: string
  readonly logicalPath?: string
}

export type BlobBody = ArrayBuffer | Uint8Array | Blob | ReadableStream<Uint8Array>

/** A FileRef opened through the record that references it. */
export interface OpenedFileRef {
  readonly fileRef: FileRef
  /**
   * The file's bytes. The stored blob is opened on the first read: read the body to its end or
   * cancel it, and a body never read holds nothing.
   */
  readonly body: ReadableStream<Uint8Array>
}

export interface PutBlobInput {
  readonly body: BlobBody
  /** Reject the write when the consumed byte count differs from this value. */
  readonly expectedSizeBytes?: number
  /** Cancels body consumption and provider-side staging work. */
  readonly signal?: AbortSignal
  readonly fileName?: string
  readonly mediaType?: string
  readonly logicalPath?: string
}

export interface BlobInfo {
  readonly blobId: string
  readonly digest: BlobDigest
  readonly sizeBytes: number
}

/**
 * Durable content-addressed binary storage. Implementations should return the
 * same blob id and digest for identical bytes.
 */
export interface BlobStorage {
  /**
   * What this provider connects to, so a branch's sandbox may reach it: a branch runs with
   * production's keys, and its network lets through only the project's own services. A provider
   * that leaves it out is reached only where the deployment allows (`SIXB_BRANCH_ALLOW`).
   */
  readonly endpoints?: readonly BranchEndpoint[]

  put(input: PutBlobInput): Promise<FileRef>
  open(blobId: string): Promise<ReadableStream<Uint8Array>>
  stat(blobId: string): Promise<BlobInfo | null>

  /** Branches of this storage: a folder of its own, read before the files it was created from. */
  readonly branches?: Branches<BlobStorage>

  /** Release external resources. Optional: a provider that owns none omits it. */
  close?(): void | Promise<void>
}

/**
 * Inclusive byte range `[start, endInclusive]` (both offsets are part of the
 * requested slice), matching HTTP `Range: bytes=start-end` semantics. Callers
 * validate the bounds against the blob size before requesting a range.
 */
export interface BlobByteRange {
  readonly start: number
  readonly endInclusive: number
}

export interface RangeReadableBlobStorage {
  openRange(blobId: string, range: BlobByteRange): Promise<ReadableStream<Uint8Array>>
}

export interface CreateBlobUploadInput {
  readonly uploadId: string
  readonly fileName?: string
  readonly mediaType?: string
  readonly logicalPath?: string
  readonly sizeBytes?: number
  readonly expectedDigest?: BlobDigest
  readonly expiresAt: Date
}

export interface DirectPutBlobUploadSession {
  readonly strategy: "direct-put"
  readonly uploadId: string
  readonly method: "PUT"
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly expiresAt: Date
  readonly stagingKey: string
  readonly providerUploadId?: string
}

export interface MultipartBlobUploadSession {
  readonly strategy: "multipart"
  /** Required upload-response receipt. Omission defaults to "etag" for compatibility. */
  readonly partReceipt?: "etag" | "none"
  readonly uploadId: string
  readonly partSizeBytes: number
  readonly expiresAt: Date
  readonly stagingKey: string
  readonly providerUploadId: string
}

export type BlobUploadSession = DirectPutBlobUploadSession | MultipartBlobUploadSession

export interface SignBlobUploadPartInput {
  readonly uploadId: string
  readonly stagingKey: string
  readonly providerUploadId?: string
  readonly partNumber: number
  readonly expiresAt: Date
}

export interface SignedBlobUploadPart {
  readonly partNumber: number
  readonly method: "PUT"
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly expiresAt: Date
}

export interface BlobUploadPart {
  readonly partNumber: number
  /** Required when the multipart session's partReceipt is "etag" or omitted. */
  readonly etag?: string
}

export interface CompleteBlobUploadInput {
  readonly uploadId: string
  readonly stagingKey: string
  readonly providerUploadId?: string
  readonly fileName?: string
  readonly mediaType?: string
  readonly logicalPath?: string
  readonly expectedSizeBytes?: number
  readonly expectedDigest?: BlobDigest
  readonly parts?: readonly BlobUploadPart[]
}

export interface AbortBlobUploadInput {
  readonly uploadId: string
  readonly stagingKey: string
  readonly providerUploadId?: string
}

export interface DirectUploadBlobStorage {
  createUpload(input: CreateBlobUploadInput): Promise<BlobUploadSession>
  signUploadPart(input: SignBlobUploadPartInput): Promise<SignedBlobUploadPart>
  completeUpload(input: CompleteBlobUploadInput): Promise<FileRef>
  abortUpload(input: AbortBlobUploadInput): Promise<void>
}
