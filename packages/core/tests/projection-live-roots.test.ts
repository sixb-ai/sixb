import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MaterializationValidationError } from "../src/materialization/errors"
import { LiveRoots } from "../src/materializer/projections/live-roots"
import { DEFAULT_MATERIALIZATION_BATCHING } from "../src/materializer/shared/batching"
import { migrateStorage } from "../src/storage/migrations"
import { createMaterializerFixture, replacement, sourceEntry } from "./materializer-fixture"

const key = (index: number) => JSON.stringify(["object", "Device", `device-${index}`])
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

/** What a slot weighs: six words of digest and hash, and a byte of flags. */
const SLOT_BYTES = 25
const DEFAULT_SPILL_BYTES = DEFAULT_MATERIALIZATION_BATCHING.projectionSpillBytes

/**
 * The files tables map, watched through descriptors of the test's own: what each still holds on
 * disk, and whether the table still has it open.
 */
function watchMappedFiles() {
  const open = fs.openSync
  const files: { readonly fd: number; readonly watch: number; readonly inode: number }[] = []
  spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args)
    if (String(args[0]).includes("sixb-projection-")) {
      const watch = open(`/dev/fd/${fd}`, "r")
      files.push({ fd, watch, inode: fs.fstatSync(watch).ino })
    }
    return fd
  })
  watching.push(files)

  return {
    get count() {
      return files.length
    },
    sizes: () => files.map(({ watch }) => fs.fstatSync(watch).size),
    open: () => files.filter(({ fd, inode }) => isOpenAt(fd, inode)).length,
  }
}

const watching: { readonly watch: number }[][] = []
afterEach(() => {
  for (const { watch } of watching.splice(0).flat()) fs.closeSync(watch)
})

/** Whether the descriptor still names the file: once closed, its number may name another. */
function isOpenAt(fd: number, inode: number): boolean {
  try {
    return fs.fstatSync(fd).ino === inode
  } catch {
    return false
  }
}

