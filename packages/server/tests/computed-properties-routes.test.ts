import { expect, test } from "bun:test"
import {
  computed,
  defineMarking,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const payroll = defineMarking("payroll")
const Shift = defineObjectType({
  id: "ComputedShift",
  name: "Shift",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("minutes", "integer", { required: true }),
  ],
  computed: ({ p }) => [
    computed("hours", p.minutes.dividedBy(60)),
    computed("pay", p.minutes.times(1.35), { markings: [payroll] }),
  ],
})

test("the API reports a formula as text, and returns its value and lineage", async () => {
  const host = new SixbHost({
    id: "computed-properties-http",
    ontology: [Shift],
    markings: [payroll],
    storage: new InMemoryStorage(),
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
  })
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  await createTestSixb(host)
    .objects(Shift)
    .upsert({ properties: { id: "s-1", minutes: 90 } })
  const get = async (path: string) =>
    (await app.fetch(new Request(`http://localhost/api/${path}`))).json()

  const described = { formula: "minutes ÷ 60", reads: ["minutes"] }
  const { properties } = (await get(`object-types/${Shift.id}`)) as {
    properties: { id: string; computed?: unknown }[]
  }
  expect(properties.slice(0, -1).map(({ id, computed }) => [id, computed])).toEqual([
    ["id", undefined],
    ["minutes", undefined],
    ["hours", described],
  ])

  // Whoever views the type reads its definition, cleared or not: a marked formula stays out.
  expect(properties.at(-1)).toMatchObject({ id: "pay", computed: { reads: ["minutes"] } })
  expect(JSON.stringify(properties)).not.toContain("1.35")

  expect(await get(`objects/${Shift.id}/s-1`)).toMatchObject({ properties: { hours: 1.5 } })
  expect(await get(`objects/${Shift.id}/s-1/lineage`)).toMatchObject({
    sources: { computed: { kind: "computed" } },
    properties: { hours: { source: "computed", ...described } },
  })
})
