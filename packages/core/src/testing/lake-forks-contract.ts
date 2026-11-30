import { afterEach, test as bunTest, describe, expect, setSystemTime } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { col, defineDataset } from "../datasets"
import { change } from "../datasets/changes"
import type { DatasetDefinition } from "../datasets/types"
import type { LakeFile, LakeForks } from "../lake-storage/forks"
import type {
  DatasetRow,
  DatasetVersionRef,
  LakeStorage,
  OpenLakeBranchInput,
} from "../lake-storage/types"

/** A lake production can cut slices of. */
export type ForkableLakeStorage = LakeStorage & { readonly forks: LakeForks }

export interface LakeForksContractSuiteOptions<TStorage extends ForkableLakeStorage> {
  /** A new, empty lake for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly teardown?: (storage: TStorage) => void | Promise<void>
  /**
   * Production's lake opened on a branch (`openBranch`), in a database of the runner's: the same
   * `branch` opens the same catalog again, as another process or machine would.
   */
  readonly openBranch: (
    production: TStorage,
    input: OpenBranchLakeInput
  ) => LakeStorage | Promise<LakeStorage>
  /**
   * Every file production's storage holds, data path and beside it, by a name of the runner's.
   * Lets the suite check that a branch's writes land only under its own slice's prefix.
   */
  readonly listStorage: (production: TStorage) => Promise<readonly string[]>
}

export interface OpenBranchLakeInput extends Omit<OpenLakeBranchInput, "database"> {
  /** Names the branch's catalog. */
  readonly branch: string
}

const invoices = defineDataset("contract.forks.invoices", {
  schema: [col("id", "string"), col("customer", "string"), col("amount", "float64")],
  primaryKey: "id",
})
const invoicesWithStatus = defineDataset("contract.forks.invoices", {
  schema: [...invoices.schema.columns, col("status", "string", { nullable: true })],
  primaryKey: "id",
})
const events = defineDataset("contract.forks.events", {
  schema: [col("id", "string"), col("revision", "int64"), col("state", "string")],
  primaryKey: "id",
  sequenceBy: "revision",
})
const salaries = defineDataset("contract.forks.salaries", {
  schema: [col("id", "string"), col("amount", "float64")],
  primaryKey: "id",
})
const later = defineDataset("contract.forks.later", { schema: [col("id", "string")] })

const TOKEN = "contract-slice-token"
const OTHER_TOKEN = "contract-other-slice-token"
/** The slices the stand-in route serves the branch files of, by token. */
const SLICE = "lakeslice_contract"
const OTHER_SLICE = "lakeslice_contract_other"

/**
 * Each test seeds a history, cuts a slice and opens a branch on real files: seconds on a slow
 * runner, past the 5 s default.
 */
const test = (name: string, run: () => Promise<void>) => bunTest(name, run, 30_000)

/**
 * What a lake that branches read in place promises: a slice holds exactly the versions it was
 * cut with, as production reads them (deletes and rows kept in the catalog included), nothing of
 * any other dataset nor of anything committed after its point, and reads only the files
 * the cut recorded before it wrote any, which `openFile` serves byte for byte. A branch writing over the slice
 * changes nothing in production.
 */
