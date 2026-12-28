import { expect, spyOn, test } from "bun:test"
import {
  col,
  computed,
  type DatasetDefinition,
  decimal,
  defineDataset,
  defineMigration,
  defineObjectType,
  defineProjection,
  type EmbeddingModel,
  integerEnum,
  type MigrationDefinition,
  OntologyRegistry,
  prop,
  SixbHost,
  type Storage,
} from ".."
import { InMemoryBlobStorage } from "../blob-storage"
import { InMemoryBroker } from "../broker"
import { restoreTrustedPrimitiveExecutionScope } from "../execution/durable"
import { createTestingScope } from "../execution/scopes"
import type { JsonValue } from "../json"
import { InMemoryLakeStorage } from "../lake-storage"
import {
  createOntologyMaterializer,
  type OntologyEditOperation,
  ProjectionRegistry,
  type ProjectionSourceEntry,
} from "../materializer"
import type { ObjectTypeWithPropertyTokens } from "../ontology/tokens"
import { migrateStorage } from "../storage/migrations"
import { createTestSixb } from "./execution"
import { endTestProjectionRun, startTestProjectionRun } from "./projection-execution"

// Quote lines whose `amount` a first release has its actions write, and that later releases
// compute: with a formula, with another one, then not at all. `credit` inherits every release.

const PROJECT = "computed-properties"
const AT = "2026-06-01T00:00:00.000Z"
const TIMEOUT_MS = 30_000

const id = prop("id", "string", { primary: true, required: true })
const quantity = prop("quantity", "decimal", { required: true })
const price = prop("price", "decimal", { required: true })
const discount = prop("discount", "decimal", { nullable: true })
const temperature = prop("temperature", "double", { mode: "telemetry" })
const sorted = { searchable: true, filterable: true, sortable: true } as const

/** `amount` written by actions, as before there was a formula. */
const Written = defineObjectType({
  id: "ComputedLine",
  name: "Line",
  properties: [
    id,
    quantity,
    price,
    discount,
    temperature,
    prop("amount", "decimal", { query: sorted }),
  ],
})

const Gross = defineObjectType({
  id: "ComputedLine",
  name: "Line",
  properties: [id, quantity, price, discount, temperature],
  computed: ({ p }) => [
    computed("amount", p.quantity.times(p.price).round(2), { query: sorted }),
    computed("discounted", p.discount.isPresent()),
  ],
})

/** `amount` now has no value for a line without a discount. */
const Net = defineObjectType({
  id: "ComputedLine",
  name: "Line",
  properties: [id, quantity, price, discount, temperature],
  computed: ({ p }) => [
    computed("amount", p.quantity.times(p.price).minus(p.discount).round(2), { query: sorted }),
    computed("discounted", p.discount.isPresent()),
  ],
})

/** `Gross` with `discount` required, which a migration fills. */
const Whole = defineObjectType({
  id: "ComputedLine",
  name: "Line",
  properties: [id, quantity, price, prop("discount", "decimal", { required: true }), temperature],
  computed: ({ p }) => [
    computed("amount", p.quantity.times(p.price).round(2), { query: sorted }),
    computed("discounted", p.discount.isPresent()),
  ],
})

const Bare = defineObjectType({
  id: "ComputedLine",
  name: "Line",
  properties: [id, quantity, price, discount, temperature],
})

const LINE = "ComputedLine"
const CREDIT = "ComputedCredit"

const embedding: EmbeddingModel = {
  providerId: "test",
  modelId: "computed-text",
  definition: { kind: "embedding", providerId: "test", modelId: "computed-text", dimensions: 2 },
  async embed({ texts }) {
    return { vectors: texts.map((text) => [1, text.length]) }
  },
}

const lines = defineDataset("computed_lines", {
  schema: [col("id", "string"), col("quantity", "decimal"), col("price", "decimal")],
})

function release(
  Line: ObjectTypeWithPropertyTokens,
  options: { readonly projectsAmount?: boolean } = {}
) {
  const Credit = defineObjectType({ id: CREDIT, name: "Credit", extends: Line, properties: [] })
  const ontology = new OntologyRegistry({ sources: [Line, Credit] })
  const columns = { id: "id", quantity: "quantity", price: "price" } as const
  // Typed as the release that has every property a mapping names.
  const projection = defineProjection("computed_lines", Line as typeof Written)
    .fromDataset(lines)
    .properties(options.projectsAmount ? { ...columns, amount: "price" } : columns)
  const projections = new ProjectionRegistry({
    projections: [projection],
    ontology,
    datasetsById: new Map<string, DatasetDefinition>([[lines.id, lines]]),
  })

  return { Line, Credit, ontology, projections, projection }
}

