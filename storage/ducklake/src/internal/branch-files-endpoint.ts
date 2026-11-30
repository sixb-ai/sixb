import { randomBytes, timingSafeEqual } from "node:crypto"
import { rmSync } from "node:fs"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { encodeRoutePath, isRoutePath, type ProductionRoute } from "./production-route"
import { quoteSqlString } from "./sql"

/** The bucket DuckDB writes a branch's files to: this endpoint's only one. */
export const BRANCH_FILES_BUCKET = "sixb-branch-lake"

/** Where a branch's DuckLake keeps its own files, as DuckDB names them. */
export const BRANCH_DATA_PATH = `s3://${BRANCH_FILES_BUCKET}/`

/** How many files of a batch delete go to production at once. */
const DELETES_AT_ONCE = 8

/** A listing's page, as S3 and production's route both cap it. */
const LIST_LIMIT = 1_000

/**
 * A branch's way to write its own lake files. DuckDB writes only to S3-style endpoints, so a
 * branch's DuckLake keeps its files in a bucket only this loopback endpoint serves, through a
 * scoped S3 secret whose key id only this process knows. The endpoint forwards each request to
 * production's branch file route with the slice token, so the files land in production's storage,
 * under the slice's own prefix, and no storage credential ever reaches the branch.
 *
 * It answers exactly the requests DuckDB 1.5's S3 client makes for a DuckLake data path:
 *
 * - GET (with a range) and HEAD of a file: reads;
 * - PUT of a file, and multipart uploads (create, upload part, complete, abort): writes. Parts are
 *   assembled on disk, then sent to production once;
 * - DELETE of a file, and batch deletes (`POST ?delete`): cleanup of expired and orphaned files;
 * - ListObjectsV2 without a delimiter: the orphan search.
 *
 * Anything else, such as a copy or another bucket, is refused with `NotImplemented`.
 */
export class BranchFilesEndpoint {
  private server: ReturnType<typeof Bun.serve> | undefined
  // The key id is the password: DuckDB sends it with every request. Only this process's DuckDB
  // holds it, whose own SQL could read it back, and which holds the slice token anyway.
  private readonly keyId = randomBytes(20).toString("hex")
  private readonly uploads = new Map<string, { readonly key: string; readonly directory: string }>()

  constructor(
    private readonly route: ProductionRoute,
    private readonly cacheDirectory: string
  ) {}

