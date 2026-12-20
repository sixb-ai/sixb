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
import {
  MaterializationValidationError,
  UniqueValueViolationError,
} from "../materialization/errors"
import type { OntologyMaterializationEvent } from "../materialization/events"
import type {
  PinnedDatasetVersion,
  ProjectionCommitResult,
  ProjectionSourceRef,
} from "../materialization/model"
import {
  type BoundOntologyMaterializer,
  createOntologyMaterializer,
  type OntologyEditOperation,
  type OntologyLinkRef,
  ProjectionRegistry,
  type ProjectionSourceDeletion,
  type ProjectionSourceEntry,
} from "../materializer"
import type { ProjectionDefinition } from "../projections/types"
import type { ProjectionExecution, ProjectionRunClaim, ProjectionRunStorage } from "../storage"
import { migrateStorage } from "../storage/migrations"
import type { OntologyCommitRecord } from "../storage/ontology"
import { readOntologyEvents } from "./logged-events"
import { overtakeWhen, pauseBefore } from "./paused-storage"
import {
  endTestProjectionRun,
  reclaimTestProjectionRun,
  startTestProjectionRun,
} from "./projection-execution"

export interface ProjectionChunksContractProvider<TStorage extends Storage> {
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Write transactions run side by side instead of one after another. Resolves once `competing`
   * waits on a lock another transaction holds, or once it settles without waiting.
   */
  readonly waitForLockWait?: (storage: TStorage, competing: Promise<unknown>) => Promise<void>
}

const PROJECT = "projection-chunks-contract"
const VISITORS = ["p0", "p1", "p2", "p3"]

const Team = defineObjectType({
  id: "ChunkContractTeam",
  name: "Team",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("name", "string", { required: true }),
  ],
})

const personProperties = [
  prop("id", "string", { primary: true, required: true }),
  prop("name", "string", { required: true }),
  prop("email", "string", { nullable: true, unique: true }),
  prop("badge", "string", { nullable: true, unique: true }),
] as const

const personLinks = [
  link("team", Team, { cardinality: "one" }),
  link("desk", Team, { cardinality: "one" }),
  link("visits", Team, { cardinality: "many" }),
  link.self("manager", { cardinality: "one" }),
] as const

const Person = defineObjectType({
  id: "ChunkContractPerson",
  name: "Person",
  properties: [...personProperties, prop("city", "string")],
  links: [...personLinks],
})

/** The same people, once every one of them must have a city. */
const PersonWithCity = defineObjectType({
  id: Person.id,
  name: "Person",
  properties: [...personProperties, prop("city", "string", { required: true })],
  links: [...personLinks],
})

const people = defineDataset("chunk_contract_people", {
  schema: [
    col("id", "string"),
    col("name", "string"),
    col("email", "string", { nullable: true }),
    col("badge", "string", { nullable: true }),
    col("team", "string", { nullable: true }),
    col("manager", "string", { nullable: true }),
  ],
})
const teams = defineDataset("chunk_contract_teams", {
  schema: [col("id", "string"), col("name", "string")],
})
const desks = defineDataset("chunk_contract_desks", {
  schema: [col("person", "string"), col("team", "string")],
})

const peopleProjection = defineProjection("chunk_contract_people", Person)
  .fromDataset(people)
  .properties({ id: "id", name: "name", email: "email", badge: "badge" })
  .withLinks({
    team: { link: Person.l.team, sourceField: "team", target: Team },
    manager: { link: Person.l.manager, sourceField: "manager", target: Person },
  })
/** Nothing links people to each other here, so several chunks of them commit at once. */
const unrelatedPeopleProjection = defineProjection(peopleProjection.id, Person)
  .fromDataset(people)
  .properties({ id: "id", name: "name", email: "email", badge: "badge" })
  .withLinks({ team: { link: Person.l.team, sourceField: "team", target: Team } })
const teamsProjection = defineProjection("chunk_contract_teams", Team)
  .fromDataset(teams)
  .properties({ id: "id", name: "name" })
  .whenMissing("remove")
const desksProjection = defineProjection("chunk_contract_desks", Person.l.desk)
  .fromDataset(desks)
  .sourceField("person")
  .targetField("team")
const visitsProjection = defineProjection("chunk_contract_visits", Person.l.visits)
  .fromDataset(desks)
  .sourceField("person")
  .targetField("team")

const datasets = new Map<string, DatasetDefinition>(
  [people, teams, desks].map((dataset) => [dataset.id, dataset])
)

interface Definitions {
  readonly ontology: OntologyRegistry
  readonly projections: ProjectionRegistry
}

/** The projections under other ids: what the code left behind still holds what these assert. */
const renamedPeopleProjection = defineProjection("chunk_contract_renamed_people", Person)
  .fromDataset(people)
  .properties({ id: "id", name: "name" })
  .withLinks({ desk: { link: Person.l.desk, sourceField: "team", target: Team } })
const renamedDesksProjection = defineProjection("chunk_contract_renamed_desks", Person.l.desk)
  .fromDataset(desks)
  .sourceField("person")
  .targetField("team")
const renamedVisitsProjection = defineProjection("chunk_contract_renamed_visits", Person.l.visits)
  .fromDataset(desks)
  .sourceField("person")
  .targetField("team")

const definitions = define(Person, peopleProjection)
const unrelatedPeople = define(Person, unrelatedPeopleProjection)
const renamedPeople = define(Person, renamedPeopleProjection, [])
const renamedLinks = define(Person, peopleProjection, [
  renamedDesksProjection,
  renamedVisitsProjection,
])

function define(
  person: typeof Person | typeof PersonWithCity,
  peopleDefinition: ProjectionDefinition,
  linkDefinitions: readonly ProjectionDefinition[] = [desksProjection, visitsProjection]
): Definitions {
  const ontology = new OntologyRegistry({ sources: [Team, person] })
  return {
    ontology,
    projections: new ProjectionRegistry({
      projections: [peopleDefinition, teamsProjection, ...linkDefinitions],
      ontology,
      datasetsById: datasets,
    }),
  }
}

/** A row of the people dataset. */
interface PersonRow {
  readonly id: string
  readonly name?: string
  readonly email?: string
  readonly badge?: string
  readonly team?: string
  readonly manager?: string
}

type Entry = ProjectionSourceEntry | ProjectionSourceDeletion

interface RunOptions {
  /** The entries are what the dataset changed since the version the source holds. */
  readonly changes?: boolean
  /** The run goes on under this id: its earlier attempt stopped. */
  readonly resumes?: boolean
  /** The attempt stops after this many commits, as a worker that dies does. */
  readonly stopsAfter?: number
  /** Runs once the version is read, before what waits is applied and what it dropped goes. */
  readonly onRead?: () => Promise<unknown>
  readonly sourceReadAt?: string
  readonly definitions?: Definitions
  readonly onStarted?: (execution: ProjectionExecution) => void
}

interface ProjectOptions {
  readonly rows?: number
  readonly bytes?: number
  readonly links?: number
  readonly inFlight?: number
  /**
   * What a run may hold in memory of the entries it sets aside, and of the roots it compares a whole
   * version with: at 1 byte, both are in files.
   */
  readonly spillBytes?: number
  readonly circleRows?: number
  readonly circleBytes?: number
  readonly clock?: () => Date
  readonly onSerializationRetry?: () => void
}

interface RunToStart {
  readonly id: string
  readonly datasetVersion: PinnedDatasetVersion
  readonly resolved: ReturnType<ProjectionRegistry["resolveSource"]>
}

/** An attempt at a run, with what ends the run or goes on with it. */
interface Attempt {
  readonly bound: BoundOntologyMaterializer
  readonly source: ProjectionSourceRef
  readonly datasetVersion: PinnedDatasetVersion
  readonly execution: ProjectionExecution
}

/**
 * A projection run applies a dataset version chunk by chunk. Whatever the size of the chunks, and
 * wherever an attempt stops, the objects, links and unique values end as one commit would leave
 * them, and each change has one event.
 */
