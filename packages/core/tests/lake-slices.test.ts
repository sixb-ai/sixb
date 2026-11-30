import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { change, col, defineDataset, defineMarking, SixbHost } from "../src"
import {
  dropLakeSlice,
  issueLakeSliceToken,
  LAKE_SLICE_KEEP_MS,
  type LakeSliceCutHost,
  type LakeSliceHost,
  openLakeBranchFiles,
  openLakeSliceFile,
  releaseLakeSliceFiles,
  type WriteLakeSliceOptions,
  writeLakeSlice,
} from "../src/datasets/lake-slices"
import {
  type DatasetVersionRef,
  InMemoryLakeStorage,
  type LakeFile,
  type LakeForks,
  type ReleaseLakeSliceFilesInput,
  type WriteLakeSliceInput,
} from "../src/lake-storage"
import { createTestSixb } from "../src/testing"
import { MemoryBranchFiles } from "./helpers/memory-branch-files"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const financial = defineMarking("financial")
const invoices = defineDataset("erp.invoices", {
  schema: [col("id", "string"), col("amount", "decimal", { markings: [financial] })],
  primaryKey: "id",
})
const orders = defineDataset("erp.orders", {
  schema: [col("id", "string"), col("total", "float64")],
  primaryKey: "id",
})
const payroll = defineDataset("hr.payroll", {
  schema: [col("id", "string"), col("salary", "float64")],
  primaryKey: "id",
})

/** A lake whose slices and files the tests record and serve from memory. */
class ForkableLake extends InMemoryLakeStorage {
  readonly askedAbout: string[] = []
  readonly slices: WriteLakeSliceInput[] = []
  readonly releases: ReleaseLakeSliceFilesInput[] = []
  readonly branches = new MemoryBranchFiles()
  readonly forks: LakeForks = {
    currentPoint: async () => "point-1",
    versionsAt: async ({ datasetIds }) => {
      this.askedAbout.push(...datasetIds)
      return new Map(
        await Promise.all(
          datasetIds.map(async (id) => [id, await this.getLatestVersion(id)] as const)
        )
      )
    },
    writeSlice: async (input) => {
      this.slices.push(input)
      const files = new Set(input.versions.map(filePath))
      await input.record(files)
      return files
    },
    openFile: async (path) => fileOf(path),
    releaseFiles: async (input) => {
      this.releases.push(input)
      return 0
    },
    branchFiles: this.branches,
  }
}

const filePath = ({ datasetId, versionId }: DatasetVersionRef) =>
  `${datasetId}/${versionId}.parquet`
const fileOf = (path: string): LakeFile => ({
  sizeBytes: path.length,
  read: () => new Response(path).body as ReadableStream<Uint8Array>,
})

async function seed() {
  const lakeStorage = new ForkableLake()
  const host = new SixbHost({
    id: "lake-slices",
    ontology: [],
    datasets: [invoices, orders, payroll],
    markings: [financial],
    ...createTestRuntimeDeps(),
    lakeStorage,
  })
  const trusted = createTestSixb(host)
  await trusted.datasets.ingest(invoices, {
    changes: [change.upsert({ id: "inv-1", amount: "12.00" })],
  })
  await trusted.datasets.ingest(orders, { changes: [change.upsert({ id: "ord-1", total: 3 })] })
  await trusted.datasets.ingest(payroll, { changes: [change.upsert({ id: "emp-1", salary: 9 })] })

  // Nobody holds a grant or a clearance here: a slice holds every dataset all the same.
  const cut = (input: Partial<WriteLakeSliceOptions> = {}) =>
    writeLakeSlice(host, {
      userId: "usr_analyst",
      point: "point-1",
      path: "/tmp/slice",
      branch: "invoice-reminders",
      ...input,
    })

  return { host, lakeStorage, trusted, cut }
}

afterEach(() => {
  setSystemTime()
})

