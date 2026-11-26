import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  BRANCH_LAKE_SCHEMA,
  type BranchLoadedCopy,
  type BranchRuntime,
  HOSTED_BRANCH_COPY,
  hostOnBranch,
  parseLoadedCopy,
  readBranchCopy,
} from "@sixb/core/internal/branches"
import { importSnapshot } from "@sixb/core/internal/snapshots"
import type { LakeStorage } from "@sixb/core/lake-storage"
import { migrateStorage, type Storage } from "@sixb/core/storage"
import type { LoadedSixbHost } from "./loadSixb"

// A branch production runs loads the copy production delivered to its sandbox into the database
// production made for it, as its role. It reaches production only with the branch's own
// credential, which reads its objects' files and its lake slice, and nothing else.

/** What the runtime keeps of the copy it loaded, next to its data. */
interface BranchRecord {
  readonly gitBranch: string
  readonly takenAt: string
  readonly userId: string
  /** Production's API. */
  readonly apiUrl: string
  /** The branch's own credential in production. */
  readonly credential?: string
  readonly lake?: {
    readonly sliceId: string
    readonly point: string
  }
  /** What the copy held once loaded, and the types it left out: what a hosted branch reports. */
  readonly objects?: number
  readonly skipped?: BranchLoadedCopy["skipped"]
  /** What a deploy of the branch's code would refuse in what the copy held. */
  readonly refusedByDeploy?: BranchLoadedCopy["refusedByDeploy"]
  /** What a deploy would check that the copy can't. */
  readonly unchecked?: BranchLoadedCopy["unchecked"]
  /** The branch's migrations the copy ran, by type. */
  readonly migrated?: BranchLoadedCopy["migrated"]
}

type BranchIndex = Record<string, BranchRecord>

/** A copy production delivered and the runtime has not loaded yet, beside it (`<name>.copy.json`). */
export interface PendingCopy {
  readonly gitBranch: string
  readonly apiUrl: string
}

/** How far a copy has loaded: the bytes of its spool the load has read. */
export type CopyLoadReport = (
  done: boolean,
  progress: { readonly bytesRead: number; readonly bytes: number; readonly elapsedMs: number }
) => void

/** How often a loading copy says how far it got. */
export const COPY_LOAD_REPORT_EVERY_MS = 10_000

export interface BranchFromProduction {
  /** The project's host on the branch's own data. */
  readonly host: LoadedSixbHost
  readonly namespace: string
  /** Whether this run loaded a new copy; otherwise it reused the last one. */
  readonly copied: boolean
  /** When production's data was copied. */
  readonly takenAt: string
  /** What production's datasets give the branch, or why they give it nothing. */
  readonly lake: "in place" | string
  /** What the copy left out, couldn't check, and the migrations it ran. */
  readonly copy: Pick<BranchLoadedCopy, "skipped" | "refusedByDeploy" | "unchecked" | "migrated">
}

export interface HostedBranchFromProductionInput {
  /** The project's host, loaded as the branch: its gates are on, its providers the project's. */
  readonly host: LoadedSixbHost
  readonly projectRoot: string
  /** The branch's database production made, as the role limited to it. */
  readonly storage: Storage
  /** That database, as the role: the branch's lake catalog is kept there too. */
  readonly database: { readonly url: string; readonly schema: string }
  /** The key production's requests carry, and the origin people open the branch at. */
  readonly hosted: NonNullable<BranchRuntime["hosted"]>
  /** Told how far a new copy has loaded: a large one takes minutes. */
  readonly onLoading?: CopyLoadReport
}

/**
 * A branch production runs: the copy production delivered beside its checkout, loaded into the
 * database production made for the branch, empty for each copy. Production has the copy's slice
 * as received already: it wrote the copy whole.
 */
