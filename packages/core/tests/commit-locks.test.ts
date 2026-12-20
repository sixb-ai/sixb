import { describe, expect, test } from "bun:test"
import { defineObjectType, link, OntologyRegistry, prop } from "../src"
import {
  MaterializationConflictError,
  UniqueValueViolationError,
} from "../src/materialization/errors"
import type { OntologyEditOperation } from "../src/materialization/model"
import {
  OvertakenWriteError,
  wasOvertaken,
  withSerializationRetry,
} from "../src/materializer/execution/commit-lifecycle"
import {
  editLocks,
  projectionLocks,
  telemetryLocks,
} from "../src/materializer/execution/commit-locks"
import { StorageTransactionError } from "../src/storage"

const id = prop("id", "string", { primary: true, required: true })
const Site = defineObjectType({ id: "Site", name: "Site", properties: [id], links: [] })
const Factory = defineObjectType({
  id: "Factory",
  name: "Factory",
  extends: "Site",
  properties: [],
})
const Machine = defineObjectType({
  id: "Machine",
  name: "Machine",
  properties: [id],
  links: [link("site", Site, { cardinality: "one" })],
})
const Invoice = defineObjectType({ id: "Invoice", name: "Invoice", properties: [id], links: [] })

const ontology = new OntologyRegistry({ sources: [Site, Factory, Machine, Invoice] })

const factory = { objectTypeId: "Factory", primaryId: "f" }
const machine = { objectTypeId: "Machine", primaryId: "m" }
const place = {
  id: "l",
  kind: "link.upsert",
  ref: { source: machine, linkId: "site", target: factory },
} as const

function edit(operations: readonly OntologyEditOperation[], alone = false) {
  return editLocks(
    ontology,
    { mode: "continue", source: { kind: "runtime", requestId: "request" }, operations },
    { objects: [], links: [], linkScopes: [] },
    alone
  )
}

describe("the types a commit locks", () => {
  test("a patch touches its type alone, and not its links", () => {
    const patch: OntologyEditOperation = {
      id: "p",
      kind: "object.patch",
      ref: factory,
      set: {},
      unset: [],
      reset: [],
    }
    expect(edit([patch]).types).toEqual({ objects: ["Factory"], links: [] })
  })

  test("an object that may appear or go touches the types it may share links with", () => {
    const { types } = edit([{ id: "d", kind: "object.delete", ref: factory }])

    // A machine's link to a site takes any of its subtypes.
    expect(types.objects).toEqual(["Factory"])
    expect([...types.links].sort()).toEqual(["Factory", "Machine"])
  })

  test("a link touches the links of both its ends", () => {
    expect(edit([place]).types).toEqual({ objects: [], links: ["Machine", "Factory"] })
  })

  // A patch and a commit of links share the objects of a type, not its family.
  test("a last attempt takes each type whole", () => {
    expect(edit([place], true).types).toEqual({
      objects: ["Machine", "Factory"],
      links: ["Machine", "Factory"],
    })

    const reading = { series: { object: machine, propertyId: "temperature" }, at: "", value: 1 }
    expect(telemetryLocks([reading], false).types).toEqual({ objects: ["Machine"], links: [] })
    expect(telemetryLocks([reading], true).types).toEqual({
      objects: ["Machine"],
      links: ["Machine"],
    })
  })

  test("a projection's chunk touches the types of its roots and the links that reach them", () => {
    const site = { objectTypeId: "Site", primaryId: "s" }
    const roots = {
      asserted: [
        {
          root: { kind: "object", ref: site },
          assertions: [{ kind: "object", ref: site, properties: { id: "s" } }],
        },
      ],
      deleted: [{ kind: "object", ref: { objectTypeId: "Site", primaryId: "gone" } }],
    } as const
    const { types, objects } = projectionLocks(ontology, roots, false)

    expect(types.objects).toEqual(["Site"])
    expect([...types.links].sort()).toEqual(["Machine", "Site"])
    expect(objects?.creates).toEqual([site])
    expect(objects?.deletes).toEqual([{ objectTypeId: "Site", primaryId: "gone" }])

    const whole = projectionLocks(ontology, roots, true).types
    expect([...whole.objects].sort()).toEqual(["Machine", "Site"])
    expect([...whole.links].sort()).toEqual(["Machine", "Site"])
  })
})

test("an edit locks an object for what it does to it", () => {
  const created = { objectTypeId: "Site", primaryId: "new" }
  const gone = { objectTypeId: "Invoice", primaryId: "gone" }
  const { objects } = edit([
    place,
    { id: "c", kind: "object.upsert", ref: created, properties: { id: "new" } },
    { id: "d", kind: "object.delete", ref: gone },
  ])

  expect(objects?.exists).toEqual([factory])
  expect(objects?.writes).toContainEqual(machine)
  expect(objects?.writes).not.toContainEqual(factory)
  expect(objects?.creates).toEqual([created])
  expect(objects?.deletes).toEqual([gone])
})

describe("withSerializationRetry", () => {
  const moved = new MaterializationConflictError("effective-state", "Expected object changed.")

  test("runs an overtaken commit again, alone the last time, then throws what storage said", async () => {
    const attempts: boolean[] = []
    const failure = await withSerializationRetry(
      { maxSerializationRetries: 2 },
      async ({ alone }) => {
        attempts.push(alone)
        throw new OvertakenWriteError(moved)
      }
    ).catch((error: unknown) => error)

    expect(attempts).toEqual([false, false, true])
    expect(failure).toBe(moved)
  })

  test("retries a serialization failure, and nothing else", async () => {
    const failures = [
      new StorageTransactionError("[Sixb] Deadlock.", { code: "serialization_failure" }),
      moved,
    ]
    let runs = 0
    const failure = await withSerializationRetry({ maxSerializationRetries: 2 }, async () => {
      throw failures[runs++]
    }).catch((error: unknown) => error)

    // A conflict nothing marked as overtaken is the commit's own: an expectation that failed.
    expect(failure).toBe(moved)
    expect(runs).toBe(2)
  })

  test("takes a held unique value as overtaken only when the commit had read it as free", () => {
    const held = new UniqueValueViolationError("Site", "id", "a", "b")

    expect(wasOvertaken(held, { readUniqueValues: true })).toBe(true)
    expect(wasOvertaken(held, { readUniqueValues: false })).toBe(false)
  })
})
