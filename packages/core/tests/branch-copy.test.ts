import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  can,
  change,
  col,
  defineDataset,
  defineGroup,
  defineMarking,
  defineObjectType,
  defineRole,
  InMemoryLakeStorage,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
} from "../src"
import { copyForBranch } from "../src/branches/copy"
import { readBranchCopy } from "../src/branches/wire"
import { liveLakeSlices } from "../src/datasets/lake-slices"
import type { LakeForks } from "../src/lake-storage"
import { decodeSnapshot, fromColumns, type SnapshotRecord } from "../src/snapshots/format"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const salary = defineMarking("salary")
const orders = defineDataset("copy.orders", {
  schema: [col("id", "string"), col("total", "float64")],
  primaryKey: "id",
})
const payroll = defineDataset("copy.payroll", {
  schema: [col("id", "string"), col("amount", "float64", { markings: [salary] })],
  primaryKey: "id",
})
const Employee = defineObjectType({
  id: "employee",
  name: "Employee",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("team", "string", { query: { searchable: true, filterable: true } }),
    prop("salary", "double", { markings: [salary] }),
  ],
})
const developers = defineGroup("developers")
const viewers = defineGroup("viewers")
// Developers manage the source, see only their own team's employees, never a salary, and no
// dataset: what they copy is all of production's data all the same.
const roles = [
  defineRole("developers", {
    grantedTo: [developers],
    grants: [
      can.manage(project.source),
      can.view(Employee).where((employee) => employee.p.team.eq("platform")),
    ],
  }),
  defineRole("viewers", { grantedTo: [viewers], grants: [can.view(orders)] }),
]

/** A lake whose slices write a catalog file and record their files, as DuckLake does. */
class ForkableLake extends InMemoryLakeStorage {
  readonly forks: LakeForks = {
    currentPoint: async () => "point-1",
    versionsAt: async ({ datasetIds }) =>
      new Map(
        await Promise.all(
          datasetIds.map(async (id) => [id, await this.getLatestVersion(id)] as const)
        )
      ),
    writeSlice: async (input) => {
      const files = new Set(input.versions.map((version) => `${version.versionId}.parquet`))
      await input.record(files)
      await Bun.write(input.path, "catalog")
      return files
    },
    openFile: async () => null,
    releaseFiles: async () => 0,
    // A copy never reaches the branch's own lake files.
    branchFiles: {
      open: async () => null,
      write: async () => {},
      delete: async () => {},
      list: async () => ({ files: [] }),
      drop: async () => {},
    },
  }
}

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "sixb-branch-copy-"))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function production() {
  const host = new SixbHost({
    id: "branch-copy",
    ontology: [Employee],
    datasets: [orders, payroll],
    markings: [salary],
    groups: [developers, viewers],
    roles,
    ...createTestRuntimeDeps(),
    lakeStorage: new ForkableLake(),
  })
  const trusted = createTestSixb(host)
  await trusted.datasets.ingest(orders, { changes: [change.upsert({ id: "o-1", total: 1 })] })
  await trusted.datasets.ingest(payroll, { changes: [change.upsert({ id: "e-1", amount: 9 })] })
  for (const [id, team] of [
    ["e-1", "platform"],
    ["e-2", "finance"],
  ]) {
    await trusted.objects(Employee).upsert({ properties: { id, team, salary: 100 } })
  }
  for (const id of ["usr_alice", "usr_bob"]) {
    await host.storage.auth?.users.create({ projectId: host.id, id, email: `${id}@x.test` })
  }
  const person = (groupId: string, sessionId?: string) =>
    resolveAuthorizationContext({
      principal: { type: "user", id: "usr_alice" },
      ...(sessionId ? { sessionId } : {}),
      groupIds: [groupId],
      roles: host.definitions.security.listResolvedRoles(),
    })
  const copy = (
    groupId: string = developers.id,
    credential?: { readonly type: "session" | "accessToken"; readonly id: string }
  ) =>
    copyForBranch(host, {
      person: person(groupId, credential?.type === "session" ? credential.id : undefined),
      branch: "feature/x",
      directory,
      ...(credential ? { credential } : {}),
    })
  const live = () =>
    host.storage.lakeSlices!.listLive({ projectId: host.id, liveAfter: new Date(0) })
  return { host, copy, live }
}

/** The snapshot's records and the lake part of a copy, read whole. */
async function received(parts: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = []
  for await (const part of parts) chunks.push(part)

  const copy = readBranchCopy(
    (async function* () {
      yield* chunks
    })()
  )
  const records: SnapshotRecord[] = []
  for await (const record of decodeSnapshot(copy.snapshot)) records.push(record)
  return { records, rest: await copy.rest() }
}