  /** The secret through which DuckDB writes the branch's files, starting the endpoint if needed. */
  secretSql(): string {
    if (!this.server) rmUploads(this.uploadsDirectory)
    this.server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      // A part DuckDB uploads is up to its part size, 80 MB by default.
      maxRequestBodySize: 2 ** 31,
      fetch: (request) => this.serve(request),
    })

    return `CREATE OR REPLACE TEMPORARY SECRET sixb_branch_files (${[
      "TYPE s3",
      `KEY_ID ${quoteSqlString(this.keyId)}`,
      `SECRET ${quoteSqlString(randomBytes(24).toString("base64url"))}`,
      "REGION 'us-east-1'",
      `ENDPOINT ${quoteSqlString(`127.0.0.1:${this.server.port}`)}`,
      "URL_STYLE 'path'",
      "USE_SSL false",
      `SCOPE ${quoteSqlString(BRANCH_DATA_PATH)}`,
    ].join(", ")})`
  }

  async close(): Promise<void> {
    await this.server?.stop(true)
    this.server = undefined
    for (const { directory } of this.uploads.values()) {
      await rm(directory, { recursive: true, force: true })
    }
    this.uploads.clear()
  }

  private async serve(request: Request): Promise<Response> {
    if (!this.authorized(request.headers.get("authorization"))) {
      return s3Error(403, "AccessDenied", "This endpoint serves the branch's DuckDB only.")
    }

    const url = new URL(request.url)
    const [, bucket, ...segments] = url.pathname.split("/")
    if (bucket !== BRANCH_FILES_BUCKET) {
      return s3Error(404, "NoSuchBucket", `Only '${BRANCH_FILES_BUCKET}' is served here.`)
    }

    let key: string
    try {
      key = segments.map(decodeURIComponent).join("/")
    } catch {
      return s3Error(400, "InvalidURI", `'${url.pathname}' does not decode.`)
    }
    if (key !== "" && !isRoutePath(key)) {
      return s3Error(400, "InvalidURI", `'${key}' has an empty, '.' or '..' segment.`)
    }

    try {
      return await this.dispatch(request, key, url.searchParams)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[SixbDuckLake] A branch's lake file request failed: ${message}`)
      return s3Error(500, "InternalError", message)
    }
  }

  private async dispatch(request: Request, key: string, query: URLSearchParams): Promise<Response> {
    const method = request.method
    if (request.headers.has("x-amz-copy-source")) return notImplemented("A copy")

    // The bucket: a listing, or a batch delete.
    if (key === "") {
      if (method === "GET" && query.get("list-type") === "2") return this.list(query)
      if (method === "POST" && query.has("delete")) return this.deleteMany(request)
      return notImplemented(`${method} on the bucket`)
    }

    // A multipart upload of the file.
    if (method === "POST" && query.has("uploads")) return this.createUpload(key)

    const uploadId = query.get("uploadId")
    if (uploadId !== null) {
      const upload = this.uploads.get(uploadId)
      if (!upload || upload.key !== key) {
        return s3Error(404, "NoSuchUpload", `There is no upload '${uploadId}' of '${key}'.`)
      }

      if (method === "PUT") return this.uploadPart(request, upload, query.get("partNumber"))
      if (method === "POST") return this.completeUpload(request, uploadId, upload)
      if (method === "DELETE") return this.abortUpload(uploadId, upload)
    }

    // The file itself.
    if ([...query.keys()].length > 0) return notImplemented(`${method} with '${query}'`)

    if (method === "GET" || method === "HEAD") return this.read(request, key)
    if (method === "PUT") return this.put(request, key)
    if (method === "DELETE") {
      await this.deleteUpstream(key)
      return new Response(null, { status: 204 })
    }
    return notImplemented(method)
  }

  private async read(request: Request, key: string): Promise<Response> {
    const range = request.headers.get("range")
    const response = await this.route.request(encodeRoutePath(key), {
      method: request.method,
      headers: range ? { range } : {},
    })

    if (response.status === 404) {
      await response.body?.cancel()
      return s3Error(
        404,
        "NoSuchKey",
        `The branch has no file '${key}'.`,
        request.method === "HEAD"
      )
    }
    if (!response.ok) return upstreamFailure(response, key)

    const headers = new Headers()
    for (const name of ["content-length", "content-range", "last-modified", "accept-ranges"]) {
      const value = response.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      headers,
    })
  }

  /** A single upload, staged on disk first: production may need it sent again with a new token. */
  private async put(request: Request, key: string): Promise<Response> {
    const directory = await this.stagingDirectory()
    try {
      const part = join(directory, "1")
      await Bun.write(part, new Response(request.body))
      await this.send(key, [part])
      return new Response(null, { headers: { etag: `"${randomBytes(8).toString("hex")}"` } })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  private async createUpload(key: string): Promise<Response> {
    const uploadId = randomBytes(16).toString("hex")
    this.uploads.set(uploadId, { key, directory: await this.stagingDirectory() })

    return xml(
      `<InitiateMultipartUploadResult><Bucket>${BRANCH_FILES_BUCKET}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
    )
  }

  private async uploadPart(
    request: Request,
    upload: { readonly directory: string },
    partNumber: string | null
  ): Promise<Response> {
    const number = Number(partNumber)
    if (!Number.isSafeInteger(number) || number < 1 || number > 10_000) {
      return s3Error(400, "InvalidArgument", "A part number is a whole number from 1 to 10000.")
    }

    await Bun.write(join(upload.directory, String(number)), new Response(request.body))
    return new Response(null, { headers: { etag: `"part-${number}"` } })
  }

  /** Sends the parts the completion lists, in order, as one file. */
  private async completeUpload(
    request: Request,
    uploadId: string,
    upload: { readonly key: string; readonly directory: string }
  ): Promise<Response> {
    const listed = [...(await request.text()).matchAll(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/g)]
    const parts = listed.map((match) => join(upload.directory, String(Number(match[1]))))
    const written = new Set(await readdir(upload.directory))
    if (parts.length === 0 || listed.some((match) => !written.has(String(Number(match[1]))))) {
      return s3Error(400, "InvalidPart", "The completion lists a part that was not uploaded.")
    }

    // A completion that fails keeps its parts: DuckDB retries it.
    await this.send(upload.key, parts)
    this.uploads.delete(uploadId)
    await rm(upload.directory, { recursive: true, force: true })

    return xml(
      `<CompleteMultipartUploadResult><Bucket>${BRANCH_FILES_BUCKET}</Bucket><Key>${escapeXml(upload.key)}</Key><ETag>"${uploadId}"</ETag></CompleteMultipartUploadResult>`
    )
  }

  private async abortUpload(
    uploadId: string,
    upload: { readonly directory: string }
  ): Promise<Response> {
    this.uploads.delete(uploadId)
    await rm(upload.directory, { recursive: true, force: true })
    return new Response(null, { status: 204 })
  }

  /** The files staged on disk, in order, as one file in production's storage. */
  private async send(key: string, parts: readonly string[]): Promise<void> {
    let size = 0
    for (const part of parts) size += (await stat(part)).size

    const response = await this.route.request(encodeRoutePath(key), {
      method: "PUT",
      headers: { "content-length": String(size), "content-type": "application/octet-stream" },
      body: () => concatenated(parts),
    })
    if (!response.ok) throw await upstreamError(response, key)
    await response.body?.cancel()
  }

  private async deleteMany(request: Request): Promise<Response> {
    const body = await request.text()
    const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(body)
    const keys = [...body.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((match) =>
      unescapeXml(match[1] ?? "")
    )

    const results: string[] = []
    for (let start = 0; start < keys.length; start += DELETES_AT_ONCE) {
      const batch = keys.slice(start, start + DELETES_AT_ONCE)
      const settled = await Promise.allSettled(batch.map((key) => this.deleteUpstream(key)))
      for (const [index, outcome] of settled.entries()) {
        const key = escapeXml(batch[index] ?? "")
        if (outcome.status === "fulfilled") {
          if (!quiet) results.push(`<Deleted><Key>${key}</Key></Deleted>`)
        } else {
          const reason =
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
          console.error(`[SixbDuckLake] A branch's lake file could not be deleted: ${reason}`)
          results.push(
            `<Error><Key>${key}</Key><Code>InternalError</Code><Message>${escapeXml(reason)}</Message></Error>`
          )
        }
      }
    }

    return xml(`<DeleteResult>${results.join("")}</DeleteResult>`)
  }

  private async deleteUpstream(key: string): Promise<void> {
    const response = await this.route.request(encodeRoutePath(key), { method: "DELETE" })
    if (!response.ok) throw await upstreamError(response, key)
    await response.body?.cancel()
  }

  /** ListObjectsV2, a page of production's listing: the token is the last key of the last page. */
  private async list(query: URLSearchParams): Promise<Response> {
    if (query.get("delimiter")) return notImplemented("A listing with a delimiter")

    const prefix = query.get("prefix") ?? ""
    const after = query.get("continuation-token") ?? query.get("start-after") ?? undefined
    const maxKeys = Math.min(Number(query.get("max-keys") ?? LIST_LIMIT), LIST_LIMIT)
    const limit = Number.isSafeInteger(maxKeys) && maxKeys > 0 ? maxKeys : LIST_LIMIT

    const search = new URLSearchParams({ prefix, limit: String(limit) })
    if (after) search.set("after", after)
    // The route's root lists the branch's files.
    const response = await this.route.request(`?${search}`)
    if (!response.ok) return upstreamFailure(response, prefix)

    const page = (await response.json()) as {
      readonly files: readonly { path: string; sizeBytes: number; lastModified: string }[]
      readonly next: string | null
    }
    const encode = query.get("encoding-type") === "url" ? urlEncodedKey : (key: string) => key
    const contents = page.files.map(
      (file) =>
        `<Contents><Key>${escapeXml(encode(file.path))}</Key><LastModified>${file.lastModified}</LastModified><ETag>"${file.sizeBytes}"</ETag><Size>${file.sizeBytes}</Size><StorageClass>STANDARD</StorageClass></Contents>`
    )

    return xml(
      [
        "<ListBucketResult>",
        `<Name>${BRANCH_FILES_BUCKET}</Name>`,
        `<Prefix>${escapeXml(encode(prefix))}</Prefix>`,
        `<KeyCount>${page.files.length}</KeyCount>`,
        `<MaxKeys>${limit}</MaxKeys>`,
        query.get("encoding-type") === "url" ? "<EncodingType>url</EncodingType>" : "",
        `<IsTruncated>${page.next !== null}</IsTruncated>`,
        page.next === null
          ? ""
          : `<NextContinuationToken>${escapeXml(page.next)}</NextContinuationToken>`,
        ...contents,
        "</ListBucketResult>",
      ].join("")
    )
  }

  private get uploadsDirectory(): string {
    return join(this.cacheDirectory, "uploads")
  }

  private async stagingDirectory(): Promise<string> {
    const directory = join(this.uploadsDirectory, randomBytes(12).toString("hex"))
    await mkdir(directory, { recursive: true })
    return directory
  }

  private authorized(header: string | null): boolean {
    const keyId = /Credential=([^/,\s]+)\//.exec(header ?? "")?.[1] ?? ""
    const actual = Buffer.from(keyId)
    const expected = Buffer.from(this.keyId)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }
}

