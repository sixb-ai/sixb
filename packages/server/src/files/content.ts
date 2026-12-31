import { createHash } from "node:crypto"
import { type BlobInfo, type BlobStorage, fileNameFor, type FileRef } from "@sixb/core"
import { BlobStorageError, supportsRangeRead } from "@sixb/core/blob-storage/server"
import {
  canonicalMediaType,
  resolveFileRefAtPath,
  statFileRef,
} from "@sixb/core/internal/blob-storage"
import { ZodError } from "zod"

export type FileContentDisposition = "inline" | "attachment"

export interface FileContentResponseInput {
  readonly blobStorage: BlobStorage
  readonly fileRef: FileRef
  readonly disposition?: FileContentDisposition
  readonly head?: boolean
  /** The request being answered: its Range, If-Range, and If-None-Match headers apply. */
  readonly request?: Request
}

export interface FileContentQuery {
  readonly path: string
  readonly disposition?: FileContentDisposition
}

export interface ContextualFileContentResponseInput<TQuery extends FileContentQuery> {
  readonly blobStorage: BlobStorage
  readonly query: unknown
  readonly querySchema: { parse(value: unknown): TQuery }
  readonly request: Request
  readonly set: { status?: number | string }
  readonly head?: boolean
  readonly resolveRoot: (query: TQuery) => Promise<unknown | null | undefined> | unknown | null
  readonly hideError?: (error: unknown) => boolean
  readonly missingMessage?: string
  readonly invalidQueryMessage?: string
}

/**
 * Declared only by routes whose content lives behind an optional storage role
 * (action runs, workflow runs, agent messages). Object file content is not one of
 * them — object storage is mandatory — so this stays opt-in rather than being
 * folded into the shared shape, or the schema would promise a status those routes
 * can never return.
 */
const unconfiguredStorageResponse = {
  501: {
    description: "The storage role backing this content is not configured",
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/ErrorResponse" },
      },
    },
  },
} as const

export interface FileContentResponsesOptions {
  /** Add the 501 the route returns when its storage role is absent. */
  readonly optionalStorage?: boolean
}

export function handleFileContentQueryValidationError(context: {
  readonly code: string | number
  readonly error: { readonly type?: string }
  readonly set: { status?: number | string }
}): { readonly error: string } | undefined {
  if (context.code !== "VALIDATION" || context.error.type !== "query") return

  context.set.status = 400
  return { error: "Invalid file content query" }
}

export function fileContentGetResponses(options: FileContentResponsesOptions = {}) {
  return {
    200: {
      description: "File content",
      content: {
        "application/octet-stream": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
    206: {
      description: "Partial file content",
      content: {
        "application/octet-stream": {
          schema: { type: "string", format: "binary" },
        },
      },
    },
    304: {
      description: "File representation is unchanged; reuse the privately cached content",
    },
    400: {
      description: "Response for status 400",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorResponse" },
        },
      },
    },
    404: {
      description: "Response for status 404",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorResponse" },
        },
      },
    },
    416: {
      description: "Requested byte range is not satisfiable",
    },
    ...(options.optionalStorage ? unconfiguredStorageResponse : {}),
  } as const
}

export function fileContentHeadResponses(options: FileContentResponsesOptions = {}) {
  return {
    200: {
      description: "File content headers",
    },
    206: {
      description: "Partial file content headers",
    },
    304: {
      description: "File representation is unchanged; reuse the privately cached content",
    },
    400: {
      description: "Response for status 400",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorResponse" },
        },
      },
    },
    404: {
      description: "Response for status 404",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorResponse" },
        },
      },
    },
    416: {
      description: "Requested byte range is not satisfiable",
    },
    ...(options.optionalStorage ? unconfiguredStorageResponse : {}),
  } as const
}