describe("lake slices", () => {
  // Red check: in writeLakeSlice, keep only the datasets a person may view, or those without a
  // marked column, and payroll or the invoices are missing.
  test("hold every dataset production declares, marked columns and all", async () => {
    const { host, lakeStorage, cut } = await seed()

    const slice = await cut()

    const latest = async (datasetId: string) => ({
      datasetId,
      versionId: `${(await lakeStorage.getLatestVersion(datasetId))?.versionId}`,
    })
    expect(slice.versions).toEqual([
      await latest(invoices.id),
      await latest(orders.id),
      await latest(payroll.id),
    ])
    expect(slice).not.toHaveProperty("skipped")
    expect(lakeStorage.askedAbout.sort()).toEqual([invoices.id, orders.id, payroll.id])
    // The producer is recorded as production keeps it.
    expect(lakeStorage.slices).toMatchObject([
      {
        point: "point-1",
        versions: slice.versions.map((version) => ({ ...version, producer: { kind: "ingest" } })),
        path: "/tmp/slice",
      },
    ])
    // The slice is recorded with its person and its exact files.
    const record = await host.storage.lakeSlices?.get({ projectId: host.id, id: slice.id })
    expect(record?.userId).toBe("usr_analyst")
    expect(record?.files).toEqual(slice.versions.map(filePath))
  })

  // Red checks: in openLakeSliceFile, drop the `files.has` check, or the expiry check.
  test("a token reads only its slice's files, and only until it expires", async () => {
    setSystemTime(new Date("2026-11-24T10:00:00.000Z"))
    const { host, cut } = await seed()
    const slice = await cut()
    const { token, expiresAt } = await issueLakeSliceToken(host, { sliceId: slice.id })
    const outside = filePath({ datasetId: payroll.id, versionId: "memory:999" })
    const [inside] = slice.versions.map(filePath)

    expect(expiresAt).toEqual(new Date("2026-11-24T10:15:00.000Z"))
    expect((await openLakeSliceFile(host, { token, path: `${inside}` })).kind).toBe("file")
    expect(await openLakeSliceFile(host, { token, path: outside })).toEqual({ kind: "not_found" })
    expect(await openLakeSliceFile(host, { token: "x".repeat(43), path: `${inside}` })).toEqual({
      kind: "unauthorized",
    })

    setSystemTime(expiresAt)
    expect(await openLakeSliceFile(host, { token, path: `${inside}` })).toEqual({
      kind: "unauthorized",
    })
  })

  test("a slice is cut for a person, and a token issued for a slice that exists", async () => {
    const { host, cut } = await seed()

    const nobody = await cut({ userId: " " }).catch((error) => error)
    const issued = await issueLakeSliceToken(host, { sliceId: "lakeslice_x" }).catch(
      (error) => error
    )

    expect(String(nobody)).toContain("A lake slice is cut for a person")
    expect(String(issued)).toContain("There is no lake slice 'lakeslice_x'")
  })

  test("hold a pinned version instead of the latest, such as the one a projection applied", async () => {
    const { lakeStorage, trusted, cut } = await seed()
    const applied = await lakeStorage.getLatestVersion(orders.id)
    await trusted.datasets.ingest(orders, { changes: [change.upsert({ id: "ord-2", total: 4 })] })
    const latest = await lakeStorage.getLatestVersion(orders.id)

    const slice = await cut({
      branch: "order-reminders",
      pinned: [{ datasetId: orders.id, versionId: `${applied?.versionId}` }],
    })

    expect(applied?.versionId).not.toBe(latest?.versionId)
    expect(slice.versions).toContainEqual({
      datasetId: orders.id,
      versionId: `${applied?.versionId}`,
    })
  })

  // Red check: in writeLakeSlice, build `pinned` as a plain Map (the last pin wins), or skip a
  // pinned dataset whose version is gone as an unpinned one without a version.
  test("refuse two pins of one dataset, or a pinned version that no longer exists", async () => {
    const { host, lakeStorage, trusted, cut } = await seed()
    const applied = await lakeStorage.getLatestVersion(orders.id)
    await trusted.datasets.ingest(orders, { changes: [change.upsert({ id: "ord-2", total: 4 })] })
    const latest = await lakeStorage.getLatestVersion(orders.id)
    const pin = (pinned: { datasetId: string; versionId: string }[]) =>
      cut({ branch: "order-reminders", pinned }).catch((error) => error)

    const twice = await pin([
      { datasetId: orders.id, versionId: `${applied?.versionId}` },
      { datasetId: orders.id, versionId: `${latest?.versionId}` },
    ])
    const gone = await pin([{ datasetId: orders.id, versionId: "memory:999" }])

    expect(String(twice)).toContain(`pins '${orders.id}' at both`)
    expect(String(gone)).toContain("which no longer exists")
    expect(
      await host.storage.lakeSlices.listLive({ projectId: host.id, liveAfter: new Date(0) })
    ).toEqual([])
  })

  test("keep the files of slices a branch may still read", async () => {
    setSystemTime(new Date("2026-11-24T10:00:00.000Z"))
    const { host, lakeStorage, cut } = await seed()
    const slice = await cut()
    await issueLakeSliceToken(host, { sliceId: slice.id })

    setSystemTime(new Date(Date.now() + LAKE_SLICE_KEEP_MS))
    await releaseLakeSliceFiles(host)
    setSystemTime(new Date(Date.now() + 16 * 60_000))
    await releaseLakeSliceFiles(host)

    expect(lakeStorage.releases).toEqual([
      { liveSlices: [{ id: slice.id, files: slice.versions.map(filePath) }] },
      { liveSlices: [] },
    ])
  })

  // Red checks: in openLakeBranchFiles, take the slice from anything but the token's grant, or
  // drop the expiry check; in assertBranchFilePath, let a `..` segment through.
  test("a token reaches its branch's own files, under its slice alone, until it expires", async () => {
    setSystemTime(new Date("2026-11-30T10:00:00.000Z"))
    const { host, accountant, analyst, lakeStorage } = await seed()
    const tokenOf = async (reader: typeof analyst, branch: string) => {
      const slice = await writeLakeSlice(host, reader, { point: "point-1", path: "/tmp/s", branch })
      return { slice, ...(await issueLakeSliceToken(host, reader, { sliceId: slice.id })) }
    }
    const mine = await tokenOf(accountant, "invoice-reminders")
    const theirs = await tokenOf(analyst, "churn")
    const filesOf = async (token: string) => {
      const access = await openLakeBranchFiles(host, { token })
      if (access.kind !== "files") throw new Error(`No files for this token: ${access.kind}`)
      return access.files
    }

    const files = await filesOf(mine.token)
    await files.write("main/orders/a.parquet", new Response("parquet").body as ReadableStream)
    expect([...(lakeStorage.branches.files.get(mine.slice.id)?.keys() ?? [])]).toEqual([
      "main/orders/a.parquet",
    ])
    expect((await files.list({ prefix: "main/", limit: 10 })).files).toHaveLength(1)

    const other = await filesOf(theirs.token)
    expect(await other.open("main/orders/a.parquet")).toBeNull()
    expect((await other.list({ prefix: "", limit: 10 })).files).toEqual([])
    await other.delete("main/orders/a.parquet")
    expect(await files.open("main/orders/a.parquet")).not.toBeNull()

    for (const outside of ["../x", "main/../../x", "", "/etc/passwd", "a\\b"]) {
      const refused = await files.open(outside).catch((error) => error)
      expect(refused).toBeInstanceOf(LakeBranchFilePathError)
    }
    const prefix = await files.list({ prefix: "../", limit: 1 }).catch((error) => error)
    expect(prefix).toBeInstanceOf(LakeBranchFilePathError)

    expect(await openLakeBranchFiles(host, { token: "nope" })).toEqual({ kind: "unauthorized" })
    setSystemTime(mine.expiresAt)
    expect(await openLakeBranchFiles(host, { token: mine.token })).toEqual({
      kind: "unauthorized",
    })
  })

  // Red check: in dropLakeSlice, drop the `branchFiles.drop` call: the branch's files stay.
  test("dropping a slice deletes its tokens and the files its branch wrote", async () => {
    const { host, accountant, lakeStorage } = await seed()
    const slice = await writeLakeSlice(host, accountant, {
      point: "point-1",
      path: "/tmp/s",
      branch: "invoice-reminders",
    })
    const { token } = await issueLakeSliceToken(host, accountant, { sliceId: slice.id })
    const access = await openLakeBranchFiles(host, { token })
    if (access.kind !== "files") throw new Error("No files for this token")
    await access.files.write("main/a.parquet", new Response("parquet").body as ReadableStream)

    await dropLakeSlice(host, slice.id)

    expect(lakeStorage.branches.dropped).toEqual([slice.id])
    expect(lakeStorage.branches.files.has(slice.id)).toBe(false)
    expect(await openLakeBranchFiles(host, { token })).toEqual({ kind: "unauthorized" })

    // Files that cannot go now are left to retention; the slice goes all the same.
    const again = await writeLakeSlice(host, accountant, {
      point: "point-1",
      path: "/tmp/t",
      branch: "b",
    })
    lakeStorage.branches.drop = async () => {
      throw new Error("storage is away")
    }
    const warned = spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      await dropLakeSlice(host, again.id)
      expect(String(warned.mock.calls[0]?.[0])).toContain("lake retention deletes them later")
    } finally {
      warned.mockRestore()
    }
    expect(await host.storage.lakeSlices?.get({ projectId: host.id, id: again.id })).toBeNull()
  })

  test("say which providers a branch needs", async () => {
    const { host } = await seed()
    const withoutGrants: LakeSliceHost = { ...host, id: host.id, storage: {} }
    const withoutForks: LakeSliceCutHost = {
      id: host.id,
      storage: host.storage,
      lakeStorage: {
        getVersion: (datasetId, versionId) => host.lakeStorage.getVersion(datasetId, versionId),
      },
      definitions: host.definitions,
    }

    const noGrants = await issueLakeSliceToken(withoutGrants, { sliceId: "lakeslice_x" }).catch(
      (error) => error
    )
    const noForks = await writeLakeSlice(withoutForks, {
      userId: "usr_analyst",
      point: "point-1",
      path: "/tmp/s",
      branch: "b",
    }).catch((error) => error)

    expect(String(noGrants)).toContain("storage.lakeSlices")
    expect(String(noForks)).toContain("cannot be read from a branch")
    expect(
      await openLakeSliceFile(withoutForks, { token: "x".repeat(43), path: "a" })
    ).toMatchObject({
      kind: "unavailable",
    })
    expect(
      await openLakeSliceFile(withoutGrants, { token: "x".repeat(43), path: "a" })
    ).toMatchObject({
      kind: "unavailable",
    })
    expect(await openLakeBranchFiles(withoutForks, { token: "x".repeat(43) })).toMatchObject({
      kind: "unavailable",
    })
    // A branch's own lake keeps no other branch's files.
    const onBranch: LakeSliceHost = {
      ...host,
      id: host.id,
      lakeStorage: { forks: host.lakeStorage.forks, fork: { ownsVersion: () => true } },
    }
    expect(await openLakeBranchFiles(onBranch, { token: "x".repeat(43) })).toMatchObject({
      kind: "unavailable",
    })
  })
})