export async function hostedBranchFromProduction(
  input: HostedBranchFromProductionInput
): Promise<BranchFromProduction> {
  const directory = await branchesDirectory(input.projectRoot)
  const index = await readIndex(directory)
  const name = HOSTED_BRANCH_COPY
  const spool = join(directory, `${name}.copy`)
  const fetched = await stat(spool).then(
    () => true,
    () => false
  )
  if (fetched) {
    // Production made the database anew for this copy: the last one is gone with it, so a load
    // that fails leaves the branch with no copy, never with the last one's record over an empty
    // database.
    delete index[name]
    await writeIndex(directory, index)

    const load = trackCopyLoad((await stat(spool)).size, input.onLoading ?? (() => {}))
    try {
      await loadCopy({
        host: input.host,
        // The branch migrates its database as its role, then loads. A failed load is left to the
        // next copy, which drops it.
        target: {
          open: async () => {
            await migrateStorage(input.storage, {
              projectId: input.host.id,
              ontology: input.host.definitions.ontology as never,
              security: input.host.definitions.security,
            })
            return input.storage
          },
          discard: async () => undefined,
        },
        directory,
        index,
        name,
        spool,
        onRead: load.read,
      })
    } finally {
      load.stop()
    }
    load.done()
  }

  const record = index[name]
  if (!record) {
    throw new Error(
      "[SixbDev] This branch has no copy of production: production delivers one when it opens the branch, and a copy that failed to load is gone. Refresh it from production."
    )
  }

  const { lakeStorage, lake } = branchLake(input.host, directory, name, record, input.database)
  const credential = record.credential
  const runtime: BranchRuntime = {
    person: { userId: record.userId },
    production: {
      url: record.apiUrl,
      authorization: async () => (credential ? `Bearer ${credential}` : ""),
    },
    takenAt: record.takenAt,
    hosted: input.hosted,
  }
  const host = hostOnBranch(input.host, {
    storage: input.storage,
    ...(lakeStorage ? { lakeStorage } : {}),
    runtime,
  }) as LoadedSixbHost

  return {
    host,
    namespace: name,
    copied: fetched,
    takenAt: record.takenAt,
    lake,
    copy: copyReport(record),
  }
}

/** What the copy says of its types; a record an earlier CLI wrote reads with its defaults. */
function copyReport(record: BranchRecord): BranchFromProduction["copy"] {
  const { skipped, refusedByDeploy, unchecked, migrated } = parseLoadedCopy({
    takenAt: record.takenAt,
    objects: record.objects ?? 0,
    ...copyTypes(record),
  })!
  return { skipped, refusedByDeploy, unchecked, migrated }
}

function copyTypes(record: BranchRecord) {
  return {
    skipped: record.skipped ?? [],
    refusedByDeploy: record.refusedByDeploy ?? [],
    unchecked: record.unchecked ?? [],
    migrated: record.migrated ?? [],
  }
}

/** The copy a branch's runtime loaded, as its index records it, or null before it has. */
export async function loadedCopyOf(
  projectRoot: string,
  name: string
): Promise<BranchLoadedCopy | null> {
  const text = await readFile(join(projectRoot, ".sixb", "branches", "index.json"), "utf8").catch(
    () => null
  )
  const record = text ? (JSON.parse(text) as BranchIndex)[name] : undefined
  if (!record) return null
  return parseLoadedCopy({
    takenAt: record.takenAt,
    objects: record.objects ?? 0,
    ...copyTypes(record),
    lakeSliceId: record.lake?.sliceId ?? null,
  })
}

/**
 * Counts what a load reads of its copy, and reports it when the load starts, every
 * `COPY_LOAD_REPORT_EVERY_MS`, and once the caller says it is done.
 */
export function trackCopyLoad(
  bytes: number,
  report: CopyLoadReport
): { read(count: number): void; stop(): void; done(): void } {
  const started = Date.now()
  let bytesRead = 0
  const progress = () => ({ bytesRead, bytes, elapsedMs: Date.now() - started })

  report(false, progress())
  const ticker = setInterval(() => report(false, progress()), COPY_LOAD_REPORT_EVERY_MS)

  return {
    read(count) {
      bytesRead += count
    },
    stop() {
      clearInterval(ticker)
    },
    done() {
      clearInterval(ticker)
      report(true, progress())
    },
  }
}

/**
 * The slice production cut, as the copy carried it: the lake imports it into the branch's database
 * the first time it opens there.
 */
const LAKE_SLICE_FILE = "lake-slice.ducklake"