export function runProjectionChunksContractSuite<TStorage extends Storage>(
  name: string,
  provider: ProjectionChunksContractProvider<TStorage>
): void {
  async function withStorage(run: (storage: TStorage) => Promise<void>): Promise<void> {
    const storage = await provider.createStorage()
    try {
      await migrateStorage(storage, { projectId: PROJECT, ontology: definitions.ontology })
      await run(storage)
    } finally {
      await provider.cleanup?.(storage)
    }
  }

  function withProject(
    options: ProjectOptions,
    run: (project: ReturnType<typeof openProject>, storage: TStorage) => Promise<void>
  ): Promise<void> {
    return withStorage((storage) => run(openProject(storage, options), storage))
  }

  describe(`${name} projection chunks`, () => {
    test("commit one after the other, and only the last says the run ended", async () => {
      await withProject({ rows: 2 }, async (project) => {
        const commits = await project.run(peopleProjection.id, 1, persons(5))

        expect(commits).toHaveLength(3)
        expect(commits.map(({ eventCount }) => eventCount)).toEqual([2, 2, 1])
        expect(await project.objects(Person.id)).toEqual(["p0", "p1", "p2", "p3", "p4"])
        expect((await project.runCommits(1)).map(batchOrdinal)).toEqual([0, 1, undefined])
        expect(await project.source(peopleProjection.id)).toMatchObject({
          applying: null,
          projectionRunId: runId(peopleProjection.id, 1),
          lastCommitId: commits[2]!.commitId,
        })
      })
    })

    test("hold no more bytes than their limit, but at least one root", async () => {
      await withProject({ rows: 100, bytes: 600 }, async (project) => {
        const commits = await project.run(peopleProjection.id, 1, [
          person({ id: "p0", name: "x".repeat(1_000) }),
          person({ id: "p1" }),
          person({ id: "p2" }),
          // Three bytes a character: counted as characters, it would join p1 and p2.
          person({ id: "p3", name: "€".repeat(150) }),
        ])
        expect(commits.map(({ eventCount }) => eventCount)).toEqual([1, 2, 1])
      })
    })

    // Every commit in one millisecond. Reproduce: list a run's commits by their time.
    test("leave what they applied when their run stops, and the next attempt applies the rest", async () => {
      const clock = () => new Date(Date.UTC(2026, 4, 1))
      await withProject({ rows: 1, inFlight: 1, clock }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(4), { stopsAfter: 2 })
        expect(await project.objects(Person.id)).toEqual(["p0", "p1"])
        expect(await project.source(peopleProjection.id)).toMatchObject({
          applying: { projectionRunId: runId(peopleProjection.id, 1), first: true },
        })

        // p0 and p1 are what the version says: only p2 and p3 commit, each with its event.
        const commits = await project.run(peopleProjection.id, 1, persons(4), { resumes: true })
        expect(commits).toHaveLength(2)
        expect(await project.objects(Person.id)).toEqual(["p0", "p1", "p2", "p3"])
        expect(await project.source(peopleProjection.id)).toMatchObject({ applying: null })
        expect((await project.runCommits(1)).map(batchOrdinal)).toEqual([0, 1, 2, undefined])
        expect(await project.events()).toEqual(
          ["p0", "p1", "p2", "p3"].map((id) => `object.created ${id}`)
        )
      })
    })

    // Reproduce: list a run's commits by their time, and the last attempt takes a number twice.
    test("go on from the last chunk of a host whose clock was ahead", async () => {
      let now = Date.UTC(2026, 4, 1)
      const clock = () => new Date(now++)
      await withProject({ rows: 1, inFlight: 1, clock }, async (project) => {
        const read = persons(5)
        await project.run(peopleProjection.id, 1, read, { stopsAfter: 2 })
        now -= 5_000
        await project.run(peopleProjection.id, 1, read, { resumes: true, stopsAfter: 1 })
        await project.run(peopleProjection.id, 1, read, { resumes: true })

        expect((await project.runCommits(1)).map(batchOrdinal)).toEqual([0, 1, 2, 3, undefined])
        expect(await project.objects(Person.id)).toEqual(["p0", "p1", "p2", "p3", "p4"])
      })
    })

    test("write nothing for a version that changes nothing but the source's record", async () => {
      await withProject({ rows: 2 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(5))
        const commits = await project.run(peopleProjection.id, 2, persons(5))

        expect(commits.map(({ eventCount }) => eventCount)).toEqual([0])
        expect(await project.source(peopleProjection.id)).toMatchObject({
          datasetVersion: { versionId: "v2" },
          lastCommitId: commits[0]!.commitId,
        })
      })
    })

    // Removal proof: make `mayReadChanges` ignore `applying`; version 3's changes then leave p3 as
    // version 2 wrote it.
    test("tell which versions a source holds part of, and refuse another run its changes alone", async () => {
      await withProject({ rows: 1, inFlight: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(4))
        const second = [person({ id: "p3", name: "second" }), person({ id: "p2", name: "second" })]
        await project.run(peopleProjection.id, 2, second, { changes: true, stopsAfter: 1 })

        expect(await project.source(peopleProjection.id)).toMatchObject({
          // What the source last held whole.
          datasetVersion: { versionId: "v1" },
          projectionRunId: runId(peopleProjection.id, 1),
          applying: { projectionRunId: runId(peopleProjection.id, 2), first: false },
        })
        expect((await project.heldVersions(peopleProjection.id)).sort()).toEqual(["v1", "v2"])

        // Version 3 goes back to what version 1 held, so nothing changed since version 1.
        await expect(
          project.run(peopleProjection.id, 3, [], { changes: true })
        ).rejects.toMatchObject({ kind: "source-materialization" })

        await project.run(peopleProjection.id, 4, persons(4))
        expect(await project.names()).toEqual(["p0", "p1", "p2", "p3"])
        expect(await project.heldVersions(peopleProjection.id)).toEqual(["v4"])
      })
    })

    // Removal proof: in `applicationOf` of `source-run.ts`, keep every version, and the lake keeps
    // them all; or leave `earlierVersions` out, and nothing says that some are missing.
    test("name the latest versions of a projection that keeps failing, and that there were others", async () => {
      await withProject({ rows: 1, inFlight: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(2))
        for (let version = 2; version <= 23; version += 1) {
          const read = ["p0", "p1"].map((id) => person({ id, name: `v${version}` }))
          await project.run(peopleProjection.id, version, read, { stopsAfter: 1 })
        }

        const latest = Array.from({ length: 20 }, (_, index) => `v${index + 4}`)
        expect(await project.heldVersions(peopleProjection.id)).toEqual(["v1", ...latest, null])

        await project.run(peopleProjection.id, 24, persons(2))
        expect(await project.heldVersions(peopleProjection.id)).toEqual(["v24"])
      })
    })

    // Removal proof: resume a retry at the position its earlier attempt reached. The lake lists a
    // version's changes in no order, so the second read below would skip p0 and apply p3 twice.
    test("apply a dataset's changes again in any order, whatever an earlier attempt applied", async () => {
      await withProject({ rows: 1, inFlight: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(4))
        const changes = [
          person({ id: "p3", name: "new" }),
          removed(Person.id, "p1"),
          person({ id: "p0", name: "new" }),
          // Deleted and inserted again by the version: it holds it.
          person({ id: "p2", name: "new" }),
          removed(Person.id, "p2"),
        ]
        await project.run(peopleProjection.id, 2, changes, { changes: true, stopsAfter: 1 })
        await project.run(peopleProjection.id, 2, [...changes].reverse(), {
          changes: true,
          resumes: true,
        })

        expect(await project.objects(Person.id)).toEqual(["p0", "p2", "p3"])
        expect(await project.names()).toEqual(["new", "new", "new"])
        expect(await project.events({ after: 4 })).toEqual([
          "object.deleted p1",
          "object.updated p0",
          "object.updated p2",
          "object.updated p3",
        ])
      })
    })

    test("bring a root back after a version that deleted it", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(2))
        await project.run(peopleProjection.id, 2, [removed(Person.id, "p1")], { changes: true })
        await project.run(peopleProjection.id, 3, persons(2))
        expect(await project.objects(Person.id)).toEqual(["p0", "p1"])
      })
    })

    // An Action that commits while a chunk waits for one of its objects (an edit stands in for it:
    // both commit through `edits.commit`). Where commits run side by side, the chunk waits on the
    // row the Action holds, then reads it as the Action left it. Whole-version commits under
    // SERIALIZABLE lost this race to a stream of Actions, run after run; one Action is enough to
    // lose it once, which a stream only repeats. Removal proof, their path: commit chunks and edits with `isolation: "serializable"`
    // (`projections/apply-chunk.ts`, `edits/commit.ts`). On PostgreSQL the chunk's snapshot then
    // predates the Action, its lock fails with 40001, and it runs again.
    test("commit a chunk on its first attempt when an Action commits beside it", async () => {
      await withProject({ rows: 2, inFlight: 1 }, async (project, storage) => {
        await project.run(peopleProjection.id, 1, persons(3))

        const action = await project.holdEdit({
          id: "rename",
          kind: "object.patch",
          ref: { objectTypeId: Person.id, primaryId: "p1" },
          set: { name: "renamed" },
          unset: [],
          reset: [],
        })
        const running = project.run(
          peopleProjection.id,
          2,
          ["p0", "p1", "p2"].map((id) => person({ id, email: `${id}@example.com` }))
        )
        await provider.waitForLockWait?.(storage, running)
        action.release()
        await action.committed
        await running

        expect(project.serializationRetries).toBe(0)
        expect(await project.names()).toEqual(["p0", "renamed", "p2"])
        expect(await project.emails()).toEqual([
          "p0@example.com",
          "p1@example.com",
          "p2@example.com",
        ])
      })
    })

    test("stop once another execution holds their run", async () => {
      await withProject({ rows: 1, inFlight: 1 }, async (project) => {
        const taken = await project
          .run(peopleProjection.id, 1, persons(3), {}, async (execution) => {
            await reclaimTestProjectionRun(project.projectionRuns, {
              projectId: PROJECT,
              execution,
            })
          })
          .catch((error: unknown) => error)

        expect(taken).toMatchObject({ kind: "execution-lost" })
        expect(await project.objects(Person.id)).toEqual(["p0"])
      })
    })

    // Removal proof: skip an entry whose assertions hash as the stored ones in `changesSource`
    // even when it `lacksRequired`; the run then succeeds over people without a city.
    test("check a property that became required where nothing else changed", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(2))
        const refused = project.run(peopleProjection.id, 2, persons(2), {
          definitions: define(PersonWithCity, peopleProjection),
        })
        await expect(refused).rejects.toBeInstanceOf(MaterializationValidationError)
      })
    })

    test("apply a definition that maps another property to every root", async () => {
      await withProject({ rows: 2 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(3))
        const renamed = defineProjection(peopleProjection.id, Person)
          .fromDataset(people)
          .properties({ id: "id", name: "name", email: "email", city: "name" })
        const commits = await project.run(
          peopleProjection.id,
          2,
          ["p0", "p1", "p2"].map((id) => entry(Person.id, id, { name: id, city: "Lyon" })),
          { definitions: define(Person, renamed) }
        )

        expect(commits).toHaveLength(2)
        expect((await project.object(Person.id, "p2"))?.properties).toMatchObject({ city: "Lyon" })
      })
    })
  })

  describe(`${name} projection chunks with unique values`, () => {
    // Removal proof: apply entries in the order they come, without `SetAsideEntries`: p0 then
    // fails on the address p9 gives up nine chunks later. It is no circle, so however long it is,
    // the limit of one does not count. The entries wait in memory, then in a file.
    for (const spillBytes of [undefined, 1]) {
      test(`hand values from one object to the next across chunks${spillBytes ? ", from a file" : ""}`, async () => {
        await withProject({ rows: 1, circleRows: 1, spillBytes }, async (project) => {
          const count = 10
          const mail = (index: number) => `${index}@example.com`
          const version = (shift: number) =>
            Array.from({ length: count }, (_, index) =>
              person({ id: `p${index}`, email: mail(index + shift) })
            )
          await project.run(peopleProjection.id, 1, version(0))

          // Each takes the address of the next, and the last a new one.
          await project.run(peopleProjection.id, 2, version(1))
          expect(await project.emails()).toEqual(
            Array.from({ length: count }, (_, index) => mail(index + 1))
          )

          // Back: the last address is freed first, by the object read last.
          await project.run(peopleProjection.id, 3, version(0))
          expect(await project.emails()).toEqual(Array.from({ length: count }, (_, i) => mail(i)))
        })
      })
    }

    test("swap values in a circle longer than a chunk, in one commit", async () => {
      await withProject({ rows: 2, circleRows: 5, spillBytes: 1 }, async (project) => {
        const ring = (shift: number) =>
          [0, 1, 2, 3, 4].map((index) =>
            person({ id: `p${index}`, email: `${(index + shift) % 5}@example.com` })
          )
        await project.run(peopleProjection.id, 1, ring(0))
        const commits = await project.run(peopleProjection.id, 2, ring(1))

        expect(commits.map(({ eventCount }) => eventCount).filter(Boolean)).toEqual([5])
        expect(await project.emails()).toEqual(
          [1, 2, 3, 4, 0].map((index) => `${index}@example.com`)
        )
      })
    })

    for (const limit of [{ circleRows: 4 }, { circleBytes: 600 }]) {
      test(`refuse a circle past ${Object.keys(limit)}, naming the property and how many objects`, async () => {
        await withProject({ rows: 2, ...limit }, async (project) => {
          const ring = (shift: number) =>
            [0, 1, 2, 3, 4].map((index) =>
              person({ id: `p${index}`, email: `${(index + shift) % 5}@example.com` })
            )
          await project.run(peopleProjection.id, 1, ring(0))
          const refused = await project
            .run(peopleProjection.id, 2, ring(1))
            .catch((error: unknown) => error)

          expect(refused).toBeInstanceOf(MaterializationValidationError)
          expect(String(refused)).toContain(
            `5 objects (1 MiB) exchange the values of unique property '${Person.id}.email' in one circle`
          )

          // As the error says: some of them take a value no other holds, then the rest is no circle.
          await project.run(peopleProjection.id, 3, [
            ...ring(0).slice(1),
            person({ id: "p0", email: "free@example.com" }),
          ])
          await project.run(peopleProjection.id, 4, ring(1))
          expect(await project.emails()).toEqual(
            [1, 2, 3, 4, 0].map((index) => `${index}@example.com`)
          )
        })
      })
    }

    // p0 takes the badge of p1 and the address of p2, p1 the badge of p2, and p2 both of p0's.
    // Removal proof: in `settleClaims`, record only the claims that block. Where p0 and p1 share a
    // chunk, nothing says that p0 waits for p1, and the run finds no group it can commit whole.
    test("exchange two values each between three objects, read in any order", async () => {
      await withProject({ rows: 2, inFlight: 1 }, async (project) => {
        const before = [
          person({ id: "p0", badge: "b0", email: "e0" }),
          person({ id: "p1", badge: "b1", email: "e1" }),
          person({ id: "p2", badge: "b2", email: "e2" }),
        ]
        const after = [
          person({ id: "p0", badge: "b1", email: "e2" }),
          person({ id: "p1", badge: "b2", email: "e1" }),
          person({ id: "p2", badge: "b0", email: "e0" }),
        ]
        const orders = [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ]

        let version = 0
        for (const order of orders) {
          await project.run(peopleProjection.id, ++version, before)
          await project.run(
            peopleProjection.id,
            ++version,
            order.map((index) => after[index]!)
          )
          expect(await project.emails()).toEqual(["e2", "e1", "e0"])
        }
      })
    })

    for (const changes of [false, true]) {
      test(`take a value from an object the version removes, read ${changes ? "as changes" : "whole"}`, async () => {
        await withProject({ rows: 1 }, async (project) => {
          await project.run(peopleProjection.id, 1, [
            person({ id: "p0", email: "a@example.com" }),
            person({ id: "p1", email: "b@example.com" }),
            person({ id: "p2", email: "c@example.com" }),
          ])
          const kept = [
            person({ id: "p1", email: "c@example.com" }),
            person({ id: "p3", email: "b@example.com" }),
          ]
          const gone = [removed(Person.id, "p0"), removed(Person.id, "p2")]
          await project.run(peopleProjection.id, 2, changes ? [...kept, ...gone] : kept, {
            changes,
          })

          expect(await project.objects(Person.id)).toEqual(["p1", "p3"])
          expect(await project.emails()).toEqual(["c@example.com", "b@example.com"])
        })
      })
    }

    // p0 waits for the address of p1, and takes a badge nobody holds until an edit gives it back to an
    // object the version dropped. Reproduce: in `settleSetAside`, fail at the first pass that frees
    // nothing.
    test("take a value an edit gives back, meanwhile, to an object the version removes", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, [
          person({ id: "p0", email: "a@example.com" }),
          person({ id: "p1", email: "b@example.com" }),
          person({ id: "p2", email: "c@example.com", badge: "gold" }),
        ])
        const dropped = { objectTypeId: Person.id, primaryId: "p2" }
        await project.edit({ id: "delete", kind: "object.delete", ref: dropped })

        await project.run(
          peopleProjection.id,
          2,
          [
            person({ id: "p0", email: "b@example.com", badge: "gold" }),
            person({ id: "p1", email: "d@example.com" }),
            person({ id: "p3", email: "e@example.com" }),
          ],
          {
            onRead: () => project.edit({ id: "restore", kind: "object.restore", ref: dropped }),
          }
        )

        expect(await project.emails()).toEqual(["b@example.com", "d@example.com", "e@example.com"])
      })
    })

    test("fail when two objects of the version share a value, naming both", async () => {
      await withProject({ rows: 1, inFlight: 1 }, async (project) => {
        const refused = await project
          .run(peopleProjection.id, 1, [
            person({ id: "p0", email: "same@example.com" }),
            person({ id: "p1", email: "other@example.com" }),
            person({ id: "p2", email: "same@example.com" }),
          ])
          .catch((error: unknown) => error)

        expect(refused).toBeInstanceOf(UniqueValueViolationError)
        expect(refused).toMatchObject({ holderPrimaryId: "p0", claimantPrimaryId: "p2" })
        expect(await project.objects(Person.id)).toEqual(["p0", "p1"])
      })
    })

    test("fail on a value an edit keeps, whatever the source says of its object", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, [person({ id: "p0", email: "a@example.com" })])
        await project.edit({
          id: "keep",
          kind: "object.patch",
          ref: { objectTypeId: Person.id, primaryId: "p0" },
          set: { email: "kept@example.com" },
          unset: [],
          reset: [],
        })

        await expect(
          project.run(peopleProjection.id, 2, [
            person({ id: "p1", email: "kept@example.com" }),
            person({ id: "p0", email: "b@example.com" }),
          ])
        ).rejects.toMatchObject({ holderPrimaryId: "p0", claimantPrimaryId: "p1" })
      })
    })
  })

  describe(`${name} projection chunks with links`, () => {
    test("link objects created in later chunks", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, [
          person({ id: "p0", manager: "p2", team: "t0" }),
          person({ id: "p1", manager: "p0" }),
          person({ id: "p2" }),
        ])
        expect(await project.links()).toEqual(["p0 manager p2", "p1 manager p0"])

        // The team comes with another source, and brings the link that waited for it.
        await project.run(teamsProjection.id, 1, [team("t0")])
        expect(await project.links()).toEqual(["p0 manager p2", "p0 team t0", "p1 manager p0"])

        await project.run(teamsProjection.id, 2, [])
        expect(await project.links()).toEqual(["p0 manager p2", "p1 manager p0"])
      })
    })

    test("refuse two links of one object where its type allows one", async () => {
      await withProject({ rows: 1 }, async (project) => {
        const ref = { objectTypeId: Person.id, primaryId: "p0" }
        const refused = project.run(peopleProjection.id, 1, [
          {
            root: { kind: "object", ref },
            assertions: [
              { kind: "object", ref, properties: { name: "p0" } },
              { kind: "link", ref: linkTo("p0", "team", "t0") },
              { kind: "link", ref: linkTo("p0", "team", "t1") },
            ],
          },
        ])
        await expect(refused).rejects.toThrow("cardinality one")
      })
    })

    // Removal proof: never `displace` in `applyChunk`: a link then waits for the end of the run to
    // take the place of the one it replaces, in two events no reader can tell apart from a gap.
    for (const changes of [false, true]) {
      test(`move a link to another target in one commit, read ${changes ? "as changes" : "whole"}`, async () => {
        await withProject({ rows: 1, inFlight: 1 }, async (project) => {
          await project.run(peopleProjection.id, 1, persons(3))
          await project.run(teamsProjection.id, 1, [team("t0"), team("t1")])
          await project.run(
            desksProjection.id,
            1,
            ["p0", "p1", "p2"].map((id) => linkEntry(linkTo(id, "desk", "t0")))
          )

          const moved = linkEntry(linkTo("p0", "desk", "t1"))
          const commits = await project.run(
            desksProjection.id,
            2,
            changes
              ? [removedLink("p0", "desk", "t0"), moved, removedLink("p1", "desk", "t0")]
              : [moved, linkEntry(linkTo("p2", "desk", "t0"))],
            { changes }
          )

          // One commit takes p0's place over, another drops p1's.
          expect(commits.map(({ eventCount }) => eventCount)).toEqual([2, 1])
          expect(await project.links()).toEqual(["p0 desk t1", "p2 desk t0"])
        })
      })
    }

    // Removal proof: in `applyChunk`, always ask the reading for the root (`chunk.displace`). It gave
    // p0's link to the first try, so the second finds the place held, and commits without p0.
    test("move a link again when another commit overtakes the one that moved it", async () => {
      await withProject({ rows: 2 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(3))
        await project.run(teamsProjection.id, 1, [team("t0"), team("t1")])
        await project.run(desksProjection.id, 1, [linkEntry(linkTo("p0", "desk", "t0"))])

        project.overtakeNextCommit()
        await project.run(
          desksProjection.id,
          2,
          ["p0", "p1", "p2"].map((id) => linkEntry(linkTo(id, "desk", "t1")))
        )
        expect(await project.links()).toEqual(["p0 desk t1", "p1 desk t1", "p2 desk t1"])
      })
    })

    test("fail when two rows give one object a link its type allows once, naming both", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(peopleProjection.id, 1, persons(1))
        await project.run(teamsProjection.id, 1, [team("t0"), team("t1"), team("t2")])
        await project.run(desksProjection.id, 1, [linkEntry(linkTo("p0", "desk", "t0"))])

        // t0 comes after t1 took its place: the version holds both.
        const refused = await project
          .run(desksProjection.id, 2, [
            linkEntry(linkTo("p0", "desk", "t1")),
            linkEntry(linkTo("p0", "desk", "t0")),
          ])
          .catch((error: unknown) => error)
        expect(refused).toBeInstanceOf(MaterializationValidationError)
        expect(String(refused)).toContain("has cardinality one, but object 'p0' links to")
        expect(String(refused)).toContain("'t0'")
        expect(String(refused)).toContain("'t1'")
      })
    })

    // Removal proof: never call `assertOwnSource`. Both sources then assert the same, and every later
    // edit of it fails. The place of a single link, and a link of many, are each checked apart.
    test("refuse what a source the code left behind still asserts", async () => {
      await withProject({ rows: 1 }, async (project) => {
        await project.run(teamsProjection.id, 1, [team("t0"), team("t1")])
        await project.run(peopleProjection.id, 1, persons(1))
        await project.run(desksProjection.id, 1, [
          linkEntry(linkTo("p0", "desk", "t0")),
          linkEntry(linkTo("p1", "desk", "t0")),
        ])
        await project.run(visitsProjection.id, 1, [linkEntry(linkTo("p0", "visits", "t0"))])

        const refusals = [
          {
            projectionId: renamedPeopleProjection.id,
            definitions: renamedPeople,
            entry: entry(Person.id, "p0", { name: "renamed" }),
            owner: peopleProjection.id,
          },
          {
            projectionId: renamedPeopleProjection.id,
            definitions: renamedPeople,
            entry: entry(Person.id, "p1", { name: "renamed" }, [linkTo("p1", "desk", "t1")]),
            owner: desksProjection.id,
          },
          {
            projectionId: renamedDesksProjection.id,
            definitions: renamedLinks,
            entry: linkEntry(linkTo("p0", "desk", "t1")),
            owner: desksProjection.id,
          },
          {
            projectionId: renamedVisitsProjection.id,
            definitions: renamedLinks,
            entry: linkEntry(linkTo("p0", "visits", "t0")),
            owner: visitsProjection.id,
          },
        ]
        for (const [index, { projectionId, definitions, entry, owner }] of refusals.entries()) {
          const refused = await project
            .run(projectionId, index + 1, [entry], { definitions })
            .catch((error: unknown) => error)
          expect(refused).toMatchObject({
            kind: "source-materialization",
            message: expect.stringContaining(`is already asserted by projection '${owner}'`),
          })
        }

        const ref = { objectTypeId: Person.id, primaryId: "p0" }
        await project.edit({ id: "delete", kind: "object.delete", ref })
        await project.edit({ id: "restore", kind: "object.restore", ref })
        expect(await project.links()).toEqual(["p0 desk t0", "p0 visits t0"])
      })
    })
  })

  // Five links around each team, from two projections, and two in a commit.
  describe(`${name} projection chunks of objects with more links than a commit holds`, () => {
    const options = { rows: 10, links: 2 }

    test("show their links after them, and hide them before they go", async () => {
      await withProject(options, async (project) => {
        await project.linkTeams()

        const appears = await project.run(teamsProjection.id, 1, [team("h0")])
        expect(appears.map(({ eventCount }) => eventCount)).toEqual([3, 2, 1, 0])
        expect(await project.links()).toEqual(linksAround("h0"))

        const goes = await project.run(teamsProjection.id, 2, [])
        expect(goes.map(({ eventCount }) => eventCount)).toEqual([2, 2, 1, 1, 0])
        expect(await project.links()).toEqual([])

        const types = (await project.rawEvents()).map(({ type }) => type)
        // Events of one commit have no order between an object's and its links'.
        const ofTeam = types.slice(types.length - 12)
        expect(ofTeam.slice(0, 3)).toContain("object.created")
        expect(ofTeam.filter((type) => type !== "object.created")).toEqual([
          ...Array(5).fill("link.created"),
          ...Array(5).fill("link.deleted"),
          "object.deleted",
        ])
      })
    })

    // Removal proof: in `applyEntries` of `source-run.ts`, leave `outcome.pending` to the end of the
    // run, which this version never reaches. In `applyLinks`, roll back whenever no link changes: the
    // last page holds a link to a team that is missing, and its person stays pending.
    test("give every object they applied its links when the version fails", async () => {
      await withProject({ ...options, rows: 2 }, async (project) => {
        const teams = ["t0", "t1", "t2"]
        await project.run(teamsProjection.id, 1, teams.map(team))
        await project.run(
          visitsProjection.id,
          1,
          VISITORS.flatMap((id) =>
            [...teams, "t8", "t9"].map((to) => linkEntry(linkTo(id, "visits", to)))
          )
        )

        const refused = project.run(
          peopleProjection.id,
          1,
          VISITORS.map((id) => person({ id, email: id === "p1" ? "p1@x.com" : "same@x.com" }))
        )
        await expect(refused).rejects.toThrow(UniqueValueViolationError)

        const applied = await project.objects(Person.id)
        expect(applied).toHaveLength(2)
        expect(await project.links()).toEqual(
          applied.flatMap((id) => teams.map((to) => `${id} visits ${to}`))
        )
        expect(await project.linksPending(peopleProjection.id)).toEqual([])
      })
    })

    // Removal proof: in `applyLinks`, leave `linksPending` empty, and nothing remembers the links a
    // run stopped at. In `close` of `source-run.ts`, close without `showLinksPending`: same.
    const outcomes = [
      { ends: "go on under the same version", held: true, resumes: true },
      { ends: "end under a version that holds it", held: true, resumes: false },
      { ends: "end under one that does not", held: false, resumes: false },
    ]
    for (const { ends, held, resumes } of outcomes) {
      test(`show them from wherever a run stopped, and ${ends}`, async () => {
        await withProject(options, async (project) => {
          await project.linkTeams()
          const teams: string[] = []

          // One team for each commit the run can stop after.
          for (const [stop, hub] of ["h0", "h1", "h2"].entries()) {
            const version = stop * 2 + 1
            const read = [...teams, hub].map(team)
            await project.run(teamsProjection.id, version, read, { stopsAfter: stop + 1 })
            expect(await project.object(Team.id, hub)).not.toBeNull()

            if (held) teams.push(hub)
            await project.run(
              teamsProjection.id,
              resumes ? version : version + 1,
              teams.map(team),
              {
                resumes,
              }
            )
            expect(await project.objects(Team.id)).toEqual(teams)
            expect(await project.links()).toEqual(linksAround(...teams))
          }

          const { links } = replayEvents(await project.rawEvents())
          expect(links).toEqual(linksAround(...teams))
        })
      })

      test(`hide them from wherever a run stopped, and ${held && !resumes ? "bring them back" : ends}`, async () => {
        await withProject(options, async (project) => {
          await project.linkTeams()
          const teams = ["h0", "h1", "h2", "h3"]
          await project.run(teamsProjection.id, 1, teams.map(team))

          for (const [stop, hub] of ["h0", "h1", "h2", "h3"].entries()) {
            const version = stop * 2 + 2
            const without = teams.filter((id) => id !== hub)
            await project.run(teamsProjection.id, version, without.map(team), {
              stopsAfter: stop + 1,
            })

            // The last version holds it, unless it is the one that dropped it.
            const back = held && !resumes
            if (!back) teams.splice(teams.indexOf(hub), 1)
            await project.run(
              teamsProjection.id,
              resumes ? version : version + 1,
              teams.map(team),
              {
                resumes,
              }
            )
            expect(await project.objects(Team.id)).toEqual(teams)
            expect(await project.links()).toEqual(linksAround(...teams))
          }

          const { links } = replayEvents(await project.rawEvents())
          expect(links).toEqual(linksAround(...teams))
        })
      })
    }

    for (const appears of [true, false]) {
      test(`end as one commit does when edits come between those that ${appears ? "show" : "hide"} them`, async () => {
        const edited = async (project: Project, stopsAfter?: number) => {
          await project.linkTeams()
          const teams = ["h0", "h1", "h2", "h3", "h4"].map(team)
          if (!appears) await project.run(teamsProjection.id, 1, teams)

          const read = appears ? teams : []
          const stops = stopsAfter === undefined ? {} : { stopsAfter }
          if (stopsAfter !== undefined || appears) {
            await project.run(teamsProjection.id, 2, read, stops)
          }
          await editTeams(project)
          await project.run(teamsProjection.id, stopsAfter === undefined ? 3 : 2, read, {
            resumes: stopsAfter !== undefined,
          })
          return project.teamsAndLinks()
        }

        let whole: Awaited<ReturnType<Project["teamsAndLinks"]>> | undefined
        await withProject({ rows: 10 }, async (project) => {
          whole = await edited(project)
        })
        await withProject(options, async (project) => {
          expect(await edited(project, 2)).toEqual(whole!)
        })
      })
    }

    test("bring back the links of an object an edit created, once a version holds it", async () => {
      await withProject(options, async (project) => {
        await project.linkTeams()
        await project.edit({
          id: "create",
          kind: "object.upsert",
          ref: { objectTypeId: Team.id, primaryId: "h0" },
          properties: { name: "h0" },
        })
        const sourceReadAt = "2027-01-01T00:00:00.000Z"

        // No root of the source stands for it while its links go.
        await project.run(teamsProjection.id, 1, [], { sourceReadAt, stopsAfter: 1 })
        expect(await project.links()).toHaveLength(3)

        await project.run(teamsProjection.id, 2, [team("h0")], { sourceReadAt })
        expect(await project.links()).toEqual(linksAround("h0"))

        await project.run(teamsProjection.id, 3, [], { sourceReadAt })
        expect(await project.objects(Team.id)).toEqual([])
        expect(await project.links()).toEqual([])
      })
    })

    test("take a value from one that goes, and exchange those of several that stay", async () => {
      await withProject({ rows: 2, links: 1 }, async (project) => {
        const reports = Array.from({ length: 4 }, (_, index) => `r${index}`)
        const read = (rows: readonly PersonRow[]) => [
          ...rows,
          ...reports.map((id, index) => ({ id, manager: `p${index % 2}` })),
        ]
        await project.run(
          peopleProjection.id,
          1,
          read([
            { id: "p0", badge: "0" },
            { id: "p1", badge: "1" },
            { id: "p2", badge: "2" },
          ]).map(person)
        )

        const next = read([
          { id: "p1", badge: "2" },
          { id: "p2", badge: "1" },
          { id: "p3", badge: "0" },
        ])
        await project.run(peopleProjection.id, 2, next.map(person))
        expect(await project.objects(Person.id)).toEqual(["p1", "p2", "p3", ...reports])
        expect(await project.links()).toEqual(["r1 manager p1", "r3 manager p1"])
      })
    })

    // They meet only where commits run side by side.
    const { waitForLockWait } = provider
    if (waitForLockWait) {
      const ref = { objectTypeId: Team.id, primaryId: "h0" }

      // Removal proof: name the objects in `writes` in `incidentLinkLocks`. The run then waits for the
      // edit, which waits for the run.
      test("show their links beside an edit of the object", async () => {
        await withProject(options, async (project) => {
          await project.linkTeams()
          await project.run(teamsProjection.id, 1, [team("h0")], { stopsAfter: 1 })

          const patch = { set: { name: "renamed" }, unset: [], reset: [] }
          const edit = await project.holdEdit({ id: "e", kind: "object.patch", ref, ...patch })
          await project.run(teamsProjection.id, 1, [team("h0")], { resumes: true })
          edit.release()
          await edit.committed

          expect(await project.links()).toEqual(linksAround("h0"))
          expect((await project.object(Team.id, "h0"))?.properties.name).toBe("renamed")
        })
      })

      // Removal proof: read the page as `incidentLinks` in `applyLinks`, which locks no end of them.
      // The link the edit deletes is not there yet, so nothing else makes the two meet.
      test("leave out a link an edit deletes beside them", async () => {
        await withProject(options, async (project, storage) => {
          await project.linkTeams()
          await project.run(teamsProjection.id, 1, [team("h0")], { stopsAfter: 1 })

          const link = linkTo("p3", "visits", "h0")
          const edit = await project.holdEdit({ id: "e", kind: "link.delete", ref: link })
          const running = project.run(teamsProjection.id, 1, [team("h0")], { resumes: true })
          await waitForLockWait(storage, running)
          edit.release()
          await Promise.all([edit.committed, running])

          expect(await project.links()).toEqual(
            linksAround("h0").filter((held) => held !== "p3 visits h0")
          )
        })
      })
    }
  })

  describe(`${name} projection chunks that remove what their dataset misses`, () => {
    test("withdraw the objects edits created before the read, and no other", async () => {
      let now = new Date("2026-05-01T00:00:00.000Z")
      await withProject({ rows: 1, clock: () => now }, async (project) => {
        const create = (primaryId: string): OntologyEditOperation => ({
          id: `create-${primaryId}`,
          kind: "object.upsert",
          ref: { objectTypeId: Team.id, primaryId },
          properties: { name: primaryId },
        })
        await project.edit(create("before"), create("held"))
        now = new Date("2026-05-03T00:00:00.000Z")
        await project.edit(create("after"))

        await project.run(teamsProjection.id, 1, [team("held"), team("t0")], {
          sourceReadAt: "2026-05-02T00:00:00.000Z",
        })
        expect(await project.objects(Team.id)).toEqual(["after", "held", "t0"])
      })
    })
  })

  describe(`${name} projection chunks beside other commits`, () => {
    // Links cross: a chunk of people waits for the teams another chunk creates, and one that loses
    // to another runs again. Reproduce, on PostgreSQL: give `PgEventLogTransaction` the pool rather
    // than the transaction.
    test("log each change once, however many projections and edits run at once", async () => {
      await withProject({ rows: 2, inFlight: 2 }, async (project) => {
        const count = 20
        const numbers = Array.from({ length: count }, (_, index) => index)
        const edits = async () => {
          for (const index of numbers) {
            await project.edit({
              id: "create",
              kind: "object.create",
              ref: { objectTypeId: Team.id, primaryId: `e${index}` },
              properties: { name: "edited" },
            })
          }
        }

        await Promise.all([
          project.run(
            peopleProjection.id,
            1,
            numbers.map((index) => person({ id: `p${index}`, team: `t${count - 1 - index}` })),
            { definitions: unrelatedPeople }
          ),
          project.run(
            teamsProjection.id,
            1,
            numbers.map((index) => team(`t${index}`))
          ),
          edits(),
        ])

        expect(await project.events()).toEqual(
          [
            ...numbers.flatMap((index) =>
              ["e", "p", "t"].map((prefix) => `object.created ${prefix}${index}`)
            ),
            ...numbers.map(() => "link.created"),
          ].sort()
        )
        expect(replayEvents(await project.rawEvents())).toEqual({
          objects: await project.objects(Person.id),
          links: await project.links(),
        })
      })
    })

    // Reproduce, on PostgreSQL: take the lock of `place_event_batches` in `appendEvents`, so that a
    // commit numbers its own events. The teams then wait for the people.
    test.skipIf(!provider.waitForLockWait)(
      "do not hold back the events of others while one is still open",
      async () => {
        await withStorage(async (storage) => {
          const project = openProject(storage, {})
          const paused = pauseBefore(storage, "finalize")
          const open = openProject(paused.storage, { rows: 100 }).run(
            peopleProjection.id,
            1,
            persons(3)
          )
          await Promise.race([paused.reached, open])

          await project.run(teamsProjection.id, 1, [team("t0"), team("t1")])
          const during = await project.events()
          paused.release()
          await open

          expect(during).toEqual(["object.created t0", "object.created t1"])
          expect(await project.events({ after: 2 })).toEqual(
            ["p0", "p1", "p2"].map((id) => `object.created ${id}`)
          )
        })
      }
    )

    // The other transaction logs first, then waits for the run the chunk holds; the chunk logs
    // last. Reproduce: as above. Each then holds what the other waits for, and PostgreSQL ends one.
    test.skipIf(!provider.waitForLockWait)(
      "never wait for the log while a transaction that logged waits for them",
      async () => {
        await withStorage(async (storage) => {
          let retries = 0
          const paused = pauseBefore(storage, "apply")
          const holding = Promise.withResolvers<ProjectionExecution>()
          const project = openProject(paused.storage, {
            rows: 100,
            onSerializationRetry: () => {
              retries += 1
            },
          })
          const open = project.run(peopleProjection.id, 1, persons(3), {
            onStarted: holding.resolve,
          })
          const { projectionRunId, executionToken } = await holding.promise
          await Promise.race([paused.reached, open])
          const run = await storage.projectionRuns?.getById({
            projectId: PROJECT,
            id: projectionRunId,
          })

          const ended = storage.transaction(async (tx) => {
            await tx.events.append({
              projectId: PROJECT,
              events: [{ type: "projection.run.queued", key: projectionRunId, event: {} }],
            })
            return tx.projectionRuns?.finish({
              projectId: PROJECT,
              id: projectionRunId,
              executionToken,
              identity: run!.identity,
              protocol: "replacement",
              status: "cancelled",
            })
          })
          await provider.waitForLockWait?.(storage, ended)
          paused.release()

          expect(await ended).toMatchObject({ status: "cancelled" })
          await open.catch(() => undefined)
          expect(retries).toBe(0)
          expect(await project.objects(Person.id)).toEqual(["p0", "p1", "p2"])
        })
      }
    )
  })

  describe(`${name} projection chunks of any size`, () => {
    // Each seed draws six versions of people, addresses, teams and managers, read whole or as
    // changes, some of them stopped midway and tried again. Even seeds draw no managers, and the
    // last two keep what waits, and the live roots, in files.
    for (const seed of [1, 2, 3, 4]) {
      test(`end as the last version says, seed ${seed}`, async () => {
        const spillBytes = seed > 2 ? 1 : undefined
        await withProject({ rows: 1 + (seed % 3), inFlight: 3, spillBytes }, async (project) => {
          const random = seededRandom(seed)
          const managers = seed % 2 === 1
          const definition = managers ? definitions : unrelatedPeople
          await project.run(teamsProjection.id, 1, [team("t0"), team("t1"), team("t2")])

          let held: readonly PersonRow[] = []
          for (let version = 1; version <= 6; version++) {
            const next = drawPeople(random, { managers })
            const changes = version > 1 && random() < 0.5
            const read = () =>
              shuffled(changes ? changesBetween(held, next) : next.map(person), random)

            const stops = random() < 0.5
            const run = { changes, definitions: definition }
            if (stops) {
              await project.run(peopleProjection.id, version, read(), { ...run, stopsAfter: 1 })
            }
            await project.run(peopleProjection.id, version, read(), { ...run, resumes: stops })
            held = next

            const expected = [...next].sort((left, right) => (left.id < right.id ? -1 : 1))
            expect(await project.objects(Person.id)).toEqual(expected.map(({ id }) => id))
            expect(await project.emails()).toEqual(expected.map(({ email }) => email))
            expect(await project.links()).toEqual(expectedLinks(expected))
          }

          // Every event is a step from one state to the next: none is missing, and none repeats.
          expect(replayEvents(await project.rawEvents())).toEqual({
            objects: await project.objects(Person.id),
            links: await project.links(),
          })
        })
      })
    }
  })
}

