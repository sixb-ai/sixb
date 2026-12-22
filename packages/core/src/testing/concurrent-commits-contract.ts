import { describe, expect, test } from "bun:test"
import {
  col,
  type DatasetDefinition,
  defineDataset,
  defineObjectType,
  defineProjection,
  link,
  OntologyRegistry,
  prop,
  type Storage,
} from ".."
import { restoreTrustedPrimitiveExecutionScope } from "../execution/durable"
import { createTestingScope } from "../execution/scopes"
import type { JsonValue } from "../json"
import type {
  ExpectedLinkScopeRevision,
  ExpectedObjectRevision,
  OntologyObjectRef,
  ProjectionSourceEntry,
} from "../materialization"
import {
  createLinkScopeFingerprint,
  createOntologyMaterializer,
  type OntologyEditOperation,
  ProjectionRegistry,
} from "../materializer"
import type { OntologyMaterializerDependencies } from "../materializer/materializer"
import { migrateStorage } from "../storage/migrations"
import type { MaterializationStatePage, UniqueValueRef } from "../storage/ontology"
import { pauseAfterRead, pauseBefore } from "./paused-storage"
import { endTestProjectionRun, startTestProjectionRun } from "./projection-execution"

/**
 * What every provider guarantees when two commits overlap: they end as if one had run after the
 * other, so each decides from what the other left. One of them holds its transaction open with
 * everything written while the other starts. A provider that runs one write transaction at a time
 * queues the second; one that runs several has to hold it back where the two meet.
 */
export interface ConcurrentCommitsContractProvider<TStorage extends Storage> {
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Write transactions run side by side instead of one after another. Resolves once `competing`
   * waits on a lock another transaction holds, or once it settles without waiting.
   */
  readonly waitForLockWait?: (storage: TStorage, competing: Promise<unknown>) => Promise<void>
}

const PROJECT = "concurrent-commits-contract"

const Site = defineObjectType({
  id: "ConcurrentContractSite",
  name: "Site",
  properties: [prop("id", "string", { primary: true, required: true })],
  links: [],
})

const Device = defineObjectType({
  id: "ConcurrentContractDevice",
  name: "Device",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string"),
    prop("state", "string"),
    prop("serial", "string", { unique: true }),
    prop("badge", "string", { unique: true }),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
  links: [
    link.self("parent", { cardinality: "one" }),
    link.self("peers", { cardinality: "many" }),
    link.self("backup", { cardinality: "one" }),
    link("sites", Site, { cardinality: "many" }),
  ],
})

const ontology = new OntologyRegistry({ sources: [Device, Site] })

const ends = { schema: [col("source_id", "string"), col("target_id", "string")] }
const parents = defineDataset("concurrent_contract_parents", ends)
const peers = defineDataset("concurrent_contract_peers", ends)
const devices = defineDataset("concurrent_contract_devices", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("serial", "string", { nullable: true }),
    col("backup", "string", { nullable: true }),
  ],
})
const projections = new ProjectionRegistry({
  projections: [
    defineProjection(parents.id, Device.l.parent)
      .fromDataset(parents)
      .sourceField("source_id")
      .targetField("target_id"),
    defineProjection(peers.id, Device.l.peers)
      .fromDataset(peers)
      .sourceField("source_id")
      .targetField("target_id"),
    defineProjection(devices.id, Device)
      .fromDataset(devices)
      .properties({ id: "id", name: "name", serial: "serial" })
      .withLinks({ backup: { link: Device.l.backup, sourceField: "backup", target: Device } }),
  ],
  ontology,
  datasetsById: new Map([parents, peers, devices].map((dataset) => [dataset.id, dataset] as const)),
})

type Write = (commits: ReturnType<typeof writer>) => Promise<unknown>

/** What a commit's author read before it, which must hold until the commit ends. */
interface Expectations {
  readonly objects?: readonly ExpectedObjectRevision[]
  readonly linkScopes?: readonly ExpectedLinkScopeRevision[]
  readonly freeValues?: readonly UniqueValueRef[]
}

