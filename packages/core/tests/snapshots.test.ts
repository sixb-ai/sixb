import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { UserRef } from "../src/ontology/user-ref"
import {
  exportSnapshot,
  hostSnapshotSource,
  readSnapshotFile,
  writeSnapshotFile,
} from "../src/snapshots"
import { deploy, readAll } from "./helpers/snapshot-desk"

afterEach(() => {
  jest.useRealTimers()
})

describe("a snapshot holds all of production, whoever it is taken for", () => {
  // Reproduce: read the export through a principal scope for `takenBy`, with Alice's groups, in
  // takeSnapshot, and the hidden ticket, the notes, the codes, the invoices and Bob stay out.
  test("an agent's snapshot holds every object, link, marked value, vector and member", async () => {
    const { host, optionsFor } = await deploy()
    const { records, text } = await readAll(exportSnapshot(hostSnapshotSource(host), optionsFor()))

    const manifest = records[0]
    expect(manifest?.kind === "manifest" && manifest.takenBy).toEqual({
      type: "user",
      id: "usr_alice",
    })
    expect(
      manifest?.kind === "manifest" && manifest.types.map((type) => type.objectTypeId)
    ).toEqual(["invoice", "team", "ticket"])

    const ids = records.flatMap((record) => (record.kind === "objects" ? record.ids : []))
    expect(ids.sort()).toEqual(["inv-1", "t-hidden", "t-mine", "t-open", "team-1"])

    const links = records.flatMap((record) =>
      record.kind === "links" ? record.rows.map((row) => `${record.sourceTypeId}:${row[3]}`) : []
    )
    expect(links.sort()).toEqual([
      "team:t-hidden",
      "team:t-mine",
      "team:t-open",
      "ticket:team-1",
      "ticket:team-1",
      "ticket:team-1",
    ])
    expect(text).toContain("secret-note-t-hidden")
    expect(text).toContain("secret-code-t-open")

    const profiles = records.flatMap((record) =>
      record.kind === "vectors" ? [record.profile] : []
    )
    expect(profiles.sort()).toEqual(["notes", "titles"])

    const members = records.find((record) => record.kind === "members")
    expect(members?.kind === "members" && members.users.map((user) => user[0]).sort()).toEqual([
      "usr_alice",
      "usr_bob",
    ])
  })

  // The version applied is absent here: no projection ran, and the snapshot cut no lake slice, so
  // the type travels as created objects, which its projection cannot update on the branch. What it
  // feeds comes from its definition, the primary property aside: reproduce by leaving
  // `propertyIds` out of `projectionsByType`.
  test("a type a projection feeds says so", async () => {
    const { host, optionsFor } = await deploy()
    const { records } = await readAll(exportSnapshot(hostSnapshotSource(host), optionsFor()))
    const manifest = records[0]
    const invoice =
      manifest?.kind === "manifest"
        ? manifest.types.find((type) => type.objectTypeId === "invoice")
        : undefined
    expect(invoice?.projection).toEqual({
      projectionId: "snapshot_invoices",
      datasetId: "snapshot_books",
      propertyIds: [],
      notReprojectable: "the branch does not read production's datasets in place",
    })
  })

  // Reproduce: drop the `takenBy` check from takeSnapshot, and a service account takes one.
  test("a snapshot is taken for a person", async () => {
    const { host } = await deploy()
    const refused = await readAll(
      exportSnapshot(hostSnapshotSource(host), {
        takenBy: { type: "serviceAccount", id: "svc_reports" } as unknown as UserRef,
      })
    ).catch((error: unknown) => error)

    expect(String(refused)).toContain("A snapshot is taken for a person")
  })
})

describe("a snapshot in a file", () => {
  // Reproduce: drop the `ended` check from decodeSnapshot, and the cut file reads as complete.
  test("a file holds a snapshot, and a cut one is refused", async () => {
    const { host, optionsFor } = await deploy()
    const directory = await mkdtemp(join(tmpdir(), "sixb-snapshot-"))

    try {
      const path = join(directory, "production.sixbsnap")
      const written = await writeSnapshotFile(
        path,
        exportSnapshot(hostSnapshotSource(host), optionsFor())
      )
      expect(written.bytes).toBeGreaterThan(0)

      const { records } = await readAll(readSnapshotFile(path))
      expect(records.at(-1)?.kind).toBe("end")

      const bytes = await Bun.file(path).bytes()
      await writeFile(path, bytes.subarray(0, bytes.length - 3))
      const cut = await readAll(readSnapshotFile(path)).catch((error: unknown) => error)
      expect(String(cut)).toContain("The snapshot is incomplete")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe("production's side of a snapshot", () => {
  // Reproduce: remove withinDuration from takeSnapshot, and the stalled export never ends.
  test("a consumer that stops reading ends the snapshot at its duration cap", async () => {
    const { host, optionsFor } = await deploy()
    jest.useFakeTimers()

    const snapshot = exportSnapshot(hostSnapshotSource(host), {
      ...optionsFor({ type: "user", id: "usr_bob" }),
      concurrency: 1,
      pageSize: 1,
      maxDurationMs: 1_000,
    })
    await snapshot.next()
    await snapshot.next()

    jest.advanceTimersByTime(1_001)
    const ended = await (async () => {
      for await (const _ of snapshot) {
        // Drains the frames read before the cap.
      }
    })().catch((error: unknown) => error)

    expect(String(ended)).toContain("still being read after 1000 ms")
  })
})