export function runLakeForksContractSuite<TStorage extends ForkableLakeStorage>(
  label: string,
  options: LakeForksContractSuiteOptions<TStorage>
): void {
  const withLakes = async (
    run: (input: { readonly production: TStorage; readonly directory: string }) => Promise<void>
  ) => {
    const production = await options.createStorage()
    const directory = await mkdtemp(join(tmpdir(), "sixb-lake-forks-contract-"))
    try {
      await run({ production, directory })
    } finally {
      await options.teardown?.(production)
      await rm(directory, { recursive: true, force: true })
    }
  }

  /** A slice of `datasetIds` at the lake's point now, its file and the route that serves it. */
  const cutSlice = async (production: TStorage, directory: string, datasetIds: string[]) => {
    const point = await production.forks.currentPoint()
    const at = await production.forks.versionsAt({ point, datasetIds })
    const versions = datasetIds.map((datasetId) => ref(at, datasetId))
    const slicePath = join(directory, "slice.ducklake")
    const served = await production.forks.writeSlice({
      point,
      versions,
      path: slicePath,
      record: async () => undefined,
    })
    return { point, versions, slicePath, served, route: serveProduction(production, served) }
  }

  /** The branch's lake, as a process with its own cache directory opens it. */
  const openBranch = (
    production: TStorage,
    input: { readonly slicePath: string; readonly url: string; readonly cache: string }
  ) =>
    options.openBranch(production, {
      branch: "contract",
      slice: () => input.slicePath,
      production: {
        sliceFilesUrl: `${input.url}slice/`,
        branchFilesUrl: `${input.url}branch/`,
        token: () => TOKEN,
      },
      cacheDirectory: input.cache,
    })

  afterEach(() => {
    setSystemTime()
  })

  describe(label, () => {
    test("a branch reads exactly the sliced versions, as of the point", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const point = await production.forks.currentPoint()
        await commitAfterPoint(production)

        const at = await production.forks.versionsAt({
          point,
          datasetIds: [invoices.id, events.id, salaries.id, later.id],
        })
        const versions = [invoices.id, events.id].map((datasetId) => ref(at, datasetId))
        expect(at.get(later.id)).toBeNull()
        expect(ref(at, invoices.id).versionId).not.toBe(
          (await production.getLatestVersion(invoices.id))?.versionId
        )

        const slicePath = join(directory, "slice.ducklake")
        const recorded: ReadonlySet<string>[] = []
        const served = await production.forks.writeSlice({
          point,
          versions,
          path: slicePath,
          record: async (paths) => {
            recorded.push(new Set(paths))
          },
        })
        expect(recorded).toEqual([served])
        const route = serveProduction(production, served)
        try {
          const branch = await openBranch(production, {
            slicePath,
            url: route.url,
            cache: join(directory, "cache"),
          })
          try {
            expect((await branch.listDatasets()).map((dataset) => dataset.id).sort()).toEqual(
              [events.id, invoices.id].sort()
            )
            expect(await branch.getDataset(salaries.id)).toBeNull()
            expect(await branch.getDataset(later.id)).toBeNull()

            for (const version of versions) {
              expect(await sortedRows(branch.readRows({ datasetId: version.datasetId }))).toEqual(
                await sortedRows(production.readRows(version))
              )
              // The version keeps production's id: the branch's catalog holds production's ids.
              expect(
                (await branch.listVersions(version.datasetId)).map((listed) => listed.versionId)
              ).toEqual([version.versionId])
              // So does its snapshot, as of its commit.
              expect(
                (await branch.getVersion(version.datasetId, version.versionId))?.createdAt
              ).toEqual(
                (await production.getVersion(version.datasetId, version.versionId))?.createdAt
              )
            }
            expect(route.refused()).toBe(0)
          } finally {
            await branch.close?.()
          }
        } finally {
          route.stop()
        }
      })
    })

    // Red check (@sixb/ducklake): in LakeBranchFileStore.sliceRoot, leave the slice's id out of
    // the prefix: the branch's files are listed for every slice.
    test("a branch's writes land under its slice's prefix in production's storage, and nowhere else", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const cut = await cutSlice(production, directory, [invoices.id])
        const before = await sortedRows(production.readRows({ datasetId: invoices.id }))
        const stored = new Set(await options.listStorage(production))
        try {
          const branch = await openBranch(production, {
            slicePath: cut.slicePath,
            url: cut.route.url,
            cache: join(directory, "cache"),
          })
          try {
            const merge = await branch.beginMerge({ dataset: invoicesWithStatus })
            await merge.writeChanges([
              change.delete({ id: "inv-0001" }),
              change.upsert({ id: "inv-9999", customer: "Branch", amount: 1, status: "draft" }),
            ])
            await merge.commit()
            await appendOnBranch(branch, 2_000)

            expect((await sortedRows(branch.readRows({ datasetId: invoices.id }))).length).toBe(
              before.length + 2_000
            )
          } finally {
            await branch.close?.()
          }
        } finally {
          cut.route.stop()
        }

        // Production's versions and rows are as they were.
        expect((await production.getLatestVersion(invoices.id))?.versionId).toBe(
          cut.versions[0]?.versionId
        )
        expect(await sortedRows(production.readRows({ datasetId: invoices.id }))).toEqual(before)

        // Every file the branch wrote is under its slice's prefix, and is all production stores anew.
        const written = await listAll(production, SLICE)
        const added = (await options.listStorage(production)).filter((name) => !stored.has(name))
        expect(written.length).toBeGreaterThan(0)
        expect(added.length).toBe(written.length)
        for (const name of added) {
          expect(name).toContain(SLICE)
          expect(written.some((path) => name.endsWith(path))).toBe(true)
        }
        expect(await listAll(production, OTHER_SLICE)).toEqual([])
      })
    })

    // Red check (@sixb/ducklake): in branch-catalog.ts `ensureBranchCatalog`, import whether or
    // not the schema holds a catalog: the second process asks for the slice again.
    test("a branch opened again, by another process, finds what the first one wrote", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const cut = await cutSlice(production, directory, [invoices.id])
        try {
          const first = await openBranch(production, {
            slicePath: cut.slicePath,
            url: cut.route.url,
            cache: join(directory, "first"),
          })
          let rows: string[]
          let versions: string[]
          try {
            await appendOnBranch(first, 1_500)
            const merge = await first.beginMerge({ dataset: invoicesWithStatus })
            await merge.writeChanges([change.delete({ id: "inv-0010" })])
            await merge.commit()
            rows = await sortedRows(first.readRows({ datasetId: invoices.id }))
            versions = (await first.listVersions(invoices.id)).map((version) => version.versionId)
          } finally {
            await first.close?.()
          }

          // Another machine: no cache, and no slice file (it would import it only once).
          const second = await options.openBranch(production, {
            branch: "contract",
            slice: () => {
              throw new Error("The catalog was imported already")
            },
            production: {
              sliceFilesUrl: `${cut.route.url}slice/`,
              branchFilesUrl: `${cut.route.url}branch/`,
              token: () => TOKEN,
            },
            cacheDirectory: join(directory, "second"),
          })
          try {
            expect(versions.length).toBe(3)
            expect(
              (await second.listVersions(invoices.id)).map((version) => version.versionId)
            ).toEqual(versions)
            expect(await sortedRows(second.readRows({ datasetId: invoices.id }))).toEqual(rows)
          } finally {
            await second.close?.()
          }
        } finally {
          cut.route.stop()
        }
      })
    })

    // Red check (@sixb/ducklake): in BranchFilesEndpoint.deleteUpstream, forward nothing: the
    // branch's replaced file stays in production's storage.
    test("a branch's maintenance deletes its own files and none of production's", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const cut = await cutSlice(production, directory, [invoices.id])
        try {
          const branch = await openBranch(production, {
            slicePath: cut.slicePath,
            url: cut.route.url,
            cache: join(directory, "cache"),
          })
          try {
            await appendOnBranch(branch, 2_000)
            const written = await listAll(production, SLICE)

            // Replacing every row leaves the branch's first file unread by its latest version.
            const replace = await branch.beginWrite({
              dataset: invoicesWithStatus,
              mode: "snapshot",
            })
            await replace.writeRows(
              Array.from({ length: 1_200 }, (_, index) => ({
                id: `rep-${index}`,
                customer: "Replaced",
                amount: index,
                status: null,
              }))
            )
            await replace.commit()

            setSystemTime(new Date(Date.now() + 4 * 60 * 60_000))
            const report = await branch.maintenance?.applyRetention({
              keepVersionsForMs: 60 * 60_000,
              deleteFilesAfterMs: 60 * 60_000,
            })

            const kept = await listAll(production, SLICE)
            expect(report?.deletedFiles ?? 0).toBeGreaterThan(0)
            expect(written.some((path) => !kept.includes(path))).toBe(true)
            expect(cut.route.writes()).toBe(0)
            for (const path of cut.served) {
              expect(await production.forks.openFile(path)).not.toBeNull()
            }
            expect(
              (await sortedRows(branch.readRows(cut.versions[0] as DatasetVersionRef))).length
            ).toBe(
              (await sortedRows(production.readRows(cut.versions[0] as DatasetVersionRef))).length
            )
          } finally {
            await branch.close?.()
          }
        } finally {
          cut.route.stop()
        }
      })
    })

    // Red checks (@sixb/ducklake): in LakeBranchFileStore.location, skip `assertServedPath`, or
    // have `delete` build its location without it: production's file goes; in
    // LakeBranchFileStore.key, build the key from a URL (`objectKey(location)`): on S3, `%2e%2e`
    // reads as `..`, and a file lands outside the slice.
    test("keeps each branch's files under its own slice, and no path outside it", async () => {
      await withLakes(async ({ production }) => {
        const files = production.forks.branchFiles
        const bytes = new TextEncoder().encode("0123456789")
        await files.write(
          SLICE,
          "main/orders/a.parquet",
          new Response(bytes).body as ReadableStream
        )
        await files.write(
          SLICE,
          "main/orders/b.parquet",
          new Response(bytes).body as ReadableStream
        )

        const file = await files.open(SLICE, "main/orders/a.parquet")
        expect(file?.sizeBytes).toBe(10)
        expect(
          new Uint8Array(
            await new Response(file?.read({ start: 2, endInclusive: 5 })).arrayBuffer()
          )
        ).toEqual(bytes.subarray(2, 6))
        expect(await files.open(OTHER_SLICE, "main/orders/a.parquet")).toBeNull()
        expect(await files.list(OTHER_SLICE, { prefix: "", limit: 10 })).toEqual({ files: [] })

        const first = await files.list(SLICE, { prefix: "main/", limit: 1 })
        const second = await files.list(SLICE, { prefix: "main/", limit: 1, after: first.next })
        expect([...first.files, ...second.files].map((listed) => listed.path)).toEqual([
          "main/orders/a.parquet",
          "main/orders/b.parquet",
        ])
        expect(second.next).toBeUndefined()

        for (const outside of ["../x", "a/../../b", "/etc/passwd", "", "a//b", "a\\b"]) {
          const opened = await files.open(SLICE, outside).catch((error) => error)
          expect(opened).toBeInstanceOf(Error)
          const written = await files
            .write(SLICE, outside, new Response(bytes).body as ReadableStream)
            .catch((error) => error)
          expect(written).toBeInstanceOf(Error)
          expect(await files.delete(SLICE, outside).catch((error) => error)).toBeInstanceOf(Error)
        }

        // Nor does a delete reach production's own files, which `..` names from the slice's prefix.
        await seedHistory(production)
        const own = `${SLICE}/main/orders/a.parquet`
        const names = await options.listStorage(production)
        const branchRoot = names.find((name) => name.endsWith(own))?.slice(0, -own.length) ?? ""
        const productionFile = names.find(
          (name) => !name.startsWith(branchRoot) && name.endsWith(".parquet")
        )
        if (!productionFile) throw new Error("Production's lake holds no data file to aim at.")

        const up = "../".repeat(`${branchRoot}${SLICE}`.split("/").length)
        const deleted = await files.delete(SLICE, `${up}${productionFile}`).catch((error) => error)
        expect(deleted).toBeInstanceOf(Error)
        expect(await options.listStorage(production)).toContain(productionFile)

        for (const slice of ["..", "../lakeslice_contract", "a/b", ""]) {
          const opened = await files.open(slice, "main/orders/a.parquet").catch((error) => error)
          expect(opened).toBeInstanceOf(Error)
        }

        // Names a URL would read otherwise stay names of the slice's own files.
        const stored = new Set(await options.listStorage(production))
        const odd = [
          `%2e%2e/${OTHER_SLICE}/x.parquet`,
          "%2e%2e/%2e%2e/x.parquet",
          "main/a#b.parquet",
          "main/a?b.parquet",
          "main/a b%20c.parquet",
        ]
        for (const name of odd) {
          await files.write(SLICE, name, new Response(name).body as ReadableStream)
        }
        for (const name of odd) {
          const read = await files.open(SLICE, name)
          expect(await new Response(read?.read()).text()).toBe(name)
        }
        expect(await listAll(production, OTHER_SLICE)).toEqual([])
        expect(
          (await listAll(production, SLICE)).filter((path) => odd.includes(path)).sort()
        ).toEqual([...odd].sort())
        const added = (await options.listStorage(production)).filter((name) => !stored.has(name))
        expect(added).toHaveLength(odd.length)
        for (const name of added) expect(name).toContain(SLICE)

        await files.delete(SLICE, "main/orders/a.parquet")
        await files.delete(SLICE, "main/orders/missing.parquet")
        expect(await files.open(SLICE, "main/orders/a.parquet")).toBeNull()

        await files.drop(SLICE)
        expect(await files.list(SLICE, { prefix: "", limit: 10 })).toEqual({ files: [] })
      })
    })

    // Red check (@sixb/ducklake): in LakeBranchFileStore.release, delete a gone slice's files
    // whatever their age: those of a slice recorded after the live ones were read go too.
    test("releases a gone slice's branch files once they are past a grace, and a live one's never", async () => {
      await withLakes(async ({ production }) => {
        const files = production.forks.branchFiles
        const body = () => new Response("parquet").body as ReadableStream<Uint8Array>
        await files.write(SLICE, "main/t/live.parquet", body())
        await files.write(OTHER_SLICE, "main/t/gone.parquet", body())

        // A slice recorded after the live ones were read: its files are new, and stay.
        expect(await production.forks.releaseFiles({ liveSlices: [] })).toBe(0)
        expect(await listAll(production, OTHER_SLICE)).toEqual(["main/t/gone.parquet"])

        setSystemTime(new Date(Date.now() + 2 * 60 * 60_000))
        expect(
          await production.forks.releaseFiles({ liveSlices: [{ id: SLICE, files: [] }] })
        ).toBe(1)
        expect(await listAll(production, OTHER_SLICE)).toEqual([])
        expect(await listAll(production, SLICE)).toEqual(["main/t/live.parquet"])
      })
    })

    test("serves the files a slice reads, byte ranges included, and nothing outside them", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const point = await production.forks.currentPoint()
        const at = await production.forks.versionsAt({
          point,
          datasetIds: [invoices.id, salaries.id],
        })
        const cut = (datasetId: string, name: string) =>
          production.forks.writeSlice({
            point,
            versions: [ref(at, datasetId)],
            path: join(directory, name),
            record: async () => undefined,
          })
        const listed = await cut(invoices.id, "invoices.ducklake")
        const others = await cut(salaries.id, "salaries.ducklake")

        expect(listed.size).toBeGreaterThan(0)
        expect([...others].some((path) => listed.has(path))).toBe(false)

        const [path] = [...listed]
        const file = await production.forks.openFile(path as string)
        if (!file) throw new Error(`No file at '${path}'`)
        const whole = new Uint8Array(await new Response(file.read()).arrayBuffer())
        const part = new Uint8Array(
          await new Response(file.read({ start: 4, endInclusive: 11 })).arrayBuffer()
        )
        expect(whole.length).toBe(file.sizeBytes)
        expect(part).toEqual(whole.subarray(4, 12))

        for (const outside of ["../metadata.ducklake", "/etc/passwd", "a/../../b"]) {
          const opened = await production.forks.openFile(outside).catch((error) => error)
          expect(opened === null || opened instanceof Error).toBe(true)
        }
      })
    })

    test("refuses a slice it could not cut exactly", async () => {
      await withLakes(async ({ production, directory }) => {
        await seedHistory(production)
        const point = await production.forks.currentPoint()
        const at = await production.forks.versionsAt({ point, datasetIds: [invoices.id] })
        await commitAfterPoint(production)
        const afterPoint = await production.getLatestVersion(invoices.id)
        if (!afterPoint) throw new Error("No version after the point")

        const refusals = [
          { point, versions: [{ datasetId: invoices.id, versionId: afterPoint.versionId }] },
          { point, versions: [ref(at, invoices.id), ref(at, invoices.id)] },
        ]
        for (const [index, input] of refusals.entries()) {
          const path = join(directory, `refused-${index}.ducklake`)
          const error = await production.forks
            .writeSlice({ ...input, path, record: async () => undefined })
            .catch((caught) => caught)
          expect(error).toBeInstanceOf(Error)
          expect(await Bun.file(path).exists()).toBe(false)
        }
      })
    })
  })
}