/** What the CLI keeps in a branch's directory: the slice it imports, and production's files. */
const BRANCH_LAKE_FILES = [LAKE_SLICE_FILE, "lake-cache"]

async function loadCopy(input: {
  readonly host: LoadedSixbHost
  /** Where the copy goes, and how to discard it when it fails: nothing of a failed copy stays. */
  readonly target: { open(): Promise<Storage>; discard(): Promise<void> }
  readonly directory: string
  readonly index: BranchIndex
  readonly name: string
  readonly spool: string
  /** Told how many bytes of the spool the load read, as it reads them. */
  readonly onRead: (count: number) => void
}): Promise<void> {
  const pending = JSON.parse(await readFile(`${input.spool}.json`, "utf8")) as PendingCopy
  const namespace = await input.target.open()
  const copy = readBranchCopy(
    counted(Bun.file(input.spool).stream() as unknown as AsyncIterable<Uint8Array>, input.onRead)
  )
  // Read once: the copy's stream is spent after it.
  let rest: Awaited<ReturnType<typeof copy.rest>> | undefined
  // The import reads the snapshot again from the spool when it loads without the types the
  // branch's gate refused: the first read is the one counted.
  let reads = 0
  const snapshot = () =>
    reads++ === 0
      ? copy.snapshot
      : readBranchCopy(Bun.file(input.spool).stream() as unknown as AsyncIterable<Uint8Array>)
          .snapshot

  try {
    // The import runs the branch's gate on the copy, with its migrations, as a deploy would.
    const report = await importSnapshot({
      snapshot,
      storage: namespace,
      ontology: input.host.definitions.ontology as never,
      projections: input.host.definitions.projections,
      migrations: input.host.definitions.migrations.list(),
    })
    rest = await copy.rest()

    // Only the CLI's own files go: the directory may hold something of the project's too.
    const branchDirectory = join(input.directory, input.name)
    await mkdir(branchDirectory, { recursive: true, mode: 0o700 })
    await chmod(branchDirectory, 0o700)
    for (const file of BRANCH_LAKE_FILES) {
      await rm(join(branchDirectory, file), { recursive: true, force: true })
    }
    if (rest) {
      await writeFile(join(branchDirectory, LAKE_SLICE_FILE), rest.catalog, { mode: 0o600 })
    }

    input.index[input.name] = {
      gitBranch: pending.gitBranch,
      takenAt: report.takenAt,
      userId: report.takenBy.id,
      apiUrl: pending.apiUrl,
      objects: report.types.reduce((total, type) => total + type.objects, 0),
      skipped: report.skipped.map((skip) => ({ ...skip, findings: [...skip.findings] })),
      refusedByDeploy: report.types.flatMap((type) =>
        type.refusedByDeploy.length > 0
          ? [{ objectTypeId: type.objectTypeId, findings: [...type.refusedByDeploy] }]
          : []
      ),
      unchecked: report.types.flatMap((type) =>
        type.unchecked.length > 0
          ? [{ objectTypeId: type.objectTypeId, lines: [...type.unchecked] }]
          : []
      ),
      migrated: report.types.flatMap((type) =>
        type.migrationIds.length > 0
          ? [{ objectTypeId: type.objectTypeId, migrationIds: [...type.migrationIds] }]
          : []
      ),
      ...(rest
        ? {
            credential: rest.lake.credential,
            lake: { sliceId: rest.lake.sliceId, point: rest.lake.point },
          }
        : {}),
    }
    await writeIndex(input.directory, input.index)
  } catch (error) {
    // Nothing of a failed copy is kept, here or in production. A load that failed before its
    // lake part was read reads it from the spool.
    await input.target.discard().catch(() => undefined)
    const lake = rest === undefined ? await spooledLake(input.spool).catch(() => null) : rest?.lake
    if (lake) {
      await deleteSlice(pending.apiUrl, lake.credential, lake.sliceId).catch(() => undefined)
    }
    throw error
  } finally {
    await rm(input.spool, { force: true })
    await rm(`${input.spool}.json`, { force: true })
  }
}

/**
 * Production's datasets on the branch, read in place, when the project's lake can be branched: its
 * catalog in the branch's database, production's files and the branch's own through production.
 */