export async function createFileContentResponse(
  input: FileContentResponseInput
): Promise<Response | null> {
  const stat = await statFileRef(input.blobStorage, input.fileRef)
  if (!stat) {
    return null
  }

  const canReadRange = supportsRangeRead(input.blobStorage)
  const headers = fileContentHeaders(input.fileRef, stat, input.disposition, canReadRange)
  const etag = headers.get("etag")!
  const requestHeaders = input.request?.headers
  if (matchesIfNoneMatch(requestHeaders?.get("if-none-match"), etag)) {
    headers.delete("content-length")
    return new Response(null, { status: 304, headers })
  }

  // Date validators are unsupported: only a strong ETag can validate a range.
  const rangeHeader = requestHeaders?.get("range")
  const ifRangeHeader = requestHeaders?.get("if-range")
  if (canReadRange && rangeHeader && (ifRangeHeader == null || ifRangeHeader.trim() === etag)) {
    const range = parseSingleByteRange(rangeHeader, stat.sizeBytes)
    if (!range) {
      return rangeNotSatisfiableResponse(stat.sizeBytes)
    }

    const partialHeaders = partialFileContentHeaders(headers, range, stat.sizeBytes)
    if (input.head) {
      return new Response(null, { status: 206, headers: partialHeaders })
    }

    try {
      const stream = await input.blobStorage.openRange(input.fileRef.blobId, range)
      return new Response(stream, { status: 206, headers: partialHeaders })
    } catch (error) {
      if (error instanceof BlobStorageError) {
        return null
      }

      throw error
    }
  }

  if (input.head) {
    return new Response(null, { headers })
  }

  try {
    const stream = await input.blobStorage.open(input.fileRef.blobId)
    return new Response(stream, { headers })
  } catch (error) {
    if (error instanceof BlobStorageError) {
      return null
    }

    throw error
  }
}

/**
 * Serve a FileRef only through the record that contains it. Callers authorize the containing
 * context first, then this helper validates the content-addressed FileRef before streaming.
 */
export async function createContextualFileContentResponse<TQuery extends FileContentQuery>(
  input: ContextualFileContentResponseInput<TQuery>
): Promise<Response | { readonly error: string }> {
  const missingMessage = input.missingMessage ?? "File not found"
  const invalidQueryMessage = input.invalidQueryMessage ?? "Invalid file content query"

  try {
    const parsed = input.querySchema.parse(input.query)
    const root = await input.resolveRoot(parsed)
    if (root === null || root === undefined) {
      return fileContentNotFound(input.set, missingMessage)
    }

    const fileRef = resolveFileRefAtPath(root, parsed.path)
    if (!fileRef) {
      return fileContentNotFound(input.set, missingMessage)
    }

    const response = await createFileContentResponse({
      blobStorage: input.blobStorage,
      fileRef,
      disposition: parsed.disposition,
      head: input.head,
      request: input.request,
    })
    if (!response) {
      return fileContentNotFound(input.set, missingMessage)
    }

    return response
  } catch (error) {
    if (error instanceof ZodError) {
      input.set.status = 400
      return { error: invalidQueryMessage }
    }

    if (input.hideError?.(error)) {
      return fileContentNotFound(input.set, missingMessage)
    }

    throw error
  }
}

function fileContentNotFound(
  set: { status?: number | string },
  message: string
): { readonly error: string } {
  set.status = 404
  return { error: message }
}

function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  return (
    header?.trim() === "*" ||
    (header?.split(",").some((value) => value.trim().replace(/^W\//, "") === etag) ?? false)
  )
}

/** The video and sound formats browsers play, which a browser opens as a page with a player. */
const PLAYABLE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "video/mp4",
  "video/ogg",
  "video/quicktime",
  "video/webm",
])

/**
 * The only types a browser displays instead of downloading: raster images, the video and sound it
 * plays, PDF, and plain-text formats. Everything else, including HTML, SVG, and XML, downloads.
 */
const INLINE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/pdf",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/markdown",
  "text/plain",
  ...PLAYABLE_MEDIA_TYPES,
])

// Keeps any file from running script on the API origin, even when a browser renders it as a page.
// A sandboxed page cannot run script, but Chrome's PDF viewer does not render in one, so PDFs go
// without `sandbox`: `default-src 'none'` still blocks script, and `object-src 'self'` lets
// browsers that show a PDF as an embedded object load it. `style-src 'unsafe-inline'` lets
// browsers keep the styling of their built-in viewers.
const FILE_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
const PDF_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'"
// Video and sound play in media elements, which ignore the policy of the file they load. Opened as
// a page, a browser plays one in a page of its own that loads the file again as media: Chrome's
// stays empty in a sandbox, whatever `media-src` allows, so these go without it, as PDFs do, and
// `default-src 'none'` still blocks script.
const MEDIA_CONTENT_SECURITY_POLICY =
  "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'"