type Project = ReturnType<typeof openProject>

/** What `linkTeams` links to each of these teams, once it exists. */
function linksAround(...teams: readonly string[]): string[] {
  return teams
    .flatMap((id) => [
      `p${id.slice(1)} team ${id}`,
      ...VISITORS.map((visitor) => `${visitor} visits ${id}`),
    ])
    .sort()
}

/** An edit of each kind that meets the links of a team, each on a team of its own. */
async function editTeams(project: Project): Promise<void> {
  const ref = (primaryId: string) => ({ objectTypeId: Team.id, primaryId })
  await project.edit(
    {
      id: "patch",
      kind: "object.patch",
      ref: ref("h0"),
      set: { name: "renamed" },
      unset: [],
      reset: [],
    },
    { id: "unlink", kind: "link.delete", ref: linkTo("p3", "visits", "h1") },
    { id: "delete", kind: "object.delete", ref: ref("h2") }
  )
  await project.edit({ id: "delete", kind: "object.delete", ref: ref("h3") })
  await project.edit({ id: "restore", kind: "object.restore", ref: ref("h3") })
}

function openProject(storage: Storage, options: ProjectOptions) {
  const projectionRuns = requireProjectionRuns(storage)
  const stopped = new Map<string, Attempt>()
  let starting: Promise<unknown> = Promise.resolve()
  let edits = 0
  let serializationRetries = 0
  let overtakes = false
  const contended = overtakeWhen(storage, () => {
    const due = overtakes
    overtakes = false
    return due
  })

  const materializer = ({ ontology, projections }: Definitions, through: Storage = contended) =>
    createOntologyMaterializer({
      projectId: PROJECT,
      ontology,
      projections,
      storage: through,
      dependencies: {
        onSerializationRetry: () => {
          serializationRetries += 1
        },
        batching: {
          projectionChunkRows: options.rows ?? 1,
          ...(options.bytes === undefined ? {} : { projectionChunkBytes: options.bytes }),
          ...(options.links === undefined ? {} : { projectionChunkLinks: options.links }),
          projectionChunksInFlight: options.inFlight ?? 2,
          ...(options.spillBytes === undefined ? {} : { projectionSpillBytes: options.spillBytes }),
          ...(options.circleRows === undefined ? {} : { projectionCircleRows: options.circleRows }),
          ...(options.circleBytes === undefined
            ? {}
            : { projectionCircleBytes: options.circleBytes }),
          statePageRows: 2,
          planChunkRows: 2,
        },
        clock: options.clock ?? (() => new Date(Date.UTC(2026, 4, 1))),
        ...(options.onSerializationRetry
          ? { onSerializationRetry: options.onSerializationRetry }
          : {}),
      },
    })

  const source = (projectionId: string) =>
    storage.ontology.sources.getActive({ projectId: PROJECT, source: { projectionId } })

  /** Starts a run after those already starting: a claim takes the oldest one queued. */
  function startRun(projectionId: string, run: RunToStart): Promise<ProjectionRunClaim> {
    const started = starting.then(() => claimRun(projectionId, run))
    starting = started.catch(() => undefined)
    return started
  }

  /** Claims a run, once the one that stopped before it has ended: they run one at a time. */
  async function claimRun(
    projectionId: string,
    { id, datasetVersion, resolved }: RunToStart
  ): Promise<ProjectionRunClaim> {
    const earlier = stopped.get(projectionId)
    if (earlier) await endRun(earlier)
    stopped.delete(projectionId)

    const { definition, ontologyRevision, projectionRevision, ownershipHash } = resolved
    const identity = {
      projectionId,
      datasetVersion,
      ontologyRevision,
      projectionRevision,
      ownershipHash,
      protocol: "replacement",
    } as const
    return startTestProjectionRun(
      storage,
      definition._tag === "LinkProjectionDefinition"
        ? {
            id,
            projectId: PROJECT,
            identity: { ...identity, projectionKind: "link" },
            target: {
              sourceObjectTypeId: definition.sourceObjectTypeId,
              targetObjectTypeId: definition.targetObjectTypeId,
            },
          }
        : {
            id,
            projectId: PROJECT,
            identity: { ...identity, projectionKind: "object" },
            target: { objectTypeId: definition.objectTypeId },
          }
    )
  }

  async function endRun({ bound, ...attempt }: Attempt): Promise<void> {
    await endTestProjectionRun(bound, attempt)
  }

  /** The materializer, acting for one run. */
  async function projector(definition: Definitions, projectionId: string, id: string) {
    const execution = await storage.executions.getById({
      projectId: PROJECT,
      id: `test_projection_execution:${id}`,
    })
    return materializer(definition).withScope(
      restoreTrustedPrimitiveExecutionScope({
        execution: execution!,
        primitive: { kind: "projection", id: projectionId, runId: id },
      })
    )
  }

  async function edit(through: Storage, operations: readonly OntologyEditOperation[]) {
    edits += 1
    await materializer(definitions, through)
      .withScope(
        createTestingScope({
          projectId: PROJECT,
          executionId: "projection-chunks-contract-edits",
          requestId: "projection-chunks-contract-request",
          correlationId: "projection-chunks-contract-correlation",
        })
      )
      .edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: `edit-${edits}` },
        operations,
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
  }

  async function objects(objectTypeId: string) {
    const { objects } = await storage.objects.listByPrimaryIdPage({
      projectId: PROJECT,
      objectTypeId,
      limit: 1_000,
    })
    return [...objects].sort((left, right) => (left.primaryId < right.primaryId ? -1 : 1))
  }

  const rawEvents = () => readOntologyEvents(storage, PROJECT)

  /** Runs one version to its end, or to where it stops; returns its commits in order. */
  async function runVersion(
    projectionId: string,
    version: number,
    entries: readonly Entry[],
    run: RunOptions = {},
    onFirstCommit?: (execution: ProjectionExecution) => Promise<void>
  ): Promise<readonly ProjectionCommitResult[]> {
    const definition = run.definitions ?? definitions
    const id = runId(projectionId, version)
    const resolved = definition.projections.resolveSource(projectionId)
    const datasetVersion = {
      datasetId: resolved.datasetId,
      versionId: `v${version}`,
      createdAt: `2026-04-${String(version).padStart(2, "0")}T00:00:00.000Z`,
    }

    const { execution } = run.resumes
      ? await reclaimTestProjectionRun(projectionRuns, {
          projectId: PROJECT,
          execution: stopped.get(projectionId)!.execution,
        })
      : await startRun(projectionId, { id, datasetVersion, resolved })
    run.onStarted?.(execution)
    const bound = await projector(definition, projectionId, id)
    const attempt = { bound, source: { projectionId }, datasetVersion, execution }

    const active = run.changes ? await source(projectionId) : null
    const commits: ProjectionCommitResult[] = []
    const stop = new Error("The attempt stopped.")
    const taken = Promise.withResolvers<void>()
    try {
      await bound.projections.replace({
        source: { projectionId },
        datasetVersion,
        execution,
        entries: (async function* () {
          for (const [index, value] of entries.entries()) {
            // Another execution takes the run over while this one reads on.
            if (onFirstCommit && index === 2) await taken.promise
            yield value
          }
          await run.onRead?.()
        })(),
        ...(active ? { base: { lastCommitId: active.lastCommitId } } : {}),
        ...(run.sourceReadAt ? { sourceReadAt: run.sourceReadAt } : {}),
        onCommit: (commit) => {
          commits.push(commit)
          if (commits.length === 1) onFirstCommit?.(execution).then(taken.resolve, taken.reject)
          if (commits.length === run.stopsAfter) throw stop
        },
      })
    } catch (error) {
      if (error !== stop) {
        if (!onFirstCommit) await endRun(attempt)
        throw error
      }
      stopped.set(projectionId, attempt)
      return commits
    }

    stopped.delete(projectionId)
    await endRun(attempt)
    return commits
  }

  /** The links of people that exist. */
  async function links(): Promise<string[]> {
    const rows = await storage.objects.listIncidentLinksBatch({
      projectId: PROJECT,
      items: (await objects(Person.id)).map(({ primaryId }) => ({
        objectTypeId: Person.id,
        objectId: primaryId,
      })),
    })
    return rows.map(({ sourceId, linkId, targetId }) => `${sourceId} ${linkId} ${targetId}`).sort()
  }

  return {
    projectionRuns,
    source,
    rawEvents,
    links,
    run: runVersion,

    /** Five people and their links to teams that no projection asserts yet: see `linksAround`. */
    async linkTeams(): Promise<void> {
      const teams = ["h0", "h1", "h2", "h3", "h4"]
      await runVersion(
        peopleProjection.id,
        1,
        teams.map((id, index) => person({ id: `p${index}`, team: id }))
      )
      await runVersion(
        visitsProjection.id,
        1,
        teams.flatMap((id) => VISITORS.map((visitor) => linkEntry(linkTo(visitor, "visits", id))))
      )
    },

    async linksPending(projectionId: string): Promise<string[]> {
      const refs = await storage.ontology.sources.listLinksPending({
        projectId: PROJECT,
        source: { projectionId },
        limit: 100,
      })
      return refs.map(({ primaryId }) => primaryId)
    },

    async teamsAndLinks() {
      const teams = await objects(Team.id)
      return {
        teams: teams.map(({ primaryId, properties }) => ({ primaryId, properties })),
        links: await links(),
      }
    },

    /** Another commit overtakes the next one, which has to run again. */
    overtakeNextCommit(): void {
      overtakes = true
    },

    async edit(...operations: readonly OntologyEditOperation[]): Promise<void> {
      await edit(contended, operations)
    },

    /** An edit that wrote everything and keeps its transaction open until `release`. */
    async holdEdit(...operations: readonly OntologyEditOperation[]) {
      const paused = pauseBefore(contended, "finalize")
      const committed = edit(paused.storage, operations)
      // An edit that fails never gets there: its error then shows, instead of a timeout.
      await Promise.race([paused.reached, committed])
      return { committed, release: paused.release }
    },

    /** How many commits, of runs and edits, ran their transaction again. */
    get serializationRetries(): number {
      return serializationRetries
    },

    object: (objectTypeId: string, primaryId: string) =>
      storage.objects.getByPrimaryId({ projectId: PROJECT, objectTypeId, primaryId }),

    async objects(objectTypeId: string): Promise<string[]> {
      return (await objects(objectTypeId)).map(({ primaryId }) => primaryId)
    },

    async names() {
      return (await objects(Person.id)).map(({ properties }) => properties.name)
    },

    async emails() {
      return (await objects(Person.id)).map(({ properties }) => properties.email)
    },

    /** Null stands for the versions the source no longer names. */
    async heldVersions(projectionId: string): Promise<(string | null)[]> {
      const held = await storage.ontology.sources.listActive({ projectId: PROJECT })
      return held
        .filter((entry) => entry.source.projectionId === projectionId)
        .map(({ datasetVersion }) => datasetVersion?.versionId ?? null)
    },

    async runCommits(version: number) {
      const { commits } = await storage.ontology.commits.list({
        projectId: PROJECT,
        run: { kind: "projection", id: runId(peopleProjection.id, version) },
        order: "asc",
        limit: 100,
      })
      return commits
    },

    /** Every object event, past the first `after` in the order they committed. */
    async events({ after = 0 }: { readonly after?: number } = {}): Promise<readonly string[]> {
      return (await readOntologyEvents(storage, PROJECT))
        .slice(after)
        .map(({ type, payload }) =>
          "primaryId" in payload ? `${type} ${payload.primaryId}` : type
        )
        .sort()
    },
  }
}

