import { describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  defineMarking,
  defineObjectType,
  type EmbeddingModel,
  link,
  OntologyRegistry,
  prop,
  ref,
  SixbHost,
} from "../src"
import {
  branchNamespaces,
  exportSnapshot,
  hostSnapshotSource,
  importSnapshot,
  readSnapshotFile,
  spoolSnapshot,
  writeSnapshotFile,
} from "../src/snapshots"
import { InMemoryStorage, type Storage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import {
  confidential,
  deploy,
  Invoice,
  names,
  projectId,
  readAll,
  Team,
  Ticket,
} from "./helpers/snapshot-desk"
import { createTestRuntimeDeps } from "./test-runtime-deps"

function importInto(storage: Storage, chunks: readonly Uint8Array[], ontology?: OntologyRegistry) {
  return importSnapshot({
    snapshot: async function* () {
      yield* chunks
    },
    storage,
    ontology: ontology ?? new OntologyRegistry({ sources: [Team, Ticket, Invoice] }),
  })
}

describe("what an import reports", () => {
  test("a copy taken for an agent holds every type, object, vector and member", async () => {
    const { host, optionsFor } = await deploy()
    const { chunks } = await readAll(exportSnapshot(hostSnapshotSource(host), optionsFor()))

    const report = await importInto(new InMemoryStorage(), chunks)
    expect(report.skipped).toEqual([])
    expect(report.users).toBe(2)
    expect(report.types.map(({ objectTypeId, objects }) => [objectTypeId, objects])).toEqual([
      ["invoice", 1],
      ["team", 1],
      ["ticket", 3],
    ])
    expect(report.types.find((type) => type.objectTypeId === "ticket")).toMatchObject({
      links: 3,
      vectors: 6,
    })
  })

  test("a type a projection feeds is named, imported as created objects", async () => {
    const { host, optionsFor } = await deploy()
    const manager = await readAll(
      exportSnapshot(hostSnapshotSource(host), optionsFor({ type: "user", id: "usr_bob" }))
    )

    const report = await importInto(new InMemoryStorage(), manager.chunks)
    expect(report.types.find((type) => type.objectTypeId === "invoice")).toMatchObject({
      objects: 1,
      projectionId: "snapshot_invoices",
    })
  })

  // Reproduce: drop assertComplete from importSnapshot, and a stream missing a page imports.
  test("a stream whose end counts more than it holds is refused", async () => {
    const { host, optionsFor } = await deploy()
    const { records } = await readAll(exportSnapshot(hostSnapshotSource(host), optionsFor()))
    const { encodeSnapshotFrame, SNAPSHOT_SIGNATURE } = await import("../src/snapshots/format")

    // The frames of the export, less its first page of tickets.
    const firstTickets = records.findIndex(
      (record) => record.kind === "objects" && record.objectTypeId === "ticket"
    )
    const frames = [
      SNAPSHOT_SIGNATURE,
      ...(await Promise.all(
        records
          .filter((_, index) => index !== firstTickets)
          .map((record) => encodeSnapshotFrame(record, { compress: true }))
      )),
    ]

    const branch = new InMemoryStorage()
    const refused = await importInto(branch, frames).catch((error: unknown) => error)
    expect(String(refused)).toContain("it says it holds")

    // Reproduce: check the counts after `loadSnapshot` returns, and the rows stay.
    expect((await branch.objects.list({ projectId, limit: 1 })).total).toBe(0)
  })

  // Reproduce: return the end record in `loadRecords` without awaiting what was read ahead, and
  // both streams import.
  test("a frame or bytes after the end are refused, and nothing is loaded", async () => {
    const { host, optionsFor } = await deploy()
    const { chunks, records } = await readAll(
      exportSnapshot(hostSnapshotSource(host), optionsFor())
    )
    const { encodeSnapshotFrame } = await import("../src/snapshots/format")
    const extraFrame = await encodeSnapshotFrame(records.at(-1)!, { compress: true })

    for (const [trailer, error] of [
      [extraFrame, "frames follow its end"],
      [new Uint8Array([1, 2, 3]), "The snapshot is incomplete"],
    ] as const) {
      const branch = new InMemoryStorage()
      const refused = await importInto(branch, [...chunks, trailer]).catch(
        (failure: unknown) => failure
      )

      expect(String(refused)).toContain(error)
      expect((await branch.objects.list({ projectId, limit: 1 })).total).toBe(0)
    }
  })
})

describe("importing a snapshot into a branch", () => {
  // Reproduce: read the export through a principal scope for `takenBy`, with Ada's groups, in
  // takeSnapshot, and `ssn` stays in production: the edit then fails for its missing value.
  test("a required marked property travels with its value, whoever takes the copy", async () => {
    const pii = defineMarking("pii")
    const Person = defineObjectType({
      id: "person",
      name: "Person",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("name", "string"),
        prop("ssn", "string", { required: true, markings: [pii] }),
      ],
    })
    const production = new SixbHost({
      id: projectId,
      ontology: [Person],
      markings: [pii],
      ...createTestRuntimeDeps(),
    })
    await createTestSixb(production)
      .objects(Person)
      .upsert({ properties: { id: "p1", name: "Ada", ssn: "078-05-1121" } })

    // Ada holds no clearance for `ssn`.
    const { chunks } = await readAll(
      exportSnapshot(hostSnapshotSource(production), {
        takenBy: { type: "user", id: "usr_ada" },
      })
    )

    const storage = new InMemoryStorage()
    await importInto(storage, chunks, new OntologyRegistry({ sources: [Person] }))
    const branch = createTestSixb(
      new SixbHost({
        id: projectId,
        ontology: [Person],
        markings: [pii],
        ...createTestRuntimeDeps(),
        storage,
      })
    )
    expect((await branch.objects(Person).byId("p1").get())?.properties.ssn).toBe("078-05-1121")

    const rename = { id: "p1", name: "Ada L." } as { id: string; name: string; ssn: string }
    await branch.objects(Person).upsert({ properties: rename })
    expect((await branch.objects(Person).byId("p1").get())?.properties).toEqual({
      id: "p1",
      name: "Ada L.",
      ssn: "078-05-1121",
    })
  })

  test("each type is checked against the branch's definitions", async () => {
    const { host, optionsFor } = await deploy()
    const { chunks } = await readAll(
      exportSnapshot(hostSnapshotSource(host), optionsFor({ type: "user", id: "usr_bob" }))
    )

    // The branch renamed nothing on teams, but dropped `name` and the escalations link; it made
    // the ticket's status a number; and it no longer has invoices.
    const BranchTeam = defineObjectType({
      id: "team",
      name: "Team",
      properties: [prop("id", "string", { required: true, primary: true })],
    })
    const BranchTicket = defineObjectType({
      id: "ticket",
      name: "Ticket",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("status", "integer"),
      ],
    })
    const branch = new InMemoryStorage()
    const report = await importInto(
      branch,
      chunks,
      new OntologyRegistry({ sources: [BranchTeam, BranchTicket] })
    )

    // Production never recorded its shapes: the copy is checked as a first deploy would be.
    expect(report.skipped).toEqual([
      {
        objectTypeId: "invoice",
        kind: "removed",
        reason: "the branch no longer defines this type",
        findings: [
          "✗ invoice was removed, and 1 object holds it.",
          "  Removing a type that holds objects isn't supported yet: declare it again.",
        ],
      },
      {
        objectTypeId: "ticket",
        kind: "unfit",
        reason: "production's objects don't fit the branch's code, and no migration makes them fit",
        findings: [
          "✗ ticket: 'status' changed from unknown to integer, and 3 objects hold edits it no longer accepts.",
          "  Convert them in a migration:",
          '    defineMigration("ticket-status", ticket).convertProperty("status", ({ value }) => …)',
        ],
      },
    ])
    expect(report.types).toEqual([
      expect.objectContaining({
        objectTypeId: "team",
        objects: 1,
        links: 0,
        droppedPropertyIds: ["name"],
        droppedLinks: 3,
      }),
    ])
    const team = await branch.objects.getByPrimaryId({
      projectId,
      objectTypeId: "team",
      primaryId: "team-1",
    })
    expect(team?.properties).toEqual({ id: "team-1" })
  })

  test("vectors are kept only where the branch embeds them as production did", async () => {
    const { host, optionsFor } = await deploy()
    const manager = optionsFor({ type: "user", id: "usr_bob" })
    const { chunks } = await readAll(exportSnapshot(hostSnapshotSource(host), manager))

    const other: EmbeddingModel = {
      ...names,
      modelId: "snapshot-tickets-v2",
      definition: { ...names.definition, modelId: "snapshot-tickets-v2" },
    }
    const BranchTicket = defineObjectType({
      id: "ticket",
      name: "Ticket",
      properties: [
        prop("id", "string", { required: true, primary: true }),
        prop("status", "string", { query: { searchable: true, filterable: true } }),
        prop("owner", ref.user(), {
          nullable: true,
          query: { searchable: true, filterable: true },
        }),
        prop("title", "string"),
        prop("notes", "string", { markings: [confidential] }),
        prop("code", "string", { unique: true, markings: [confidential] }),
      ],
      links: [link("team", Team, { cardinality: "one" })],
      search: { vectors: { titles: { source: ["title"], model: other } } },
    })
    const report = await importInto(
      new InMemoryStorage(),
      chunks,
      new OntologyRegistry({ sources: [Team, BranchTicket, Invoice] })
    )
    expect(report.types.find((type) => type.objectTypeId === "ticket")).toMatchObject({
      vectors: 0,
      skippedVectors: [
        {
          profile: "titles",
          reason: "the branch embeds it differently: its vectors are computed again",
        },
        { profile: "notes", reason: "the branch no longer defines this profile" },
      ],
    })

    // A target that names the configurations it accepts receives no other vector.
    const none = await readAll(
      exportSnapshot(hostSnapshotSource(host), { ...manager, vectorConfigurations: [] })
    )
    expect(none.records.some((record) => record.kind === "vectors")).toBe(false)
  })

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

      const report = await importSnapshot({
        snapshot: readSnapshotFile(path),
        storage: await branchNamespaces(host.storage).createBranchNamespace("from-file"),
        ontology: new OntologyRegistry({ sources: [Team, Ticket, Invoice] }),
      })
      expect(report.types.map((type) => type.objects)).toEqual([1, 1, 3])

      const bytes = await Bun.file(path).bytes()
      await writeFile(path, bytes.subarray(0, bytes.length - 3))
      const cut = await importSnapshot({
        snapshot: readSnapshotFile(path),
        storage: new InMemoryStorage(),
        ontology: new OntologyRegistry({ sources: [Team, Ticket, Invoice] }),
      }).catch((error: unknown) => error)
      expect(String(cut)).toContain("The snapshot is incomplete")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a spooled snapshot reads from its file, which goes once read", async () => {
    const { host, optionsFor } = await deploy()
    const directory = await mkdtemp(join(tmpdir(), "sixb-spool-"))

    try {
      const report = await importSnapshot({
        snapshot: spoolSnapshot(exportSnapshot(hostSnapshotSource(host), optionsFor()), directory),
        storage: new InMemoryStorage(),
        ontology: new OntologyRegistry({ sources: [Team, Ticket, Invoice] }),
      })
      expect(report.types.map((type) => type.objects)).toEqual([1, 1, 3])
      expect(await readdir(directory)).toEqual([])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("a storage that cannot isolate a branch is refused", () => {
    const storage = new InMemoryStorage()
    const plain = { ...storage, ping: () => storage.ping() } as unknown as Storage

    expect(() => branchNamespaces(plain)).toThrow("cannot isolate a branch")
  })
})