/**
 * Invoices with rows in files, deleted rows and rows kept in the catalog, across a schema change;
 * sequenced events; salaries, which no slice here holds.
 */
async function seedHistory(lake: LakeStorage): Promise<void> {
  await lake.createDataset(invoices)
  await commit(lake, invoices, "snapshot", () =>
    Array.from({ length: 3_000 }, (_, index) => ({
      id: `inv-${String(index).padStart(4, "0")}`,
      customer: `customer-${index % 40}`,
      amount: index / 4,
    }))
  )
  await merge(lake, invoices, [
    ...Array.from({ length: 400 }, (_, index) =>
      change.delete({ id: `inv-${String(index * 7).padStart(4, "0")}` })
    ),
  ])
  await merge(lake, invoices, [
    change.delete({ id: "inv-0002" }),
    change.delete({ id: "inv-0003" }),
    change.upsert({ id: "inv-4000", customer: "Before the new column", amount: 40 }),
  ])

  await lake.createDataset(invoicesWithStatus)
  await merge(lake, invoicesWithStatus, [
    change.upsert({ id: "inv-0005", customer: "Edited", amount: 5, status: "paid" }),
    change.upsert({ id: "inv-5000", customer: "New", amount: 50, status: null }),
  ])

  await lake.createDataset(events)
  for (const revision of [1, 2, 3]) {
    await merge(lake, events, [
      change.upsert({ id: `ev-${revision % 2}`, revision, state: `state-${revision}` }),
    ])
  }

  await lake.createDataset(salaries)
  await merge(lake, salaries, [change.upsert({ id: "emp-1", amount: 1_000 })])
}