function runId(projectionId: string, version: number): string {
  return `${projectionId}-run-${version}`
}

function batchOrdinal({ origin }: OntologyCommitRecord): number | undefined {
  return origin.kind === "projection" ? origin.batchOrdinal : undefined
}

function entry(
  objectTypeId: string,
  primaryId: string,
  properties: Readonly<Record<string, string>>,
  links: readonly OntologyLinkRef[] = []
): ProjectionSourceEntry {
  const ref = { objectTypeId, primaryId }
  return {
    root: { kind: "object", ref },
    assertions: [
      { kind: "object", ref, properties },
      ...links.map((link) => ({ kind: "link" as const, ref: link })),
    ],
  }
}

function person({ id, name = id, team, manager, ...unique }: PersonRow): ProjectionSourceEntry {
  return entry(Person.id, id, { name, ...unique }, [
    ...(team === undefined ? [] : [linkTo(id, "team", team)]),
    ...(manager === undefined ? [] : [linkTo(id, "manager", manager)]),
  ])
}

function persons(count: number): readonly ProjectionSourceEntry[] {
  return Array.from({ length: count }, (_, index) => person({ id: `p${index}` }))
}

function team(id: string): ProjectionSourceEntry {
  return entry(Team.id, id, { name: id })
}

function removed(objectTypeId: string, primaryId: string): ProjectionSourceDeletion {
  return { deleted: true, root: { kind: "object", ref: { objectTypeId, primaryId } } }
}