/**
 * The files one after the other, streamed. (A Blob of several Bun files reads as empty in a
 * request body.)
 */
function concatenated(paths: readonly string[]): ReadableStream<Uint8Array> {
  const pending = [...paths]
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          const next = pending.shift()
          if (next === undefined) return controller.close()
          reader = Bun.file(next).stream().getReader()
        }

        const { done, value } = await reader.read()
        if (!done) return controller.enqueue(value)
        reader = undefined
      }
    },
    async cancel() {
      await reader?.cancel()
    },
  })
}

/** What a process that stopped mid-upload left behind. */
function rmUploads(directory: string): void {
  rmSync(directory, { recursive: true, force: true })
}

function xml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    headers: { "content-type": "application/xml" },
  })
}

function s3Error(status: number, code: string, message: string, head = false): Response {
  return new Response(
    head
      ? null
      : `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>[SixbDuckLake] ${escapeXml(message)}</Message></Error>`,
    { status, headers: { "content-type": "application/xml" } }
  )
}

function notImplemented(what: string): Response {
  return s3Error(
    501,
    "NotImplemented",
    `${what} is not a request a branch's DuckLake makes, and production keeps none for it.`
  )
}

async function upstreamError(response: Response, key: string): Promise<Error> {
  const detail = await response.text().catch(() => "")
  return new Error(
    `[SixbDuckLake] Production answered ${response.status} for the branch's file '${key}'. ${detail}`.trim()
  )
}

async function upstreamFailure(response: Response, key: string): Promise<Response> {
  const error = await upstreamError(response, key)
  console.error(error.message)
  return s3Error(response.status >= 500 ? 502 : response.status, "InternalError", error.message)
}

/** A key or prefix as `encoding-type=url` returns it: each segment percent-encoded. */
function urlEncodedKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/")
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
}