async function commitAfterPoint(lake: LakeStorage): Promise<void> {
  await merge(lake, invoicesWithStatus, [
    change.upsert({ id: "inv-0006", customer: "After the point", amount: 6, status: "late" }),
  ])
  await merge(lake, salaries, [change.upsert({ id: "emp-2", amount: 2_000 })])
  await lake.createDataset(later)
  await commit(lake, later, "append", () => [{ id: "later-1" }])
}

async function commit(
  lake: LakeStorage,
  dataset: DatasetDefinition,
  mode: "snapshot" | "append",
  rows: () => DatasetRow[]
): Promise<void> {
  const write = await lake.beginWrite({ dataset, mode })
  await write.writeRows(rows())
  await write.commit()
}

async function merge(
  lake: LakeStorage,
  dataset: DatasetDefinition,
  changes: Parameters<Awaited<ReturnType<LakeStorage["beginMerge"]>>["writeChanges"]>[0]
): Promise<void> {
  const session = await lake.beginMerge({ dataset })
  await session.writeChanges(changes)
  await session.commit({ createInitialVersion: true })
}

function ref(
  versions: ReadonlyMap<string, { readonly versionId: string } | null>,
  datasetId: string
): DatasetVersionRef {
  const version = versions.get(datasetId)
  if (!version) throw new Error(`No version of '${datasetId}' at the point`)
  return { datasetId, versionId: version.versionId }
}