function linkTo(
  personId: string,
  linkId: "team" | "desk" | "visits" | "manager",
  targetId: string
): OntologyLinkRef {
  return {
    source: { objectTypeId: Person.id, primaryId: personId },
    linkId,
    target: { objectTypeId: linkId === "manager" ? Person.id : Team.id, primaryId: targetId },
  }
}

function linkEntry(ref: OntologyLinkRef): ProjectionSourceEntry {
  return { root: { kind: "link", ref }, assertions: [{ kind: "link", ref }] }
}

function removedLink(
  personId: string,
  linkId: "desk" | "visits",
  targetId: string
): ProjectionSourceDeletion {
  return { deleted: true, root: { kind: "link", ref: linkTo(personId, linkId, targetId) } }
}

/** A repeatable draw of numbers in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

function shuffled<T>(values: readonly T[], random: () => number): readonly T[] {
  return values
    .map((value) => ({ value, order: random() }))
    .sort((left, right) => left.order - right.order)
    .map(({ value }) => value)
}

/** Some of eight people, who share eight addresses, three teams and each other as managers. */
function drawPeople(
  random: () => number,
  options: { readonly managers: boolean }
): readonly PersonRow[] {
  const ids = Array.from({ length: 8 }, (_, index) => `p${index}`)
  const addresses = shuffled(
    ids.map((_, index) => `${index}@example.com`),
    random
  )
  const pick = (values: readonly string[]) => values[Math.floor(random() * values.length)]

  return ids.flatMap((id, index) => {
    if (random() < 0.25) return []
    return [
      {
        id,
        ...(random() < 0.8 ? { email: addresses[index] } : {}),
        ...(random() < 0.6 ? { team: pick(["t0", "t1", "t2"]) } : {}),
        ...(options.managers && random() < 0.6 ? { manager: pick(ids) } : {}),
      },
    ]
  })
}