function branchLake(
  host: LoadedSixbHost,
  directory: string,
  name: string,
  record: BranchRecord,
  database: { readonly url: string; readonly schema: string }
): { readonly lakeStorage?: LakeStorage; readonly lake: string } {
  const credential = record.credential
  if (!record.lake || !credential) {
    return { lake: "production's lake cannot be branched: no dataset is copied" }
  }

  const openBranch = host.lakeStorage.openBranch
  if (!openBranch) {
    return {
      lake: "the project's local lake cannot read production's datasets in place: use DuckLake",
    }
  }

  if (database.schema === BRANCH_LAKE_SCHEMA) {
    throw new Error(
      `[SixbDev] Production's storage schema is named ${BRANCH_LAKE_SCHEMA}, which a branch keeps its lake catalog in. Name production's schema otherwise.`
    )
  }

  const sliceId = record.lake.sliceId
  const lakeStorage = openBranch.call(host.lakeStorage, {
    database: { url: database.url, schema: BRANCH_LAKE_SCHEMA },
    slice: () => join(directory, name, LAKE_SLICE_FILE),
    production: {
      sliceFilesUrl: new URL("api/lake/slice-files/", apiBase(record.apiUrl)).toString(),
      branchFilesUrl: new URL("api/lake/branch-files/", apiBase(record.apiUrl)).toString(),
      // Asked for once, then again only when production answers that the last one expired.
      // Production renews it while its person may still copy production to a branch.
      token: async () => (await renewToken(record.apiUrl, credential, sliceId)).value,
    },
    cacheDirectory: join(directory, name, "lake-cache"),
  })
  return { lakeStorage, lake: "in place" }
}

async function renewToken(apiUrl: string, credential: string, sliceId: string) {
  const response = await fetch(new URL("api/branches/lake-token", apiBase(apiUrl)), {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
    body: JSON.stringify({ sliceId }),
  })
  const body = (await response.json().catch(() => null)) as {
    token?: string
    expiresAt?: string
    error?: string
  } | null
  if (!response.ok || !body?.token || !body.expiresAt) {
    throw new Error(
      body?.error ??
        `[SixbCLI] Production refused a new lake token (${response.status}). Refresh the branch from production.`
    )
  }
  return { value: body.token, expiresAt: Date.parse(body.expiresAt) }
}

async function* counted(
  stream: AsyncIterable<Uint8Array>,
  onRead: (count: number) => void
): AsyncGenerator<Uint8Array> {
  for await (const chunk of stream) {
    onRead(chunk.length)
    yield chunk
  }
}

/** The lake part of a spooled copy, read through to its end: a copy cut short throws. */
async function spooledLake(path: string) {
  const copy = readBranchCopy(Bun.file(path).stream() as unknown as AsyncIterable<Uint8Array>)
  for await (const _ of copy.snapshot) {
    // The snapshot is the branch's to load: only what follows it is read here.
  }
  return (await copy.rest())?.lake ?? null
}

async function deleteSlice(apiUrl: string, credential: string, sliceId: string): Promise<void> {
  await fetch(new URL(`api/branches/slices/${encodeURIComponent(sliceId)}`, apiBase(apiUrl)), {
    method: "DELETE",
    headers: { authorization: `Bearer ${credential}` },
  })
}

/**
 * Where this checkout keeps its branches: copies of production's data, their catalogs and caches,
 * and each branch's credential. Its owner's only, whatever the umask or an older run left.
 */
async function branchesDirectory(projectRoot: string): Promise<string> {
  const directory = join(projectRoot, ".sixb", "branches")
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  return directory
}

async function readIndex(directory: string): Promise<BranchIndex> {
  const text = await readFile(join(directory, "index.json"), "utf8").catch(() => null)
  return text ? (JSON.parse(text) as BranchIndex) : {}
}

/** The index holds each branch's credential: readable by its owner only. */
async function writeIndex(directory: string, index: BranchIndex): Promise<void> {
  const file = join(directory, "index.json")
  await writeFile(file, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 })
  await chmod(file, 0o600)
}

function apiBase(apiUrl: string): string {
  return apiUrl.endsWith("/") ? apiUrl : `${apiUrl}/`
}