async function sortedRows(rows: AsyncIterable<DatasetRow>): Promise<string[]> {
  const lines: string[] = []
  for await (const row of rows) lines.push(JSON.stringify(row))
  return lines.sort()
}

/** Appends rows to the invoices on a branch: one more file of its own. */
async function appendOnBranch(branch: LakeStorage, count: number): Promise<void> {
  const write = await branch.beginWrite({ dataset: invoicesWithStatus, mode: "append" })
  await write.writeRows(
    Array.from({ length: count }, (_, index) => ({
      id: `branch-${count}-${index}`,
      customer: `branch-customer-${index % 17}`,
      amount: index / 3,
      status: "draft",
    }))
  )
  await write.commit()
}

/** Every file of a slice's branch, by path. */
async function listAll(lake: ForkableLakeStorage, sliceId: string): Promise<string[]> {
  const paths: string[] = []
  let after: string | undefined
  for (;;) {
    const page = await lake.forks.branchFiles.list(sliceId, {
      prefix: "",
      limit: 100,
      ...(after === undefined ? {} : { after }),
    })
    paths.push(...page.files.map((file) => file.path))
    if (page.next === undefined) return paths
    after = page.next
  }
}

/**
 * A stand-in for production's lake routes: `slice/` serves the slice's files to its token, and
 * `branch/` keeps the files of the slice each token names. Nothing else.
 */
