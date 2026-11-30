import type { SixbHostView } from "@sixb/core"
import { MAX_FILE_UPLOAD_BYTES } from "@sixb/core/blob-storage"
import {
  LAKE_BRANCH_FILES_ROUTE_PREFIX,
  LakeBranchFilePathError,
  openLakeBranchFiles,
  type SliceBranchFiles,
} from "@sixb/core/internal/lake-slices"
import type { Elysia } from "elysia"
import { parseSingleByteRange, rangeNotSatisfiableResponse } from "../files/content"
import { RequestBodyTooLargeError, streamRequestBodyWithLimit } from "../utils/request-body"

interface LakeBranchFileContext {
  readonly request: Request
}

/** At most this many files per page of a listing. */
const LIST_LIMIT = 1_000

/**
 * Keeps the files a branch writes to its lake, under its slice's own prefix in production's
 * storage: the branch reads, writes, deletes and lists them with its slice token, and never holds a
 * storage credential. Public, because the branch holds no session in production: the slice token,
 * sent as a bearer, is the credential, and reaches no other slice's files nor production's own.
 * Hidden from OpenAPI like the slice file route; the DuckLake provider calls it, no client builds
 * it.
 */
export function registerLakeBranchFileRoutes(app: Elysia, host: SixbHostView) {
  const path = `${LAKE_BRANCH_FILES_ROUTE_PREFIX}*`
  const hidden = { detail: { hide: true } }

  return app
    .get(
      path,
      (context) =>
        withFile(host, context, (files, file) =>
          // The route's root lists the branch's files.
          file === "" ? list(files, context) : read(files, file, context)
        ),
      hidden
    )
    .head(
      path,
      (context) => withFile(host, context, (files, file) => read(files, file, context, true)),
      hidden
    )
    .put(
      path,
      (context) => withFile(host, context, (files, file) => write(files, file, context)),
      // The body streams to storage as it arrives.
      { ...hidden, parse: "none" }
    )
    .delete(
      path,
      (context) =>
        withFile(host, context, async (files, file) => {
          await files.delete(file)
          return new Response(null, { status: 204 })
        }),
      hidden
    )
}

/** Runs `run` on the files the request's token reaches, or answers why it reaches none. */
async function withBranchFiles(
  host: SixbHostView,
  { request }: LakeBranchFileContext,
  run: (files: SliceBranchFiles) => Promise<Response>
): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? ""
  const token = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : ""

  const access = await openLakeBranchFiles(host, { token })
  if (access.kind === "unavailable") return failure(501, access.message)
  if (access.kind === "unauthorized") {
    return failure(
      401,
      "[SixbServer] This lake slice token is unknown or expired. Ask for a new one."
    )
  }

  try {
    return await run(access.files)
  } catch (error) {
    if (error instanceof LakeBranchFilePathError) return failure(400, error.message)
    if (error instanceof RequestBodyTooLargeError) return failure(413, error.message)
    throw error
  }
}

/** As `withBranchFiles`, for the file the request's path names. */
function withFile(
  host: SixbHostView,
  context: LakeBranchFileContext,
  run: (files: SliceBranchFiles, path: string) => Promise<Response>
): Promise<Response> {
  return withBranchFiles(host, context, async (files) => {
    const path = decodedPath(
      new URL(context.request.url).pathname.slice(LAKE_BRANCH_FILES_ROUTE_PREFIX.length)
    )
    if (path === null) {
      return failure(400, "[SixbServer] This path does not decode: encode each segment once.")
    }
    return run(files, path)
  })
}

async function read(
  files: SliceBranchFiles,
  path: string,
  { request }: LakeBranchFileContext,
  head = false
): Promise<Response> {
  const file = await files.open(path)
  if (!file) return failure(404, "[SixbServer] The branch has no such lake file.")

  const headers = new Headers({
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "content-length": String(file.sizeBytes),
    "content-type": "application/octet-stream",
    "x-content-type-options": "nosniff",
  })
  if (file.lastModified) headers.set("last-modified", file.lastModified.toUTCString())

  const rangeHeader = request.headers.get("range")
  if (rangeHeader) {
    const range = parseSingleByteRange(rangeHeader, file.sizeBytes)
    if (!range) return rangeNotSatisfiableResponse(file.sizeBytes)

    headers.set("content-length", String(range.endInclusive - range.start + 1))
    headers.set("content-range", `bytes ${range.start}-${range.endInclusive}/${file.sizeBytes}`)
    return new Response(head ? null : file.read(range), { status: 206, headers })
  }

  return new Response(head ? null : file.read(), { headers })
}

/**
 * Writes the body as the file, whole: its declared length is required, and a body that ends short
 * of it, or runs past it, fails the write, so storage never keeps part of a file.
 */
async function write(
  files: SliceBranchFiles,
  path: string,
  { request }: LakeBranchFileContext
): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? Number.NaN)
  if (!Number.isSafeInteger(declared) || declared < 0) {
    return failure(411, "[SixbServer] A branch's lake file is sent with its content-length.")
  }

  let received = 0
  const body = streamRequestBodyWithLimit(request, MAX_FILE_UPLOAD_BYTES).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        controller.enqueue(chunk)
      },
      flush(controller) {
        if (received !== declared) {
          controller.error(
            new Error(
              `[SixbServer] The branch sent ${received} bytes of a ${declared}-byte lake file.`
            )
          )
        }
      },
    })
  )

  await files.write(path, body)
  return new Response(null, { status: 204 })
}

async function list(files: SliceBranchFiles, { request }: LakeBranchFileContext) {
  const query = new URL(request.url).searchParams
  const after = query.get("after")
  const limit = Math.min(Number(query.get("limit") ?? LIST_LIMIT), LIST_LIMIT)
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return failure(400, `[SixbServer] A listing's limit is a whole number from 1 to ${LIST_LIMIT}.`)
  }

  const page = await files.list({
    prefix: query.get("prefix") ?? "",
    ...(after ? { after } : {}),
    limit,
  })
  return Response.json({
    files: page.files.map((file) => ({
      path: file.path,
      sizeBytes: file.sizeBytes,
      lastModified: file.lastModified.toISOString(),
    })),
    next: page.next ?? null,
  })
}

/** The file's path under the slice's prefix, each segment decoded once; null when one does not. */
function decodedPath(encoded: string): string | null {
  try {
    return encoded.split("/").map(decodeURIComponent).join("/")
  } catch {
    return null
  }
}

function failure(status: number, error: string): Response {
  return Response.json({ error }, { status })
}