export function runConcurrentCommitsContractSuite<TStorage extends Storage>(
  name: string,
  provider: ConcurrentCommitsContractProvider<TStorage>
): void {
  // Removal proof, for PostgreSQL: make `lockRows` (`ontology-storage/locks.ts`) send no statement
  // and return every object as found. A link then outlives its deleted target, and the tests that
  // expect no second run see one.
  describe(name, () => {
    test("keeps both of two edits of one object", async () => {
      await withDevices(["a"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([patch("a", { name: "renamed" })]),
          (second) => second.edit([patch("a", { state: "on" })])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        expect(await device(storage, "a")).toMatchObject({
          version: 3,
          properties: { name: "renamed", state: "on" },
        })
      })
    })

    test("gives one object to two commits that bring it into existence", async () => {
      await withDevices([], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([upsert("a", { name: "first" })]),
          (second) => second.edit([upsert("a", { state: "second" })])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await device(storage, "a")).toMatchObject({
          version: 2,
          properties: { name: "first", state: "second" },
        })
      })
    })

    test("refuses the second of two creates of one object", async () => {
      await withDevices([], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([create("a", { name: "first" })]),
          (second) => second.edit([create("a", { name: "second" })])
        )

        expect(race.first).toBe("committed")
        expect(String(race.second)).toContain("Object create requires complete authority absence")
        expect(await device(storage, "a")).toMatchObject({ properties: { name: "first" } })
      })
    })

    test("refuses a link to an object being deleted", async () => {
      await withDevices(["a", "b"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([remove("b")]),
          (second) => second.edit([linkTo("a", "peers", "b")])
        )

        expect(race.first).toBe("committed")
        expect(race.second).toBeInstanceOf(Error)
        expect(await links(storage, "a")).toEqual([])
      })
    })

    test("deletes an object with the link being made to it", async () => {
      await withDevices(["a", "b"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([linkTo("a", "peers", "b")]),
          (second) => second.edit([remove("b")])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        expect(await device(storage, "b")).toBeNull()
        expect(await links(storage, "a")).toEqual([])
      })
    })

    // Removal proof: in `planFollowingLinks`, ask for the links as `links` instead of
    // `incidentLinks`, which locks their sources. The edit then waits for the whole delete.
    test("edits an object while another one it is linked to is being deleted", async () => {
      await withDevices(["a", "b"], async (storage) => {
        await writer(storage, "link").edit([linkTo("a", "peers", "b"), linkTo("b", "parent", "a")])
        const race = await overlap(
          storage,
          (first) => first.edit([remove("a")]),
          (second) => second.edit([patch("b", { name: "renamed" })])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        if (provider.waitForLockWait) expect(race.secondWaited).toBe(false)
        expect(await device(storage, "a")).toBeNull()
        expect(await device(storage, "b")).toMatchObject({ properties: { name: "renamed" } })
      })
    })

    // The creator deletes nothing and the link's commit creates nothing: only the object's absence
    // ties them. Removal proof, for PostgreSQL: in `acquire`, drop the absence locks of `missing`,
    // and the link is refused although its target was there first.
    test("lets a link see its target being created", async () => {
      await withDevices(["a"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([create("b", {})]),
          (second) => second.edit([linkTo("a", "peers", "b")])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    test("lets one of two commits fill a link that takes one target", async () => {
      await withDevices(["a", "b", "c"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([linkTo("a", "parent", "b")]),
          (second) => second.edit([linkTo("a", "parent", "c")])
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("has cardinality one")
        expect(await links(storage, "a")).toEqual(["parent:b"])
      })
    })

    test("keeps the newest reading when an older one is appended beside it", async () => {
      await withDevices(["a"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.append("a", "2026-01-01T02:00:00.000Z", 22),
          (second) => second.append("a", "2026-01-01T01:00:00.000Z", 21)
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        expect(await device(storage, "a")).toMatchObject({ properties: { temperature: 22 } })
        const readings = await storage.timeseries.getHistory({
          projectId: PROJECT,
          objectTypeId: Device.id,
          objectId: "a",
          propertyId: "temperature",
        })
        expect(readings.map((reading) => reading.value).sort()).toEqual([21, 22])
      })
    })

    test("keeps an edit and a reading of one object", async () => {
      await withDevices(["a"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([patch("a", { name: "renamed" })]),
          (second) => second.append("a", "2026-01-01T01:00:00.000Z", 21)
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
        expect(await device(storage, "a")).toMatchObject({
          properties: { name: "renamed", temperature: 21 },
        })
      })
    })

    // A source may link objects that do not exist yet: the link appears with the second of them.
    // Each creator has to hold the other end as it reads the link. Removal proof, for this test and
    // the next: in PostgreSQL's `streamState`, drop `lockRequested`.
    test("links two objects created side by side that a source already links", async () => {
      await withDevices([], async (storage) => {
        await projectLink(storage, "peers", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.edit([create("a", {})]),
          (second) => second.edit([create("b", {})])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    test("keeps one target of a link whose projected one appears beside an edit", async () => {
      await withDevices(["a", "c"], async (storage) => {
        await projectLink(storage, "parent", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.edit([create("b", {})]),
          (second) => second.edit([linkTo("a", "parent", "c")])
        )

        expect(race.first).toBe("committed")
        expect(await links(storage, "a")).toHaveLength(1)
      })
    })

    // In the four tests below each commit rests on an absence the other ends: run one after the
    // other, the second is refused. Nothing else ties them, so nothing else would stop it.

    // Removal proof, for PostgreSQL: in `lockCommit`, drop the keys of the values expected free.
    test("refuses a commit whose free unique value another one takes", async () => {
      await withDevices(["a", "b"], async (storage) => {
        const race = await overlap(
          storage,
          (first) =>
            first.edit([patch("a", { badge: "b-1" })], { freeValues: [value("serial", "s-1")] }),
          (second) =>
            second.edit([patch("b", { serial: "s-1" })], { freeValues: [value("badge", "b-1")] })
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("to hold this 'badge'")
        expect((await device(storage, "b"))?.properties).not.toHaveProperty("serial")
      })
    })

    // Removal proof, for PostgreSQL: in `acquire`, lock no absence key. Dropping only
    // `expectedMissing` leaves them deadlocked until one runs again.
    test("refuses a commit whose missing object another one creates", async () => {
      await withDevices([], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([create("a", {})], { objects: [missing("b")] }),
          (second) => second.edit([create("b", {})], { objects: [missing("a")] })
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("Expected object")
        expect(await device(storage, "b")).toBeNull()
      })
    })

    // Two get-or-create commits: each expects both objects missing and creates one of them.
    // Removal proof, for PostgreSQL: in `wantedObjects`, let an object a commit both creates and
    // expects missing rely on its absence; both commit.
    test("refuses the second of two commits that each create one of two objects expected missing", async () => {
      await withDevices([], async (storage) => {
        const bothMissing = { objects: [missing("a"), missing("b")] }
        const race = await overlap(
          storage,
          (first) => first.edit([create("a", {})], bothMissing),
          (second) => second.edit([create("b", {})], bothMissing)
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("Expected object")
        expect(await device(storage, "b")).toBeNull()
      })
    })

    // Removal proof, for PostgreSQL: drop the link scopes from `expectedObjects`.
    test("refuses a commit whose empty link another one fills", async () => {
      await withDevices(["a", "b", "c"], async (storage) => {
        const race = await overlap(
          storage,
          (first) =>
            first.edit([linkTo("a", "parent", "c")], { linkScopes: [empty("b", "peers")] }),
          (second) =>
            second.edit([linkTo("b", "peers", "c")], { linkScopes: [empty("a", "parent")] })
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("link scope")
        expect(await links(storage, "b")).toEqual([])
      })
    })

    // The values change hands within a commit that claims them all. An expectation would hold them
    // alone; a claim has to let the commit's own releases and claims through.
    test("swaps two unique values beside a commit that takes another", async () => {
      await withDevices(["a", "b", "c"], async (storage) => {
        await writer(storage, "serials").edit([
          patch("a", { serial: "s-1" }),
          patch("b", { serial: "s-2" }),
        ])

        const race = await overlap(
          storage,
          (first) => first.edit([patch("a", { serial: "s-2" }), patch("b", { serial: "s-1" })]),
          (second) =>
            second.edit([remove("c"), create("d", { serial: "s-3" })], {
              freeValues: [value("serial", "s-3")],
            })
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await device(storage, "a")).toMatchObject({ properties: { serial: "s-2" } })
        expect(await device(storage, "b")).toMatchObject({ properties: { serial: "s-1" } })
        expect(await device(storage, "d")).toMatchObject({ properties: { serial: "s-3" } })
      })
    })

    test("gives a value found free to the first of two commits that create its holder", async () => {
      await withDevices([], async (storage) => {
        const freeValues = [value("serial", "s-1")]
        const race = await overlap(
          storage,
          (first) => first.edit([create("a", { serial: "s-1" })], { freeValues }),
          (second) => second.edit([create("b", { serial: "s-1" })], { freeValues })
        )

        expect(race).toMatchObject({ first: "committed", secondRuns: 1 })
        expect(String(race.second)).toContain("to hold this 'serial'")
        expect(await device(storage, "b")).toBeNull()
      })
    })

    // The second is on its last attempt, and writes devices the first only comes to through their
    // links: held back by their rows alone, they would deadlock and the second would fail for good.
    // Removal proof: in `editLocks` and in `projectionLocks`, set `alone: false`, or leave
    // `wholeTypes` out.
    const lastAttempts: Record<string, Write> = {
      "a commit": (last) => last.edit([patch("a", { name: "last" }), patch("b", { name: "last" })]),
      "a projection's chunk": (last) =>
        last.project(devices, 1, [asserted("a", "last"), asserted("b", "last")]),
    }
    for (const [what, last] of Object.entries(lastAttempts)) {
      test(`never loses the last attempt of ${what}`, async () => {
        await withDevices(["a", "b"], async (storage) => {
          const [closing, kept] = [siteRef("closing"), siteRef("kept")]
          await writer(storage, "sites").edit([
            create(closing, {}),
            create(kept, {}),
            linkTo("a", "sites", closing),
          ])

          // It holds `b` from the start, and locks `a` once it finds the link to remove.
          const race = await overlap(
            storage,
            (first) => first.edit([remove(closing), linkTo("b", "sites", kept)]),
            last,
            { holdFirstBefore: "begin", secondOnLastAttempt: true }
          )

          // Whichever a deadlock ended, one of them would show it.
          expect(race).toMatchObject({ first: "committed", second: "committed", firstRuns: 1 })
          expect(await links(storage, "a")).toEqual([])
          expect(await device(storage, "b")).toMatchObject({ properties: { name: "last" } })
        })
      })
    }

    // Removal proof, for PostgreSQL: drop `ON CONFLICT DO NOTHING` from the insert of
    // `PgExecutionStorage.create`; the conflict then aborts the second commit's transaction, which
    // can no longer read the execution that won.
    test("commits twice in an execution neither commit finds recorded", async () => {
      await withStorage(async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([create("a", {})]),
          (second) => second.edit([create("b", {})])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed", secondRuns: 1 })
      })
    })

    // In the four tests below a projection commits once an edit has read part of what it decides
    // from, or the other way round. Nothing of what they leave would be repaired later: a source
    // skips what it holds already.

    // Removal proof, for PostgreSQL: in `editObjectLocks`, name a restore in `creates` instead of
    // `mayCreate`. The restore then finds no object, reads the link next, and takes it from the
    // object just created.
    test("keeps the links of an object its source brings while an edit restores it", async () => {
      await withDevices(["a"], async (storage) => {
        await projectLink(storage, "peers", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.edit([restore("b")]),
          (second) => second.project(devices, 1, [asserted("b")]),
          { holdFirstAfterReading: ({ objects }) => objects.length > 0 }
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await device(storage, "b")).toMatchObject({ properties: { name: "projected" } })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    // Removal proof, for PostgreSQL: the same, and never `lockHidden` in `streamState`.
    test("keeps an object its source brings back while an edit restores it", async () => {
      await withDevices([], async (storage) => {
        await hideProjected(storage, "b")

        const race = await overlap(
          storage,
          (first) => first.edit([restore("b")]),
          (second) => second.project(devices, 3, [asserted("b")]),
          { holdFirstAfterReading: ({ objects }) => objects.length > 0 }
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await device(storage, "b")).toMatchObject({ properties: { name: "projected" } })
      })
    })

    // Removal proof, for PostgreSQL: never `lockHidden` in `streamState`. Whichever reads first
    // decides without the other: the object lacks what only its source gives.
    for (const reads of ["edit", "projection"] as const) {
      test(`keeps what its source gives an object an edit makes again, the ${reads} reading first`, async () => {
        await withDevices([], async (storage) => {
          await hideProjected(storage, "b")

          const edit: Write = (commits) => commits.edit([upsert("b", { state: "on" })])
          const projection: Write = (commits) => commits.project(devices, 3, [asserted("b")])
          const race = await overlap(
            storage,
            reads === "edit" ? edit : projection,
            reads === "edit" ? projection : edit,
            { holdFirstAfterReading: ({ objects }) => objects.length > 0 }
          )

          expect(race).toMatchObject({ first: "committed", second: "committed" })
          expect(await device(storage, "b")).toMatchObject({
            properties: { name: "projected", state: "on" },
          })
        })
      })
    }

    // Removal proof: read the links of every object a restore names, in `buildEditReadSet`. The
    // restore holds the link it read, whose source is missing, while the link's own source drops it.
    test("shows no link its source drops while an edit restores its target", async () => {
      await withDevices(["b"], async (storage) => {
        await projectLink(storage, "peers", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.edit([restore("b")]),
          async (second) => {
            await second.project(peers, 2, [])
            await second.edit([create("a", {})])
          },
          { holdFirstAfterReading: ({ links }) => links.length > 0 }
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await links(storage, "a")).toEqual([])
      })
    })

    // In the tests below a restore ends an absence another commit rests on: a missing end of a link,
    // or an object still deleted. Removal proof, for PostgreSQL: in `strongestAbsences`, count
    // `mayCreate` as `relies`. The two then hold the absence together and commit without waiting.

    test("links two objects restored side by side that a source already links", async () => {
      await withDevices([], async (storage) => {
        await deleteProjected(storage, ["a", "b"])
        await projectLink(storage, "peers", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.edit([restore("a")]),
          (second) => second.edit([restore("b")])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    test("links an object being restored to one a source links to it", async () => {
      await withDevices(["a"], async (storage) => {
        await deleteProjected(storage, ["b"])

        const race = await overlap(
          storage,
          (first) => first.edit([restore("b")]),
          (second) => second.project(peers, 1, [assertedLink("peers", "a", "b")])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    for (const starts of ["edit", "projection"] as const) {
      test(`keeps no object its source drops while an edit restores it, the ${starts} first`, async () => {
        await withDevices([], async (storage) => {
          await deleteProjected(storage, ["b"])

          const edit: Write = (commits) => commits.edit([restore("b")])
          const projection: Write = (commits) => commits.project(devices, 2, [])
          const race = await overlap(
            storage,
            starts === "edit" ? edit : projection,
            starts === "edit" ? projection : edit
          )

          expect(race).toMatchObject({ first: "committed", second: "committed" })
          expect(await device(storage, "b")).toBeNull()
        })
      })
    }

    // In the tests below a commit was to create an object, and leaves it absent beside a link that
    // waits for it. Whichever commit creates the object has to find that link, and keep it. Removal
    // proof, for PostgreSQL: have `holdLeftAbsent` return at once.

    test("keeps the link to an object an edit creates and deletes while another creates it", async () => {
      await withDevices(["a"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([upsert("b", {}), linkTo("a", "peers", "b"), remove("b")]),
          (second) => second.edit([upsert("b", {})])
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    // A batch goes on without the item it refuses, here for its serial. It read `b` as missing, and
    // reads the links of `b` next: those the projection just made would go with it.
    test("keeps the links of an object a projection creates while an edit is refused it", async () => {
      await withDevices(["a", "holder"], async (storage) => {
        await writer(storage, "serial").edit([patch("holder", { serial: "s-1" })])
        await projectLink(storage, "peers", "a", "b")

        const race = await overlap(
          storage,
          (first) => first.editEach([upsert("b", { serial: "s-1" })]),
          (second) => second.project(devices, 1, [asserted("b")]),
          { holdFirstAfterReading: ({ objects }) => objects.length > 0 }
        )

        expect(race).toMatchObject({ first: "committed", second: "committed" })
        expect(await device(storage, "b")).toMatchObject({ properties: { name: "projected" } })
        expect(await links(storage, "a")).toEqual(["peers:b"])
      })
    })

    // The projection leaves `b` out, whose serial another device holds, and links `a` to it.
    test("keeps the link to an object a projection leaves out while an edit creates it", async () => {
      await withDevices(["holder"], async (storage) => {
        await writer(storage, "serial").edit([patch("holder", { serial: "s-1" })])

        const race = await overlap(
          storage,
          (first) =>
            first.project(devices, 1, [
              asserted("a", "projected", { backup: "b" }),
              asserted("b", "projected", { serial: "s-1" }),
            ]),
          (second) => second.edit([upsert("b", {})])
        )

        expect(String(race.first)).toContain("already has this 'serial'")
        expect(race.second).toBe("committed")
        expect(await links(storage, "a")).toEqual(["backup:b"])
      })
    })

    test("runs two commits that cross one after the other", async () => {
      await withDevices(["a", "b"], async (storage) => {
        const race = await overlap(
          storage,
          (first) => first.edit([remove("a"), patch("b", { name: "kept" })]),
          (second) => second.edit([remove("b"), patch("a", { name: "kept" })])
        )

        expect(race.first).toBe("committed")
        expect(String(race.second)).toContain("Object patch requires an effective object")
        expect(await device(storage, "a")).toBeNull()
        expect(await device(storage, "b")).toMatchObject({ properties: { name: "kept" } })
      })
    })
  })

  async function withStorage(run: (storage: TStorage) => Promise<void>): Promise<void> {
    const storage = await provider.createStorage()
    try {
      await migrateStorage(storage, { projectId: PROJECT, ontology })
      await run(storage)
    } finally {
      await provider.cleanup?.(storage)
    }
  }

  /**
   * One commit first, even with no device asked for: it records the execution the others run in, so
   * they meet on the objects and not there.
   */
  async function withDevices(
    primaryIds: readonly string[],
    run: (storage: TStorage) => Promise<void>
  ): Promise<void> {
    await withStorage(async (storage) => {
      await writer(storage, "seed").edit(["seed", ...primaryIds].map((id) => create(id, {})))
      await run(storage)
    })
  }

  /** Starts `second` once `first` wrote everything, and commits `first` once `second` waits. */
  async function overlap(
    storage: TStorage,
    first: Write,
    second: Write,
    options: {
      /** `begin` holds `first` with only what it names locked, before it reads. */
      readonly holdFirstBefore?: "begin" | "finalize"
      /** Holds `first` in the middle of its reading instead, once a page matches. */
      readonly holdFirstAfterReading?: (page: MaterializationStatePage) => boolean
      readonly secondOnLastAttempt?: boolean
    } = {}
  ) {
    const paused = options.holdFirstAfterReading
      ? pauseAfterRead(storage, options.holdFirstAfterReading)
      : pauseBefore(storage, options.holdFirstBefore ?? "finalize")
    let firstRuns = 1
    const holding = outcome(
      first(
        writer(paused.storage, "first", {
          onSerializationRetry: () => {
            firstRuns += 1
          },
        })
      )
    )
    // A first commit that fails never gets there: its error then shows, instead of a timeout.
    await Promise.race([paused.reached, holding])

    let secondRuns = 1
    const competing = outcome(
      second(
        writer(storage, "second", {
          ...(options.secondOnLastAttempt ? { maxSerializationRetries: 0 } : {}),
          onSerializationRetry: () => {
            secondRuns += 1
          },
        })
      )
    )
    let secondWaited = true
    void competing.then(() => {
      secondWaited = false
    })
    await provider.waitForLockWait?.(storage, competing)
    const waited = secondWaited
    paused.release()

    return {
      first: await holding,
      second: await competing,
      firstRuns,
      secondRuns,
      /** Whether `second` had to wait for `first` to end. */
      secondWaited: waited,
    }
  }
}

function outcome(commit: Promise<unknown>): Promise<unknown> {
  return commit.then(
    () => "committed",
    (error: unknown) => error
  )
}

function writer(
  storage: Storage,
  requestId: string,
  dependencies: OntologyMaterializerDependencies = {}
) {
  const materializer = createOntologyMaterializer({
    projectId: PROJECT,
    ontology,
    projections,
    storage,
    dependencies,
  }).withScope(
    createTestingScope({
      projectId: PROJECT,
      executionId: "concurrent-commits-execution",
      requestId: "concurrent-commits-request",
      correlationId: "concurrent-commits-correlation",
    })
  )
  const source = { kind: "runtime" as const, requestId }

  return {
    edit: (operations: readonly OntologyEditOperation[], expected: Expectations = {}) =>
      materializer.edits.commit({
        mode: "atomic",
        source,
        operations,
        expectedObjects: expected.objects ?? [],
        expectedLinks: [],
        expectedLinkScopes: expected.linkScopes ?? [],
        expectedUnclaimedValues: expected.freeValues ?? [],
      }),
    /** Each operation on its own: one refused leaves the others. */
    editEach: (operations: readonly OntologyEditOperation[]) =>
      materializer.edits.commit({ mode: "continue", source, operations }),
    append: (primaryId: string, at: string, value: number) =>
      materializer.telemetry.append({
        source,
        points: [
          { series: { object: deviceRef(primaryId), propertyId: "temperature" }, at, value },
        ],
      }),
    project: (
      dataset: DatasetDefinition,
      version: number,
      entries: readonly ProjectionSourceEntry[]
    ) => projectVersion(storage, dataset, version, entries, dependencies),
  }
}

function deviceRef(primaryId: string): OntologyObjectRef {
  return { objectTypeId: Device.id, primaryId }
}

function siteRef(primaryId: string): OntologyObjectRef {
  return { objectTypeId: Site.id, primaryId }
}

/** A device by its id, or the object itself. */
type Named = string | OntologyObjectRef

function refOf(object: Named): OntologyObjectRef {
  return typeof object === "string" ? deviceRef(object) : object
}

type Properties = Readonly<Record<string, JsonValue>>

function create(object: Named, properties: Properties): OntologyEditOperation {
  const ref = refOf(object)
  return {
    id: `create-${ref.primaryId}`,
    kind: "object.create",
    ref,
    properties: { id: ref.primaryId, ...properties },
  }
}

function upsert(primaryId: string, properties: Properties): OntologyEditOperation {
  return {
    id: `upsert-${primaryId}`,
    kind: "object.upsert",
    ref: deviceRef(primaryId),
    properties: { id: primaryId, ...properties },
  }
}

function patch(primaryId: string, set: Properties): OntologyEditOperation {
  return {
    id: `patch-${primaryId}`,
    kind: "object.patch",
    ref: deviceRef(primaryId),
    set,
    unset: [],
    reset: [],
  }
}

function restore(primaryId: string): OntologyEditOperation {
  return { id: `restore-${primaryId}`, kind: "object.restore", ref: deviceRef(primaryId) }
}

function remove(object: Named): OntologyEditOperation {
  const ref = refOf(object)
  return { id: `delete-${ref.primaryId}`, kind: "object.delete", ref }
}

function linkTo(sourceId: string, linkId: string, object: Named): OntologyEditOperation {
  const target = refOf(object)
  return {
    id: `link-${sourceId}-${linkId}-${target.primaryId}`,
    kind: "link.upsert",
    ref: { source: deviceRef(sourceId), linkId, target },
  }
}

function missing(primaryId: string): ExpectedObjectRevision {
  return { ref: deviceRef(primaryId), exists: false }
}

function empty(sourceId: string, linkId: string): ExpectedLinkScopeRevision {
  return { source: deviceRef(sourceId), linkId, fingerprint: createLinkScopeFingerprint([]) }
}

function value(propertyId: string, valueKey: string): UniqueValueRef {
  return { objectTypeId: Device.id, propertyId, valueKey }
}

/** What the devices' source says of one. */
function asserted(
  primaryId: string,
  name = "projected",
  { serial, backup }: { readonly serial?: string; readonly backup?: string } = {}
): ProjectionSourceEntry {
  const ref = deviceRef(primaryId)
  const properties = { name, ...(serial === undefined ? {} : { serial }) }
  const backups = backup === undefined ? [] : [deviceRef(backup)]
  return {
    root: { kind: "object", ref },
    assertions: [
      { kind: "object", ref, properties },
      ...backups.map((target) => ({
        kind: "link" as const,
        ref: { source: ref, linkId: "backup", target },
      })),
    ],
  }
}

/** What a source says of a link between two devices. */
function assertedLink(
  linkId: "parent" | "peers",
  sourceId: string,
  targetId: string
): ProjectionSourceEntry {
  const ref = { source: deviceRef(sourceId), linkId, target: deviceRef(targetId) }
  return { root: { kind: "link", ref }, assertions: [{ kind: "link", ref }] }
}

/** Deletes devices their source still holds: a restore brings them back. */
async function deleteProjected(storage: Storage, primaryIds: readonly string[]): Promise<void> {
  await projectVersion(
    storage,
    devices,
    1,
    primaryIds.map((id) => asserted(id))
  )
  await writer(storage, "delete").edit(primaryIds.map((id) => remove(id)))
}

/** Leaves only the edit that deleted a device its source no longer holds. */
async function hideProjected(storage: Storage, primaryId: string): Promise<void> {
  await projectVersion(storage, devices, 1, [asserted(primaryId)])
  await writer(storage, "hide").edit([remove(primaryId)])
  await projectVersion(storage, devices, 2, [])
}

/** Has a source link two objects, whether they exist or not. */
async function projectLink(
  storage: Storage,
  linkId: "parent" | "peers",
  sourceId: string,
  targetId: string
): Promise<void> {
  await projectVersion(storage, linkId === "parent" ? parents : peers, 1, [
    assertedLink(linkId, sourceId, targetId),
  ])
}

/** Runs the projection of a dataset over one whole version. */
async function projectVersion(
  storage: Storage,
  dataset: DatasetDefinition,
  version: number,
  entries: readonly ProjectionSourceEntry[],
  dependencies: OntologyMaterializerDependencies = {}
): Promise<void> {
  const source = { projectionId: dataset.id }
  const datasetVersion = {
    datasetId: dataset.id,
    versionId: `${dataset.id}-v${version}`,
    createdAt: `2026-01-0${version}T00:00:00.000Z`,
  }
  const { ontologyRevision, projectionRevision, ownershipHash } = projections.resolveSource(
    dataset.id
  )
  const runId = `${dataset.id}-run-${version}`
  const identity = {
    projectionId: dataset.id,
    datasetVersion,
    ontologyRevision,
    projectionRevision,
    ownershipHash,
    protocol: "replacement",
  } as const
  const run = { id: runId, projectId: PROJECT }
  const { execution } = await startTestProjectionRun(
    storage,
    dataset === devices
      ? {
          ...run,
          identity: { ...identity, projectionKind: "object" },
          target: { objectTypeId: Device.id },
        }
      : {
          ...run,
          identity: { ...identity, projectionKind: "link" },
          target: { sourceObjectTypeId: Device.id, targetObjectTypeId: Device.id },
        }
  )

  const stored = await storage.executions.getById({
    projectId: PROJECT,
    id: `test_projection_execution:${runId}`,
  })
  if (!stored) throw new Error(`Test execution for '${runId}' is missing.`)
  const bound = createOntologyMaterializer({
    projectId: PROJECT,
    ontology,
    projections,
    storage,
    dependencies,
  }).withScope(
    restoreTrustedPrimitiveExecutionScope({
      execution: stored,
      primitive: { kind: "projection", id: dataset.id, runId },
    })
  )

  await bound.projections.replace({
    source,
    datasetVersion,
    execution,
    entries: (async function* () {
      yield* entries
    })(),
  })
  await endTestProjectionRun(bound, { source, datasetVersion, execution })
}

function device(storage: Storage, primaryId: string) {
  return storage.objects.getByPrimaryId({ projectId: PROJECT, ...deviceRef(primaryId) })
}

/** Every stored link of an object, `link:target`. */
async function links(storage: Storage, primaryId: string): Promise<string[]> {
  const rows = await storage.objects.listLinks({
    projectId: PROJECT,
    objectTypeId: Device.id,
    objectId: primaryId,
  })
  return rows.map((row) => `${row.linkId}:${row.targetId}`).sort()
}
