import type { LakeBranchFiles } from "../../src/lake-storage/forks"

/** Branch files kept in memory, by slice, for fakes of a forkable lake. */
export class MemoryBranchFiles implements LakeBranchFiles {
  readonly files = new Map<string, Map<string, Uint8Array<ArrayBuffer>>>()
  readonly dropped: string[] = []

  async open(sliceId: string, path: string) {
    const bytes = this.files.get(sliceId)?.get(path)
    if (!bytes) return null

    return {
      sizeBytes: bytes.length,
      lastModified: new Date("2026-11-30T10:00:00.000Z"),
      read: (range?: { readonly start: number; readonly endInclusive: number }) =>
        new Response(range ? bytes.subarray(range.start, range.endInclusive + 1) : bytes)
          .body as ReadableStream<Uint8Array>,
    }
  }

  async write(sliceId: string, path: string, body: ReadableStream<Uint8Array>) {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer())
    const slice = this.files.get(sliceId) ?? new Map<string, Uint8Array<ArrayBuffer>>()
    slice.set(path, bytes)
    this.files.set(sliceId, slice)
  }

  async delete(sliceId: string, path: string) {
    this.files.get(sliceId)?.delete(path)
  }

  async list(
    sliceId: string,
    input: { readonly prefix: string; readonly after?: string; readonly limit: number }
  ) {
    const paths = [...(this.files.get(sliceId)?.keys() ?? [])]
      .filter((path) => path.startsWith(input.prefix))
      .filter((path) => input.after === undefined || path > input.after)
      .sort()
    const page = paths.slice(0, input.limit)
    const last = page.at(-1)
    return {
      files: page.map((path) => ({
        path,
        sizeBytes: this.files.get(sliceId)?.get(path)?.length ?? 0,
        lastModified: new Date("2026-11-30T10:00:00.000Z"),
      })),
      ...(paths.length > page.length && last ? { next: last } : {}),
    }
  }

  async drop(sliceId: string) {
    this.dropped.push(sliceId)
    this.files.delete(sliceId)
  }
}