function changesBetween(
  before: readonly PersonRow[],
  after: readonly PersonRow[]
): readonly Entry[] {
  const old = new Map(before.map((row) => [row.id, JSON.stringify(row)]))
  const kept = new Set(after.map(({ id }) => id))
  return [
    ...after.filter((row) => old.get(row.id) !== JSON.stringify(row)).map(person),
    ...before.filter(({ id }) => !kept.has(id)).map(({ id }) => removed(Person.id, id)),
  ]
}

/** The links between objects that exist. */
function expectedLinks(rows: readonly PersonRow[]): string[] {
  const ids = new Set(rows.map(({ id }) => id))
  return rows
    .flatMap(({ id, team, manager }) => [
      ...(team ? [`${id} team ${team}`] : []),
      ...(manager && ids.has(manager) ? [`${id} manager ${manager}`] : []),
    ])
    .sort()
}

/** What a reader that only follows the events of people and their links ends with. */
function replayEvents(events: readonly OntologyMaterializationEvent[]) {
  const objects = new Set<string>()
  const links = new Set<string>()

  for (const { type, topic, payload } of events) {
    if (topic === "telemetry") continue
    if (topic === "objects" && payload.objectTypeId !== Person.id) continue

    const held = topic === "links" ? links : objects
    const key =
      topic === "links"
        ? `${payload.sourceId} ${payload.linkId} ${payload.targetId}`
        : payload.primaryId
    const exists = held.has(key)
    if (type.endsWith(".created") === exists) {
      throw new Error(`[SixbTest] '${type}' of '${key}' does not follow the event before it.`)
    }

    if (type.endsWith(".created")) held.add(key)
    if (type.endsWith(".deleted")) held.delete(key)
  }

  return { objects: [...objects].sort(), links: [...links].sort() }
}

function requireProjectionRuns(storage: Storage): ProjectionRunStorage {
  if (storage.projectionRuns) return storage.projectionRuns
  throw new Error("[Sixb] The projection chunks contract requires projection run storage.")
}