type Release = ReturnType<typeof release>

const written = release(Written, { projectsAmount: true })
const gross = release(Gross)
const net = release(Net)
const whole = release(Whole)
const bare = release(Bare)

/**
 * Computed properties on every provider: written with what they read by every write path, queried
 * as any property, and computed again when a deploy changes their formula.
 *
 * Removal proofs, each failing a case below: in core, leave `applyComputedProperties` out of
 * `resolveObject`; in the gate, let `diffComputed` return no change; in the run, leave
 * `computedAfter` out of the steps; in the plan, compare a computed value with the one the new
 * formula gives instead of the stored one (`previousValues`).
 */
export function runComputedPropertyCases<TStorage extends Storage>(
  name: string,
  provider: {
    readonly createStorage: () => TStorage | Promise<TStorage>
    readonly cleanup?: (storage: TStorage) => void | Promise<void>
  }
): void {
  async function withRelease(
    first: Release,
    run: (storage: TStorage) => Promise<void>
  ): Promise<void> {
    const storage = await provider.createStorage()
    try {
      await deploy(storage, first)
      await run(storage)
    } finally {
      await closeHosts(storage)
      await provider.cleanup?.(storage)
    }
  }

  test(
    `${name} stores a computed value in the commit that changes what it reads`,
    async () => {
      await withRelease(gross, async (storage) => {
        const sixb = client(storage, gross)
        const line = sixb.objects(Gross)

        const created = await line.upsert({
          properties: { id: "l-1", quantity: decimal("3"), price: decimal("9.99") },
        })
        expect(created.properties).toMatchObject({ amount: "29.97", discounted: false })
        expect((await read(storage)).get("l-1")).toMatchObject({ version: 1 })

        await sixb
          .objects(gross.Credit)
          .upsert({ properties: { id: "c-1", quantity: decimal("2"), price: decimal("1.005") } })
        expect((await read(storage)).get("c-1")?.properties).toMatchObject({ amount: "2.01" })

        // One edit, one version, and an event that names the value it changed.
        const cursor = await storage.events.end({ projectId: PROJECT })
        await edits(storage, gross, 1).commit([patch("l-1", { quantity: "4" })])
        const edited = (await read(storage)).get("l-1")
        expect(edited).toMatchObject({ version: 2, properties: { amount: "39.96" } })
        const events = await storage.events.read({ projectId: PROJECT, after: cursor, limit: 10 })
        expect(events.events.map(({ event }) => event.payload)).toMatchObject([
          { primaryId: "l-1", changes: { amount: "updated", quantity: "updated" } },
        ])

        // A value nothing reads leaves the computed ones as they are.
        await edits(storage, gross, 2).commit([patch("l-1", { discount: "1" })])
        await edits(storage, gross, 3).commit([patch("l-1", {}, ["discount"])])
        expect((await read(storage)).get("l-1")?.properties).toMatchObject({
          amount: "39.96",
          discounted: false,
        })

        await line
          .byId("l-1")
          .telemetry(Gross.p.temperature)
          .append({ value: 20, at: new Date(AT) })
        expect((await read(storage)).get("l-1")?.properties).toMatchObject({
          amount: "39.96",
          temperature: 20,
        })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} computes over what a projection and an edit leave together`,
    async () => {
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10"), row("p-2", "5", "1")])
        await edits(storage, gross, 2).commit([patch("p-1", { price: "20" })])
        expect(await amounts(storage)).toEqual({ "p-1": "40", "p-2": "5" })

        // The same rows again: a computed property is required of every object, and yet no row lacks
        // it, so none is read back. Removal proof: `isFactProperty` in `requiredPropertyCheck`.
        const reads = spyOn(Object.getPrototypeOf(storage.ontology.sources), "readRoots")
        try {
          await publish(storage, gross, 3, [row("p-1", "2", "10"), row("p-2", "5", "1")])
          expect(reads).not.toHaveBeenCalled()
        } finally {
          reads.mockRestore()
        }

        // The edit still wins on `price`; the row's new quantity counts.
        await publish(storage, gross, 4, [row("p-1", "3", "10"), row("p-2", "5", "1")])
        expect(await amounts(storage)).toEqual({ "p-1": "60", "p-2": "5" })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} filters and sorts by a computed property as by any other`,
    async () => {
      await withRelease(net, async (storage) => {
        const line = client(storage, net).objects(Net)
        for (const [lineId, price, given] of [
          ["l-1", "9", "0"],
          ["l-2", "100", "0"],
          ["l-3", "20.5", "0.5"],
          ["l-4", "1000", null],
        ] as const) {
          await line.upsert({
            properties: {
              id: lineId,
              quantity: decimal("1"),
              price: decimal(price),
              discount: given === null ? null : decimal(given),
            },
          })
        }

        const listed = await line
          .query()
          .where((item) => item.p.amount.gt(decimal("9.5")))
          .orderBy(Net.p.amount, "desc")
          .limit(10)
          .list()
        expect(listed.objects.map((item) => item.properties.amount)).toEqual([
          decimal("100"),
          decimal("20"),
        ])
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} refuses to write a computed property, and leaves the object as it was`,
    async () => {
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10")])
        const given = {
          id: "l-1",
          quantity: decimal("1"),
          price: decimal("1"),
          amount: decimal("9"),
        }
        // An untyped caller's: the types refuse it.
        const upsert = client(storage, gross)
          .objects(Gross)
          .upsert({ properties: given as never })
        expect(String(await upsert.catch((error: Error) => error))).toContain(
          "Property 'ComputedLine.amount' is computed"
        )

        const writes: readonly OntologyEditOperation[] = [
          patch("p-1", { amount: "1" }),
          patch("p-1", {}, ["amount"]),
          { ...patch("p-1", {}), reset: ["amount"] },
        ]

        for (const [index, operation] of writes.entries()) {
          const refused = await edits(storage, gross, 2 + index)
            .commit([operation])
            .catch((error: Error) => error)
          expect(String(refused)).toContain(
            "Property 'ComputedLine.amount' is computed: its formula gives its value"
          )
        }
        expect(await amounts(storage)).toEqual({ "p-1": "20" })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} computes the values actions and projections wrote, once a migration removes the actions'`,
    async () => {
      await withRelease(written, async (storage) => {
        const line = client(storage, written).objects(Written)
        await line.upsert({
          properties: {
            id: "l-1",
            quantity: decimal("3"),
            price: decimal("10"),
            amount: decimal("999"),
          },
        })
        // Right already: its edit goes, its value stays.
        await line.upsert({
          properties: {
            id: "l-2",
            quantity: decimal("1"),
            price: decimal("5"),
            amount: decimal("5"),
          },
        })
        await publish(storage, written, 1, [
          row("p-1", "2", "7", "111"),
          row("p-2", "2", "8", "222"),
        ])
        await edits(storage, written, 2).commit([patch("p-1", { amount: "333" })])
        const end = await storage.events.end({ projectId: PROJECT })

        // `p-2` holds its projection's value only, which no migration has to let go.
        const refused = await deploy(storage, gross).catch((error: Error) => error)
        expect(String(refused)).toContain(
          [
            "✗ ComputedLine: 'amount' is now computed, and 3 objects hold a value written in it.",
            "    Rename or remove it in a migration:",
            '      defineMigration("computed-line-amount", ComputedLine).renameProperty("amount", "<new id>")',
            '      defineMigration("computed-line-amount", ComputedLine).removeProperty("amount")',
          ].join("\n")
        )
        expect(await amounts(storage)).toEqual({
          "l-1": "999",
          "l-2": "5",
          "p-1": "333",
          "p-2": "222",
        })

        const removes = defineMigration("line-amount", Gross).removeProperty("amount")
        expect(await deploy(storage, gross, [removes])).toMatchObject({
          compute: ["amount", "discounted"],
          drop: ["amount"],
        })
        expect(await amounts(storage)).toEqual({
          "l-1": "30",
          "l-2": "5",
          "p-1": "14",
          "p-2": "16",
        })

        // Nothing anyone wrote under it is left to come back, and nobody is told twice.
        const state = await storage.ontology.materializations.readState({
          projectId: PROJECT,
          objects: ["l-1", "p-1", "p-2"].map((primaryId) => ({ objectTypeId: LINE, primaryId })),
          links: [],
          linkScopes: [],
        })
        for (const { override, source } of state.objects) {
          expect(JSON.stringify(override?.value ?? {})).not.toContain("amount")
          expect(JSON.stringify(source?.assertion.properties ?? {})).not.toContain("amount")
        }
        expect(await storage.events.end({ projectId: PROJECT })).toEqual(end)

        // The next deploy finds the values current, with the migration still there or not.
        expect(await deploy(storage, gross, [removes])).toEqual({ compute: [], drop: [] })
        expect(await deploy(storage, gross)).toEqual({ compute: [], drop: [] })
        await edits(storage, gross, 3).commit([patch("p-1", { quantity: "3" })])
        expect((await amounts(storage))["p-1"]).toBe("21")
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} replaces what only projections wrote without a migration, or moves it with one`,
    async () => {
      const kept = release(
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [
            id,
            quantity,
            price,
            discount,
            temperature,
            prop("written", "decimal", { nullable: true }),
          ],
          computed: ({ p }) => [computed("amount", p.quantity.times(p.price), { query: sorted })],
        })
      )
      const moves = defineMigration("line-written", kept.Line)

      for (const [migrations, moved] of [
        [[], undefined],
        [[moves.renameProperty("amount", "written" as never)], "111"],
      ] as const) {
        await withRelease(written, async (storage) => {
          await publish(storage, written, 1, [row("p-1", "2", "7", "111")])
          // An edit of another property holds none of it.
          await edits(storage, written, 2).commit([patch("p-1", { discount: "1" })])

          await deploy(storage, kept, migrations)
          const properties = (await read(storage)).get("p-1")?.properties
          expect(properties).toMatchObject({ amount: "14", discount: "1" })
          expect(properties?.written).toBe(moved)
        })
      }
    },
    TIMEOUT_MS
  )

  test(
    `${name} computes every value again when the formula changes, and rewrites only those that do`,
    async () => {
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10"), row("p-2", "1", "3")])
        await edits(storage, gross, 2).commit([patch("p-1", { discount: "1.5" })])
        await edits(storage, gross, 3).commit([patch("p-2", { discount: "0" })])
        const before = await read(storage)

        await deploy(storage, net)
        const after = await read(storage)
        expect(await amounts(storage)).toEqual({ "p-1": "18.5", "p-2": "3" })
        expect(after.get("p-1")?.version).toBe(before.get("p-1")!.version + 1)
        expect(after.get("p-2")?.version).toBe(before.get("p-2")!.version)

        // Back to the first formula: the stored one decides, not the release's age.
        await deploy(storage, gross)
        expect(await amounts(storage)).toEqual({ "p-1": "20", "p-2": "3" })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} holds no value once a formula has none, or is gone`,
    async () => {
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10")])

        await deploy(storage, net)
        expect((await read(storage)).get("p-1")?.properties).toMatchObject({ amount: null })

        await deploy(storage, bare)
        const properties = (await read(storage)).get("p-1")?.properties
        expect(properties).toEqual({ id: "p-1", quantity: "2", price: "10" })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} computes again what a migration's fill changes`,
    async () => {
      await withRelease(gross, async (storage) => {
        const line = client(storage, gross).objects(Gross)
        await line.upsert({
          properties: { id: "l-1", quantity: decimal("3"), price: decimal("10") },
        })
        expect((await read(storage)).get("l-1")?.properties.discounted).toBe(false)

        // Neither formula changed: `discounted` reads the property the fill gives.
        await deploy(storage, whole, [
          defineMigration("line-discount", Whole).fillProperty("discount", () => decimal("0")),
        ])
        expect((await read(storage)).get("l-1")?.properties).toMatchObject({
          amount: "30",
          discount: "0",
          discounted: true,
        })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} gives a computed property another type, whatever was indexed for the old one`,
    async () => {
      // Removal proof: leave `recastProperties` out of PostgreSQL's dropped structures, and every
      // batch fails to index `large` as a numeric, past the point of no return.
      const sized = release(
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [id, quantity, price, discount, temperature],
          computed: ({ p, when }) => [
            computed("amount", when(p.price.gt(decimal("5")), "large", "small"), { query: sorted }),
          ],
        })
      )
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10"), row("p-2", "1", "3")])
        await deploy(storage, sized)
        expect(await amounts(storage)).toEqual({ "p-1": "large", "p-2": "small" })

        await deploy(storage, gross)
        expect(await amounts(storage)).toEqual({ "p-1": "20", "p-2": "3" })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} keeps the values a formula replaces, when a migration moves or reads them`,
    async () => {
      const kept = release(
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [
            id,
            quantity,
            price,
            discount,
            temperature,
            prop("written", "decimal", { nullable: true }),
          ],
          computed: ({ p }) => [computed("amount", p.quantity.times(p.price), { query: sorted })],
        })
      )
      const filled = release(
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [
            id,
            quantity,
            price,
            discount,
            temperature,
            prop("written", "decimal", { required: true }),
          ],
          computed: ({ p }) => [computed("amount", p.quantity.times(p.price), { query: sorted })],
        })
      )
      const moves = [
        [
          kept,
          defineMigration("line-written", kept.Line).renameProperty("amount", "written" as never),
        ],
        [
          filled,
          defineMigration("line-written", filled.Line)
            .fillProperty("written" as never, ({ object }) => object.amount as never)
            .removeProperty("amount"),
        ],
      ] as const

      // Computed until now by another formula: a fill reads what that one gave, not the new one.
      await withRelease(net, async (storage) => {
        await client(storage, net)
          .objects(Net)
          .upsert({
            properties: {
              id: "l-1",
              quantity: decimal("3"),
              price: decimal("10"),
              discount: decimal("5"),
            },
          })
        await deploy(storage, filled, [moves[1][1]])
        expect((await read(storage)).get("l-1")?.properties).toMatchObject({
          amount: "30",
          written: "25",
        })
      })

      for (const [code, migration] of moves) {
        await withRelease(written, async (storage) => {
          await client(storage, written)
            .objects(Written)
            .upsert({
              properties: {
                id: "l-1",
                quantity: decimal("3"),
                price: decimal("10"),
                amount: decimal("999"),
              },
            })
          await deploy(storage, code, [migration])
          expect((await read(storage)).get("l-1")?.properties).toMatchObject({
            amount: "30",
            written: "999",
          })
        })
      }
    },
    TIMEOUT_MS
  )

  test(
    `${name} moves what was written, not what a formula wrote over it before the migration`,
    async () => {
      // Removal proof: leave `staged` out of `renameProperty`'s store step, and `entered` takes the
      // formula's values. `sixb dev` runs the code before its migration is written.
      const kept = release(
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [
            id,
            quantity,
            price,
            discount,
            temperature,
            prop("entered", "decimal", { nullable: true, query: sorted }),
          ],
          computed: ({ p }) => [computed("amount", p.quantity.times(p.price), { query: sorted })],
        })
      )
      const line = { quantity: decimal("2"), price: decimal("10") }

      await withRelease(written, async (storage) => {
        const before = client(storage, written).objects(Written)
        await before.upsert({ properties: { ...line, id: "l-1", amount: decimal("999") } })
        await before.upsert({ properties: { ...line, id: "l-2" } })
        await publish(storage, written, 1, [row("p-1", "2", "7", "111")])

        const warn = spyOn(console, "warn").mockImplementation(() => {})
        try {
          await deploy(storage, kept, [], "dev")
          expect(String(warn.mock.calls)).toContain("'amount' is now computed")
        } finally {
          warn.mockRestore()
        }
        await edits(storage, kept, 2).commit(
          ["l-1", "l-2", "p-1"].map((lineId) => patch(lineId, { discount: "1" }))
        )
        expect(await amounts(storage)).toEqual({ "l-1": "20", "l-2": "20", "p-1": "14" })

        await deploy(storage, kept, [
          defineMigration("line-entered", kept.Line).renameProperty("amount", "entered" as never),
        ])
        const after = await read(storage)
        expect(after.get("l-1")?.properties).toMatchObject({ amount: "20", entered: "999" })
        expect(after.get("p-1")?.properties).toMatchObject({ amount: "14", entered: "111" })
        // Nobody entered one: the formula's value isn't taken for it.
        expect(after.get("l-2")?.properties).not.toHaveProperty("entered")
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} stops rather than lose written values no migration removes`,
    async () => {
      const entered = prop("entered", "decimal", { nullable: true })
      const both = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: [id, quantity, price, entered, prop("amount", "decimal", { nullable: true })],
      })
      const computes = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: [
          id,
          quantity,
          price,
          entered,
          prop("noted", "decimal"),
          prop("typed", "decimal"),
        ],
        computed: ({ p }) => [computed("amount", p.quantity.times(p.price))],
      })
      const lineRelease = (code: ObjectTypeWithPropertyTokens, migrations: MigrationDefinition[]) =>
        migrateStorage(storage, {
          projectId: PROJECT,
          ontology: ontologyOf(code),
          migrations,
          ontologyShapes: "deploy",
        })

      const storage = await provider.createStorage()
      try {
        await lineRelease(both, [])
        const lines = createTestSixb(hostOf(storage, [both])).objects(both)
        await lines.upsert({
          properties: {
            id: "l-1",
            quantity: decimal("3"),
            price: decimal("10"),
            amount: decimal("999"),
          } as never,
        })

        const move = defineMigration("line-entered", computes)
        for (const [migrations, message] of [
          [[], "'amount' is now computed, and 1 object holds a value written in it."],
          [
            [move.renameProperty("amount", "entered")],
            "Migration 'line-entered' renames 'amount' to 'entered', which can't run: the stored ComputedLine already has 'entered'.",
          ],
          [
            [
              defineMigration("line-noted", computes).renameProperty("amount", "noted"),
              defineMigration("line-typed", computes).renameProperty("amount", "typed"),
            ],
            "only one can run",
          ],
        ] as const) {
          const refused = await lineRelease(computes, [...migrations]).catch(
            (error: Error) => error
          )
          expect(String(refused)).toContain(message)
          expect((await read(storage)).get("l-1")?.properties.amount).toBe("999")
        }

        await lineRelease(computes, [move.removeProperty("amount")])
        expect((await read(storage)).get("l-1")?.properties.amount).toBe("30")
      } finally {
        await closeHosts(storage)
        await provider.cleanup?.(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    `${name} fills a required property with what its formula gave until then`,
    async () => {
      const Kept = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: [
          id,
          quantity,
          price,
          discount,
          temperature,
          prop("amount", "decimal", { required: true, query: sorted }),
        ],
      })
      await withRelease(gross, async (storage) => {
        await client(storage, gross)
          .objects(Gross)
          .upsert({ properties: { id: "l-1", quantity: decimal("3"), price: decimal("10") } })

        await deploy(storage, release(Kept, { projectsAmount: true }), [
          defineMigration("line-amount", Kept).fillProperty(
            "amount",
            ({ object }) => object.amount as never
          ),
        ])
        const state = await storage.ontology.materializations.readState({
          projectId: PROJECT,
          objects: [{ objectTypeId: LINE, primaryId: "l-1" }],
          links: [],
          linkScopes: [],
        })
        expect(state.objects[0]?.effective?.properties.amount).toBe("30")
        expect(state.objects[0]?.override?.value).toMatchObject({ properties: { amount: "30" } })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} indexes again every object whose vector named a property now computed`,
    async () => {
      const names = [id, prop("name", "string"), prop("nick", "string")] as const
      const search = {
        vectors: { names: { source: ["name", "label"], model: embedding } },
      } as const
      const first = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: [...names, prop("label", "string")],
        search,
      })
      const second = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: names,
        computed: ({ p }) => [computed("label", p.nick)],
        search,
      })
      const storage = await provider.createStorage()
      try {
        const migrate = (
          code: ObjectTypeWithPropertyTokens,
          migrations: MigrationDefinition[] = []
        ) =>
          migrateStorage(storage, {
            projectId: PROJECT,
            ontology: ontologyOf(code),
            migrations,
            ontologyShapes: "deploy",
          })
        await migrate(first)
        const lines = createTestSixb(hostOf(storage, [first])).objects(first)
        // The formula gives neither a value: `l-2` never had a label.
        await lines.upsert({ properties: { id: "l-1", name: "Alice", label: "A" } as never })
        await lines.upsert({ properties: { id: "l-2", name: "Bob" } })
        for (const lineId of ["l-1", "l-2"]) await lines.byId(lineId).vector("names").index()

        await migrate(second, [defineMigration("line-label", second).removeProperty("label")])
        const due = await storage.ontology.vectorIndexing!.listDue({
          projectId: PROJECT,
          now: "2100-01-01T00:00:00.000Z",
          limit: 10,
        })
        expect(due.map((item) => item.ref.primaryId).sort()).toEqual(["l-1", "l-2"])
      } finally {
        await closeHosts(storage)
        await provider.cleanup?.(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    `${name} runs formulas once every step has run, and no value they gave outlives them`,
    async () => {
      const Cube = (cubed: boolean) =>
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [
            id,
            prop("count", cubed ? integerEnum([2, 3]) : "integer", { required: true }),
          ],
          computed: cubed
            ? ({ p }) => [computed("code", p.count.times(p.count).times(p.count))]
            : ({ p }) => [computed("code", p.count.times(0))],
        })
      const Coded = defineObjectType({
        id: "ComputedLine",
        name: "Line",
        properties: [
          id,
          prop("count", integerEnum([2, 3]), { required: true }),
          prop("code", "integer", { unique: true }),
        ],
      })
      const [zeros, cubes] = [Cube(false), Cube(true)]
      const migrate = (
        code: ObjectTypeWithPropertyTokens,
        migrations: MigrationDefinition[] = []
      ) =>
        migrateStorage(storage, {
          projectId: PROJECT,
          ontology: ontologyOf(code),
          migrations,
          ontologyShapes: "deploy",
        })

      const storage = await provider.createStorage()
      try {
        await migrate(zeros)
        const counts = createTestSixb(hostOf(storage, [zeros])).objects(zeros)
        await counts.upsert({ properties: { id: "l-1", count: 2 ** 30 } })
        await counts.upsert({ properties: { id: "l-2", count: 3 } })

        // 2^90 fits no integer: the convert gives what the formula reads.
        await migrate(cubes, [
          defineMigration("line-count", cubes).convertProperty("count", ({ value }) =>
            value === 3 ? 3 : 2
          ),
        ])
        expect((await read(storage)).get("l-1")?.properties).toMatchObject({ count: 2, code: 8 })

        // Both lines computed one code, which nobody wrote: it goes, and makes no duplicate.
        await migrate(zeros)
        await migrate(Coded)
        expect((await read(storage)).get("l-1")?.properties).not.toHaveProperty("code")
      } finally {
        await closeHosts(storage)
        await provider.cleanup?.(storage)
      }
    },
    TIMEOUT_MS
  )

  test(
    `${name} finishes a run that stopped with the values it had computed`,
    async () => {
      await withRelease(gross, async (storage) => {
        await publish(storage, gross, 1, [row("p-1", "2", "10"), row("p-2", "1", "3")])
        const paused = failingBatches(storage)
        const stopped = await deploy(paused, net).catch((error: Error) => error)
        expect(String(stopped)).toContain("stopped after 0 more batches")
        const shapes = await storage.ontology.typeShapes.list({ projectId: PROJECT })
        // No credit is stored: nothing of it waits for the run.
        expect(shapes.map((shape) => [shape.objectTypeId, shape.state])).toEqual([
          [CREDIT, "current"],
          [LINE, "migrating"],
        ])

        await deploy(storage, net)
        expect(await amounts(storage)).toEqual({ "p-1": null, "p-2": null })
      })
    },
    TIMEOUT_MS
  )

  test(
    `${name} stops the deploy before writing when a value doesn't fit`,
    async () => {
      const Count = (squared: boolean) =>
        defineObjectType({
          id: "ComputedLine",
          name: "Line",
          properties: [id, prop("count", "integer", { required: true })],
          computed: squared
            ? ({ p }) => [computed("total", p.count.times(p.count))]
            : ({ p }) => [computed("total", p.count.plus(1))],
        })
      const [counted, squares] = [Count(false), Count(true)]
      const small = ontologyOf(counted)

      const storage = await provider.createStorage()
      try {
        await migrateStorage(storage, {
          projectId: PROJECT,
          ontology: small,
          ontologyShapes: "deploy",
        })
        const host = hostOf(storage, [counted])
        await createTestSixb(host)
          .objects(counted)
          .upsert({ properties: { id: "l-1", count: 2 ** 40 } })

        const refused = await migrateStorage(storage, {
          projectId: PROJECT,
          ontology: ontologyOf(squares),
          ontologyShapes: "deploy",
        }).catch((error: Error) => error)
        expect(String(refused)).toContain(
          "Computed properties cannot be computed: 1 object fails.\n  ComputedLine 'l-1': " +
            "Computed property 'ComputedLine.total' overflows"
        )
        const [stored] = await storage.ontology.typeShapes.list({ projectId: PROJECT })
        expect(stored?.state).toBe("current")
        expect((await read(storage)).get("l-1")?.properties.total).toBe(2 ** 40 + 1)
      } finally {
        await closeHosts(storage)
        await provider.cleanup?.(storage)
      }
    },
    TIMEOUT_MS
  )
}

// ── Helpers ─────────────────────────────────────────────────

function ontologyOf(type: ObjectTypeWithPropertyTokens): OntologyRegistry {
  return new OntologyRegistry({ sources: [type] })
}

/** Deploys the release, and returns what its formulas asked of the stored lines. */
async function deploy(
  storage: Storage,
  code: Release,
  migrations: readonly MigrationDefinition[] = [],
  mode: "deploy" | "dev" = "deploy"
) {
  const { shapes } = await migrateStorage(storage, {
    projectId: PROJECT,
    ontology: code.ontology,
    projections: code.projections,
    migrations,
    ontologyShapes: mode,
  })
  return shapes?.types.find((type) => type.objectTypeId === LINE)?.recompute
}

/** Storage whose migration batches fail, as a lost connection past the point of no return. */
function failingBatches(storage: Storage): Storage {
  const migrations = storage.ontology.migrations!
  const failing = new Proxy(migrations, {
    get(target, key) {
      if (key === "applyBatch") {
        return () => Promise.reject(new Error("connection lost"))
      }
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const ontology = new Proxy(storage.ontology, {
    get: (target, key) => (key === "migrations" ? failing : Reflect.get(target, key)),
  })

  return new Proxy(storage, {
    get(target, key) {
      if (key === "ontology") return ontology
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** Every stored line and credit, by primary id. */
async function read(storage: Storage) {
  const pages = await Promise.all(
    [LINE, CREDIT].map((objectTypeId) =>
      storage.objects.listByPrimaryIdPage({ projectId: PROJECT, objectTypeId, limit: 100 })
    )
  )
  return new Map(pages.flatMap((page) => page.objects).map((object) => [object.primaryId, object]))
}

async function amounts(storage: Storage): Promise<Record<string, unknown>> {
  return Object.fromEntries(
    [...(await read(storage))].map(([primaryId, object]) => [primaryId, object.properties.amount])
  )
}

const hosts = new WeakMap<Storage, SixbHost[]>()

function hostOf(storage: Storage, ontology: readonly ObjectTypeWithPropertyTokens[]): SixbHost {
  const host = new SixbHost({
    id: PROJECT,
    ontology,
    models: { embedding: [embedding] },
    blobStorage: new InMemoryBlobStorage(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    storage,
  })
  hosts.set(storage, [...(hosts.get(storage) ?? []), host])
  return host
}

/** A release's trusted client: what its actions write. */
function client(storage: Storage, code: Release) {
  return createTestSixb(hostOf(storage, [code.Line, code.Credit]))
}

async function closeHosts(storage: Storage): Promise<void> {
  for (const host of hosts.get(storage) ?? []) await host.closeBroker()
  hosts.delete(storage)
}

function at(seconds: number): string {
  return new Date(Date.parse(AT) + seconds * 1_000).toISOString()
}

function materializerFor(storage: Storage, code: Release, seconds: number) {
  return createOntologyMaterializer({
    projectId: PROJECT,
    ontology: code.ontology,
    projections: code.projections,
    storage,
    dependencies: { clock: () => new Date(at(seconds)) },
  })
}

function edits(storage: Storage, code: Release, seconds: number) {
  const materializer = materializerFor(storage, code, seconds).withScope(
    createTestingScope({
      projectId: PROJECT,
      executionId: "computed-properties-execution",
      requestId: "computed-properties-request",
      correlationId: "computed-properties-correlation",
    })
  )

  return {
    commit(operations: readonly OntologyEditOperation[]) {
      return materializer.edits.commit({
        mode: "atomic",
        source: { kind: "runtime", requestId: `computed-properties-${crypto.randomUUID()}` },
        operations,
        expectedObjects: [],
        expectedLinks: [],
        expectedLinkScopes: [],
      })
    },
  }
}

function patch(
  primaryId: string,
  set: Readonly<Record<string, JsonValue>>,
  unset: readonly string[] = []
): Extract<OntologyEditOperation, { kind: "object.patch" }> {
  return {
    id: `patch-${primaryId}`,
    kind: "object.patch",
    ref: { objectTypeId: LINE, primaryId },
    set,
    unset,
    reset: [],
  }
}

function row(
  primaryId: string,
  quantity: string,
  price: string,
  amount?: string
): ProjectionSourceEntry {
  const ref = { objectTypeId: LINE, primaryId }
  const properties = { id: primaryId, quantity, price, ...(amount ? { amount } : {}) }
  return { root: { kind: "object", ref }, assertions: [{ kind: "object", ref, properties }] }
}

/** Publishes the release's projection: `entries` are every row of the dataset's version. */
async function publish(
  storage: Storage,
  code: Release,
  version: number,
  entries: readonly ProjectionSourceEntry[]
): Promise<void> {
  const datasetVersion = {
    datasetId: lines.id,
    versionId: `lines-v${version}`,
    createdAt: at(version),
  }
  const resolved = code.projections.resolveSource(code.projection.id)
  const runId = `computed-properties-run-${version}`
  const { execution } = await startTestProjectionRun(storage, {
    id: runId,
    projectId: PROJECT,
    identity: {
      projectionId: code.projection.id,
      datasetVersion,
      ontologyRevision: resolved.ontologyRevision,
      projectionRevision: resolved.projectionRevision,
      ownershipHash: resolved.ownershipHash,
      projectionKind: "object",
      protocol: "replacement",
    },
    target: { objectTypeId: LINE },
  })

  const stored = await storage.executions.getById({
    projectId: PROJECT,
    id: `test_projection_execution:${runId}`,
  })
  if (!stored) throw new Error(`Test execution for '${runId}' is missing.`)

  const bound = materializerFor(storage, code, version).withScope(
    restoreTrustedPrimitiveExecutionScope({
      execution: stored,
      primitive: { kind: "projection", id: code.projection.id, runId },
    })
  )
  const source = { projectionId: code.projection.id }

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