/** Points TMPDIR at a directory of the test's own. */
function temporaryDirectory(prefix: string): { readonly path: string } {
  const temporary = process.env.TMPDIR
  const directory = { path: "" }

  beforeEach(async () => {
    directory.path = await mkdtemp(join(tmpdir(), prefix))
    process.env.TMPDIR = directory.path
  })
  afterEach(async () => {
    mock.restore()
    if (temporary === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = temporary
    await rm(directory.path, { recursive: true, force: true })
  })
  return directory
}

describe("live roots of a whole-version read", () => {
  const directory = temporaryDirectory("sixb-live-roots-")

  // A table of 8,192 slots holds 4,096 roots: the 4,097th takes it to 16,384 slots, past the bound
  // of the second case, and they move to a file. Both must answer alike.
  //
  // Removal proof: compare only the low byte of a slot's digest in `find`; keys whose digests
  // share it are then taken for one another, and the matches below go wrong.
  for (const [where, spillBytes, files] of [
    ["on the heap", DEFAULT_SPILL_BYTES, 0],
    ["in a file once past its bound", 8_192 * SLOT_BYTES, 1],
  ] as const) {
    test(`finds every root it grew to hold, ${where}, and compares each by its hash`, () => {
      const mapped = watchMappedFiles()
      const live = new LiveRoots(spillBytes)
      const count = 4_100
      for (let index = 0; index < count; index++) {
        live.add(key(index), index % 3 === 0 ? null : hash(`v1-${index}`))
      }
      expect(mapped.count).toBe(files)

      const matches = { unchanged: 0, changed: 0, new: 0, repeated: 0 }
      for (let index = 0; index < count; index += 2) {
        const next = index % 4 === 0 ? `v1-${index}` : `v2-${index}`
        matches[live.see(key(index), hash(next))] += 1
      }
      // Even roots: those whose hash matches and was stored are unchanged; the rest changed.
      const even = Array.from({ length: count / 2 }, (_, half) => half * 2)
      const unchanged = even.filter((index) => index % 4 === 0 && index % 3 !== 0).length
      expect(matches).toEqual({
        unchanged,
        changed: even.length - unchanged,
        new: 0,
        repeated: 0,
      })

      expect(live.see(key(count), hash("new"))).toBe("new")
      expect(live.see(key(0), hash("v1-0"))).toBe("repeated")
      expect(live.seen(key(2))).toBe(true)
      expect(live.seen(key(3))).toBe(false)
      expect(live.seen(key(count))).toBe(true)
      expect(live.unseenCount).toBe(count / 2)
    })
  }

  test("deletes a root once, and asserts it again when it is read after", () => {
    const live = new LiveRoots(DEFAULT_SPILL_BYTES)
    live.add(key(1), hash("v1"))
    live.displace(key(1))
    expect(live.isUnseen(key(1))).toBe(false)
    expect(live.unseenCount).toBe(0)

    // Whatever its hash: the source holds it no more.
    expect(live.see(key(1), hash("v1"))).toBe("changed")
    expect(live.isUnseen(key(1))).toBe(false)
    expect(live.unseenCount).toBe(0)
  })

  test("keeps the first hash of a root listed twice", () => {
    const live = new LiveRoots(DEFAULT_SPILL_BYTES)
    live.add(key(1), hash("first"))
    live.add(key(1), hash("second"))
    expect(live.see(key(1), hash("first"))).toBe("unchanged")
  })

  // Removal proof: drop the `unlinkSync` of `reserveTemporaryFile`, and the directory lists the
  // files; drop the `release` of `grow` or of `close`, and a file keeps its slots.
  test("maps files without a name, and gives each back once it is done with it", async () => {
    const mapped = watchMappedFiles()
    const live = new LiveRoots(1)
    for (let index = 0; index < 100; index++) live.add(key(index), hash(`v1-${index}`))

    // 64 slots, then 128 and 256 as it grows: only the last one holds anything.
    expect(mapped.sizes()).toEqual([0, 0, 256 * SLOT_BYTES])
    expect(mapped.open()).toBe(1)
    expect(await readdir(directory.path)).toEqual([])
    expect(live.see(key(1), hash("v1-1"))).toBe("unchanged")

    live.close()
    expect(mapped.sizes()).toEqual([0, 0, 0])
    expect(mapped.open()).toBe(0)
    expect(live.unseenCount).toBe(0)
    expect(live.see(key(1), hash("v1-1"))).toBe("new")
  })

  // Removal proof: size the file with `ftruncateSync` instead of writing it out. Nothing is
  // written then, and the full disk goes unnoticed until a write through the mapping kills the
  // process.
  test("writes out a file's space before mapping it, so a full disk fails in words", () => {
    const mapped = watchMappedFiles()
    const mmap = spyOn(Bun, "mmap")
    spyOn(fs, "writeSync").mockImplementation(() => {
      throw new Error("ENOSPC: no space left on device, write")
    })

    expect(() => new LiveRoots(1)).toThrow(
      "[Sixb] A projection run could not write the roots it compares the version with to " +
        `'${directory.path}', where it needs 1 MiB or more. Free that space, or set TMPDIR to a ` +
        "directory that has it. (ENOSPC: no space left on device, write)"
    )
    expect(mmap).not.toHaveBeenCalled()
    expect(mapped.open()).toBe(0)
  })
})

describe("a whole-version read whose live roots go to a file", () => {
  const directory = temporaryDirectory("sixb-live-roots-run-")

  async function project(spillBytes: number) {
    const fixture = createMaterializerFixture({
      dependencies: { batching: { projectionChunkRows: 25, projectionSpillBytes: spillBytes } },
    })
    const { materializer, storage, ontology } = fixture
    await migrateStorage(storage, { projectId: "project", ontology })

    const devices = async () => {
      const { objects } = await storage.objects.listByPrimaryIdPage({
        projectId: "project",
        objectTypeId: "Device",
        limit: 1_000,
      })
      return objects.map(({ primaryId, properties }) => `${primaryId}=${properties.name}`)
    }
    return { materializer, devices }
  }

  const range = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, offset) => from + offset)

  /** v1 holds d0–d99. v2 renames d0–d9, drops d90–d99, and adds d100–d159. */
  const v1 = range(0, 100).map((index) => sourceEntry(`d${index}`, "v1"))
  const v2 = [...range(0, 90), ...range(100, 160)].map((index) =>
    sourceEntry(`d${index}`, index < 10 || index >= 100 ? "v2" : "v1")
  )

  // The 100 live roots take a table of 256 slots, within the bound. The new roots v2 reads take it
  // to 512 midway, past the bound: its slots move to a file then, and the run must end as it does
  // on the heap.
  test("applies a version as it does on the heap, its table moving to a file midway", async () => {
    const runs = []
    for (const spillBytes of [DEFAULT_SPILL_BYTES, 256 * SLOT_BYTES]) {
      const { materializer, devices } = await project(spillBytes)
      await materializer.projections.replace(replacement("v1", "2026-01-01T00:00:00Z", v1))

      const mapped = watchMappedFiles()
      await materializer.projections.replace(replacement("v2", "2026-01-02T00:00:00Z", v2))
      runs.push({ files: mapped.count, open: mapped.open(), devices: await devices() })
      mock.restore()
    }

    const [heap, file] = runs
    expect(heap!.files).toBe(0)
    expect(file!.files).toBe(1)
    expect(file!.open).toBe(0)
    expect(file!.devices).toEqual(heap!.devices)
    expect(heap!.devices).toHaveLength(150)
    expect(heap!.devices).toContain("d0=v2")
    expect(heap!.devices).toContain("d10=v1")
    expect(heap!.devices).not.toContain("d90=v1")
    expect(heap!.devices).toContain("d159=v2")
  })

  // Removal proof: drop the `finally` of `replaceProjection` that closes the reading.
  test("leaves nothing behind when the run fails", async () => {
    const { materializer } = await project(1)
    await materializer.projections.replace(replacement("v1", "2026-01-01T00:00:00Z", v1))

    const mapped = watchMappedFiles()
    const repeating = [...v2.slice(0, 120), sourceEntry("d0", "v3")]
    const failed = await materializer.projections
      .replace(replacement("v2", "2026-01-02T00:00:00Z", repeating))
      .catch((error: unknown) => error)

    expect(failed).toBeInstanceOf(MaterializationValidationError)
    expect(String(failed)).toContain("repeats root")
    expect(mapped.count).toBeGreaterThan(0)
    expect(mapped.sizes().every((size) => size === 0)).toBe(true)
    expect(mapped.open()).toBe(0)
    expect(await readdir(directory.path)).toEqual([])
  })
})