describe("a copy for a branch", () => {
  // Red checks: in export.ts `takeSnapshot`, read through a principal scope for `takenBy` with
  // Alice's groups: e-2 and every salary stay out; in `writeLakeSlice`, keep only the datasets a
  // person may view: the slice holds neither dataset.
  test("holds all of production's data, whatever its person reads", async () => {
    const { copy, live } = await production()
    const { records, rest } = await received(copy())

    const manifest = records[0]
    expect(manifest?.kind === "manifest" && manifest.takenBy).toEqual({
      type: "user",
      id: "usr_alice",
    })
    const employees = records.flatMap((record) =>
      record.kind === "objects" && record.objectTypeId === Employee.id ? [record] : []
    )
    expect(employees.flatMap((page) => page.ids).sort()).toEqual(["e-1", "e-2"])
    expect(employees.flatMap(fromColumns).map((properties) => properties.salary)).toEqual([
      100, 100,
    ])

    const members = records.find((record) => record.kind === "members")
    expect(members?.kind === "members" && members.users.map((user) => user[0]).sort()).toEqual([
      "usr_alice",
      "usr_bob",
    ])

    const [slice] = await live()
    expect(slice?.versions.map((version) => version.datasetId).sort()).toEqual([
      orders.id,
      payroll.id,
    ])
    expect(rest?.lake.sliceId).toBe(slice?.id)
  })

  // Red check: in `copyForBranch`, keep the slice of a copy that did not complete.
  test("leaves no slice when the branch goes away before its end", async () => {
    const { copy, live } = await production()
    const parts = copy()

    // Read up to the lake slice's first part: the slice is cut, the copy not received whole.
    for (let next = await parts.next(); !next.done; next = await parts.next()) {
      if (next.value[0] !== 1) break
    }
    expect(await live()).toHaveLength(1)
    await parts.return(undefined)

    expect(await live()).toEqual([])
  })

  // Red checks: in `copyForBranch`, record no credential hash with the slice; record no
  // `credentialMintedBy`: revoking the token the copy was taken with no longer ends the credential.
  test("hands the branch a credential its slice records, and only by its hash", async () => {
    const { copy, live } = await production()
    const { rest } = await received(copy(developers.id, { type: "accessToken", id: "tok_alice" }))
    const [slice] = await live()

    expect(rest?.lake.credential).toStartWith("sixb_branch_")
    expect(slice?.credentialHash).toBe(
      createHash("sha256").update(`${rest?.lake.credential}`).digest("hex")
    )
    // With the groups the copy was taken with, which the grant it re-checks keeps to.
    expect(slice?.credentialGroupIds).toEqual([developers.id])
    // With what the person signed in with, which the credential dies with.
    expect(slice?.credentialMintedBy).toEqual({ type: "accessToken", id: "tok_alice" })
  })

  // Red check: capture the copy in the person's activity again: it opens a visit on a page no one
  // saw. A copy goes to production's log, not to app usage.
  test("is no visit in its person's activity", async () => {
    const { host, copy } = await production()
    const captured = spyOn(host.activity, "capture")
    const log = spyOn(console, "info").mockImplementation(() => {})
    try {
      for await (const _ of copy(developers.id, { type: "session", id: "ses_alice" })) void _

      expect(captured).not.toHaveBeenCalled()
      expect(log.mock.calls.flat().join("\n")).toContain(
        'to branch "feature/x", signed in with a session'
      )
    } finally {
      captured.mockRestore()
      log.mockRestore()
    }
  })

  // Red check: drop the grant check from `copyForBranch`.
  test("refuses a person who may not manage the project's source", async () => {
    const { copy, live } = await production()
    const refused = await copy(viewers.id)
      .next()
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("can.manage(project.source)")
    expect(await live()).toEqual([])
  })

  // Red check: in `liveLakeSlices`, drop the `isUnreceivedCopy` filter: retention keeps the files
  // of a copy no branch ever held.
  test("lets the slice of a copy no branch confirmed lapse within the hour", async () => {
    const { host } = await production()
    const hourAgo = new Date(Date.now() - 61 * 60_000)
    const slice = (id: string, extra: object = {}) =>
      host.storage.lakeSlices!.create({
        id,
        projectId: host.id,
        userId: "usr_alice",
        branch: "feature/x",
        point: "point",
        versions: [],
        files: [],
        createdAt: hourAgo,
        ...extra,
      })
    await slice("slice_unconfirmed", { credentialHash: "a".repeat(64) })
    await slice("slice_confirmed", { credentialHash: "b".repeat(64), receivedAt: hourAgo })
    // A slice cut for no branch credential keeps its own rule.
    await slice("slice_plain")
    await slice("slice_fresh", { credentialHash: "c".repeat(64), createdAt: new Date() })

    const ids = (await liveLakeSlices(host)).map((live) => live.id).sort()
    expect(ids).toEqual(["slice_confirmed", "slice_fresh", "slice_plain"])
  })
})