function fileContentHeaders(
  fileRef: FileRef,
  stat: BlobInfo,
  requestedDisposition: FileContentDisposition | undefined,
  canReadRange: boolean
): Headers {
  // Parsed again rather than trusted: stored references may predate media type validation.
  const mediaType = canonicalMediaType(fileRef.mediaType) ?? "application/octet-stream"
  // Canonical, so everything before the first ";" is the lowercased type/subtype.
  const baseType = mediaType.split(";", 1)[0]
  const disposition =
    (requestedDisposition ?? "inline") === "inline" && INLINE_MEDIA_TYPES.has(baseType)
      ? "inline"
      : "attachment"
  const contentType = withTextCharset(mediaType, baseType)
  const headers = new Headers()
  headers.set("content-type", contentType)
  headers.set("content-length", stat.sizeBytes.toString())
  headers.set("content-disposition", contentDispositionHeader(disposition, fileNameFor(fileRef)))
  headers.set("content-security-policy", contentSecurityPolicy(baseType))
  // Metadata belongs to the reference, not the blob; changing it must also invalidate caches.
  const representation = JSON.stringify([
    fileRef.digest,
    contentType,
    headers.get("content-disposition"),
  ])
  headers.set("etag", `"sha256:${createHash("sha256").update(representation).digest("hex")}"`)
  headers.set("x-content-type-options", "nosniff")
  // The containing record is mutable even though its referenced blob is immutable.
  headers.set("cache-control", "private, no-cache")
  if (canReadRange) {
    headers.set("accept-ranges", "bytes")
  }
  return headers
}

/**
 * Names UTF-8 for text a browser shows inline and whose type names no charset, as an uploaded
 * `.txt` file's does not: a browser guesses otherwise, and shows "é" as "Ã©".
 */
function withTextCharset(mediaType: string, baseType: string): string {
  const shownAsText = baseType.startsWith("text/") && INLINE_MEDIA_TYPES.has(baseType)
  if (!shownAsText || /;charset=/i.test(mediaType)) return mediaType

  return `${mediaType};charset=utf-8`
}

function contentSecurityPolicy(baseType: string): string {
  if (baseType === "application/pdf") return PDF_CONTENT_SECURITY_POLICY
  if (PLAYABLE_MEDIA_TYPES.has(baseType)) return MEDIA_CONTENT_SECURITY_POLICY
  return FILE_CONTENT_SECURITY_POLICY
}

interface ParsedByteRange {
  readonly start: number
  readonly endInclusive: number
}

function parseSingleByteRange(header: string, sizeBytes: number): ParsedByteRange | null {
  const normalized = header.trim()
  if (!normalized.startsWith("bytes=") || normalized.includes(",")) {
    return null
  }

  if (sizeBytes <= 0) {
    return null
  }

  const spec = normalized.slice("bytes=".length).trim()
  const match = spec.match(/^(\d*)-(\d*)$/)
  if (!match) {
    return null
  }

  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) {
    return null
  }

  if (!rawStart) {
    const suffixLength = Number(rawEnd)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null
    }

    return {
      start: Math.max(sizeBytes - suffixLength, 0),
      endInclusive: sizeBytes - 1,
    }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start >= sizeBytes) {
    return null
  }

  const requestedEnd = rawEnd ? Number(rawEnd) : sizeBytes - 1
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return null
  }

  return {
    start,
    endInclusive: Math.min(requestedEnd, sizeBytes - 1),
  }
}

function partialFileContentHeaders(
  baseHeaders: Headers,
  range: ParsedByteRange,
  sizeBytes: number
): Headers {
  const headers = new Headers(baseHeaders)
  headers.set("content-length", (range.endInclusive - range.start + 1).toString())
  headers.set("content-range", `bytes ${range.start}-${range.endInclusive}/${sizeBytes}`)
  return headers
}

function rangeNotSatisfiableResponse(sizeBytes: number): Response {
  const headers = new Headers()
  headers.set("accept-ranges", "bytes")
  headers.set("content-range", `bytes */${sizeBytes}`)
  return new Response(null, { status: 416, headers })
}

function contentDispositionHeader(disposition: FileContentDisposition, fileName: string): string {
  const asciiFileName = fileName.replace(/[^\x20-\x7e]/g, "_").replaceAll('"', "'")
  return `${disposition}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}
