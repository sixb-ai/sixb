import type { LakeFile } from "@sixb/core/lake-storage"
import type { DuckLakeStorage } from "../src"

/**
 * Production's lake routes, reduced to what a branch reaches: `slice/` serves the slice's files,
 * `branch/` keeps the branch's own under `sliceId`. Counts the bytes of production's files read
 * and the requests that would change one.
 */
export function serveProduction(
  production: DuckLakeStorage,
  listed: ReadonlySet<string>,
  sliceId: string
) {
  let bytes = 0
  let writes = 0

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const [route, ...segments] = url.pathname.slice(1).split("/")
      const path = segments.map(decodeURIComponent).join("/")
      if (route === "branch") return branchFile(request, url, path)

      if (request.method !== "GET" && request.method !== "HEAD") {
        writes += 1
        return new Response(null, { status: 405 })
      }
      const file = listed.has(path) ? await production.forks.openFile(path) : null
      if (!file) return new Response(null, { status: 404 })
      return fileResponse(request, file, (read) => {
        bytes += read
      })
    },
  })

  async function branchFile(request: Request, url: URL, path: string): Promise<Response> {
    const files = production.forks.branchFiles
    if (request.method === "GET" && path === "") {
      const after = url.searchParams.get("after")
      const page = await files.list(sliceId, {
        prefix: url.searchParams.get("prefix") ?? "",
        limit: Number(url.searchParams.get("limit") ?? 1_000),
        ...(after ? { after } : {}),
      })
      return Response.json({
        files: page.files.map((file) => ({
          ...file,
          lastModified: file.lastModified.toISOString(),
        })),
        next: page.next ?? null,
      })
    }
    if (request.method === "PUT") {
      await files.write(sliceId, path, request.body ?? new ReadableStream())
      return new Response(null, { status: 204 })
    }
    if (request.method === "DELETE") {
      await files.delete(sliceId, path)
      return new Response(null, { status: 204 })
    }

    const file = await files.open(sliceId, path)
    return file ? fileResponse(request, file) : new Response(null, { status: 404 })
  }

  const url = `http://127.0.0.1:${server.port}/`
  return {
    url,
    sliceFilesUrl: `${url}slice/`,
    branchFilesUrl: `${url}branch/`,
    /** Bytes of production's files read. */
    bytes: () => bytes,
    /** Requests that would change one of production's own files. */
    writes: () => writes,
    stop: () => server.stop(true),
  }
}

function fileResponse(
  request: Request,
  file: LakeFile,
  onRead: (bytes: number) => void = () => undefined
): Response {
  const headers: Record<string, string> = {
    "accept-ranges": "bytes",
    "content-length": String(file.sizeBytes),
    ...(file.lastModified ? { "last-modified": file.lastModified.toUTCString() } : {}),
  }
  if (request.method === "HEAD") return new Response(null, { headers })

  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
  if (!range) {
    onRead(file.sizeBytes)
    return new Response(file.read(), { headers })
  }

  const start = Number(range[1])
  const endInclusive = Math.min(Number(range[2]), file.sizeBytes - 1)
  onRead(endInclusive - start + 1)
  return new Response(file.read({ start, endInclusive }), {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(endInclusive - start + 1),
      "content-range": `bytes ${start}-${endInclusive}/${file.sizeBytes}`,
    },
  })
}
