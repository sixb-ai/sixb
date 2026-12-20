import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test"
import type { FileHandle } from "node:fs/promises"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MaterializationValidationError,
  UniqueValueViolationError,
} from "../src/materialization/errors"
import { migrateStorage } from "../src/storage/migrations"
import { createMaterializerFixture, replacement, sourceEntry } from "./materializer-fixture"

const DEVICES = ["d0", "d1", "d2", "d3"]
const DAY = (day: number) => `2026-01-0${day}T00:00:00Z`

/** Each device takes the name of the next: read in this order, each waits for the one after it. */
const named = (shift: number) =>
  DEVICES.map((id, index) => sourceEntry(id, `name-${index + shift}`))

/** A project whose second version waits in a file, since nothing may wait in memory. */
async function project() {
  const fixture = createMaterializerFixture({
    uniqueNames: true,
    dependencies: {
      batching: {
        projectionChunkRows: 1,
        projectionChunksInFlight: 1,
        projectionSetAsideBytes: 1,
      },
    },
  })
  const { materializer, storage, ontology } = fixture
  await migrateStorage(storage, { projectId: "project", ontology })
  await materializer.projections.replace(replacement("v1", DAY(1), named(0)))

  const names = async () => {
    const { objects } = await storage.objects.listByPrimaryIdPage({
      projectId: "project",
      objectTypeId: "Device",
      limit: 10,
    })
    return objects.map(({ properties }) => properties.name)
  }
  return { materializer, names }
}

describe("the file of the entries a projection run sets aside", () => {
  const temporary = process.env.TMPDIR
  const openFile = fs.open
  const opened: { readonly flags: string; readonly mode: number; readonly handle: FileHandle }[] =
    []
  let directory: string

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), "sixb-set-aside-"))
    process.env.TMPDIR = directory
    opened.length = 0
    spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await openFile(path, flags, mode)
      opened.push({ flags: String(flags), mode: Number(mode), handle })
      return handle
    })
  })
  afterEach(async () => {
    mock.restore()
    if (temporary === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = temporary
    await fs.rm(directory, { recursive: true, force: true })
  })

  // Removal proof: drop the `unlink` of `openUnnamed`, and the directory lists the file.
  test("is this user's alone, and has no name", async () => {
    const { materializer, names } = await project()
    const listed: string[][] = []
    await materializer.projections.replace({
      ...replacement("v2", DAY(2), []),
      entries: (async function* () {
        for (const entry of named(1)) {
          if (opened.length > 0) listed.push(await fs.readdir(directory))
          yield entry
        }
      })(),
    })

    expect(await names()).toEqual(["name-1", "name-2", "name-3", "name-4"])
    expect(opened.map(({ flags, mode }) => ({ flags, mode }))).toEqual([
      { flags: "wx+", mode: 0o600 },
    ])
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.flat()).toEqual([])
  })

  // Removal proof: drop the `finally` of `ProjectionSourceRun.apply`.
  for (const end of ["succeeds", "fails", "is cancelled"] as const) {
    test(`is closed when the run ${end}`, async () => {
      const { materializer } = await project()
      const controller = new AbortController()
      const result = await materializer.projections
        .replace({
          ...replacement("v2", DAY(2), []),
          entries: (async function* () {
            yield* named(1).slice(0, 3)
            if (end === "is cancelled") controller.abort(new Error("Cancelled."))
            // Nothing frees the name d2 waits for when d3 keeps it.
            yield sourceEntry("d3", end === "fails" ? "name-3" : "name-4")
          })(),
          signal: controller.signal,
        })
        .catch((error: unknown) => error)

      if (end === "succeeds") expect(result).toMatchObject({ kind: "projection" })
      if (end === "fails") expect(result).toBeInstanceOf(UniqueValueViolationError)
      if (end === "is cancelled") expect(result).toMatchObject({ message: "Cancelled." })
      expect(opened).toHaveLength(1)
      expect(opened[0]!.handle.fd).toBe(-1)
    })
  }

  test("is asked for in words when it cannot be written, and the run can be tried again", async () => {
    const { materializer, names } = await project()
    const missing = join(directory, "missing")
    process.env.TMPDIR = missing
    const refused = await materializer.projections
      .replace(replacement("v2", DAY(2), named(1)))
      .catch((error: unknown) => error)

    expect(refused).not.toBeInstanceOf(MaterializationValidationError)
    expect(String(refused)).toContain(`'${missing}', where it needs 1 MiB or more`)

    process.env.TMPDIR = directory
    await materializer.projections.replace(replacement("v2", DAY(2), named(1)))
    expect(await names()).toEqual(["name-1", "name-2", "name-3", "name-4"])
  })
})