function serveProduction(lake: ForkableLakeStorage, listed: ReadonlySet<string>) {
  let refused = 0
  let writes = 0
  const slices = new Map([
    [`Bearer ${TOKEN}`, SLICE],
    [`Bearer ${OTHER_TOKEN}`, OTHER_SLICE],
  ])

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const [route, ...segments] = url.pathname.slice(1).split("/")
      const path = segments.map(decodeURIComponent).join("/")
      const sliceId = slices.get(request.headers.get("authorization") ?? "")

      if (route === "slice") {
        if (request.method !== "GET" && request.method !== "HEAD") writes += 1
        const file =
          sliceId === SLICE &&
          listed.has(path) &&
          (request.method === "GET" || request.method === "HEAD")
            ? await lake.forks.openFile(path)
            : null
        if (!file) {
          refused += 1
          return new Response(null, { status: 404 })
        }
        return fileResponse(request, file)
      }

      if (route !== "branch" || !sliceId) {
        refused += 1
        return new Response(null, { status: route === "branch" ? 401 : 404 })
      }

      const files = lake.forks.branchFiles
      if (request.method === "GET" && path === "") {
        const page = await files.list(sliceId, {
          prefix: url.searchParams.get("prefix") ?? "",
          limit: Number(url.searchParams.get("limit") ?? 1_000),
          ...(url.searchParams.get("after") ? { after: `${url.searchParams.get("after")}` } : {}),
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
      if (!file) return new Response(null, { status: 404 })
      return fileResponse(request, file)
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}/`,
    listed,
    refused: () => refused,
    /** Requests that would change one of production's own files. */
    writes: () => writes,
    stop: () => server.stop(true),
  }
}

function fileResponse(
  request: Request,
  file: { readonly sizeBytes: number; readonly lastModified?: Date; read: LakeFileRead }
): Response {
  const headers: Record<string, string> = {
    "content-length": String(file.sizeBytes),
    "accept-ranges": "bytes",
    ...(file.lastModified ? { "last-modified": file.lastModified.toUTCString() } : {}),
  }
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "")
  if (request.method === "HEAD" || !range) {
    return new Response(request.method === "HEAD" ? null : file.read(), { headers })
  }

  const start = Number(range[1])
  const endInclusive = Math.min(Number(range[2]), file.sizeBytes - 1)
  return new Response(file.read({ start, endInclusive }), {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(endInclusive - start + 1),
      "content-range": `bytes ${start}-${endInclusive}/${file.sizeBytes}`,
    },
  })
}

type LakeFileRead = LakeFile["read"]
