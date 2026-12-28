import {
  col,
  computed,
  decimal,
  type DecimalValue,
  defineDataset,
  defineMarking,
  defineMigration,
  defineObjectType,
  defineProjection,
  type InferObjectProperties,
  integerEnum,
  prop,
  ref,
  type Sixb,
  stringEnum,
} from "../src"
import { recordEdits } from "../src/edits/recorder"
import type { ObjectTypeReadProperties } from "../src/ontology/tokens"

/**
 * Compile-time contract tests for computed properties.
 *
 * This file is intentionally type-only (no runtime `bun:test` cases).
 */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const Line = defineObjectType({
  id: "line",
  name: "Line",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("quantity", "integer", { required: true }),
    prop("price", "decimal", { required: true }),
    prop("discount", "decimal"),
    prop("rate", "double"),
    prop("status", stringEnum(["open", "won"]), { required: true }),
    prop("level", integerEnum([1, 2, 3]), { required: true }),
    prop("paidOn", "date", { nullable: true }),
    prop("tags", { type: "array", items: "string" }),
    prop("temperature", "double", { mode: "telemetry" }),
  ],
  computed: ({ p, all, when }) => {
    const amount = p.quantity.toDecimal().times(p.price)

    return [
      computed("amount", amount, { name: "Amount", query: { searchable: true, sortable: true } }),
      computed("net", amount.minus(p.discount)),
      computed("netOrAll", amount.minus(p.discount.or(decimal("0")))),
      computed("doubled", p.quantity.times(2)),
      computed("scaled", p.quantity.times(1.5)),
      computed("levels", p.level.plus(p.quantity)),
      computed("share", p.quantity.dividedBy(7)),
      computed("perLevel", p.quantity.dividedBy(p.level)),
      computed("late", all(p.paidOn.gt("2026-01-01"), p.status.eq("open"))),
      computed("size", when(amount.gt(decimal("100")), "large", "small")),
      computed("stage", when(p.tags.isPresent(), p.status, "untagged")),
      computed("discounted", when(p.status.eq("won"), p.price, null)),
      computed("tier", when(p.status.eq("won"), decimal("0.2"), decimal("0"))),
    ]
  },
})

// ── What each one gives ─────────────────────────────────────
type Properties = InferObjectProperties<typeof Line>
type _values = Expect<
  Equal<
    Pick<
      Properties,
      | "amount"
      | "net"
      | "netOrAll"
      | "doubled"
      | "scaled"
      | "levels"
      | "share"
      | "perLevel"
      | "late"
      | "size"
      | "stage"
      | "discounted"
      | "tier"
    >,
    {
      amount: DecimalValue
      net: DecimalValue | null
      netOrAll: DecimalValue
      doubled: number
      scaled: number
      levels: number
      share: number
      perLevel: number | null
      late: boolean
      size: "large" | "small"
      stage: "open" | "won" | "untagged"
      discounted: DecimalValue | null
      tier: DecimalValue
    }
  >
>
type _schemas = Expect<
  Equal<
    [
      typeof Line.p.doubled.property.schema,
      typeof Line.p.scaled.property.schema,
      typeof Line.p.levels.property.schema,
      typeof Line.p.amount.property.schema,
      typeof Line.p.amount.property.name,
    ],
    ["integer", "double", "integer", "decimal", "Amount"]
  >
>

// ── What a formula can't say ────────────────────────────────
defineObjectType({
  id: "invalid",
  name: "Invalid",
  properties: Line.properties,
  computed: ({ p, when }) => [
    // @ts-expect-error a decimal and an integer don't mix: toDecimal() converts
    computed("a", p.price.times(p.quantity)),
    // @ts-expect-error nor a decimal and a number
    computed("b", p.price.gt(100)),
    // @ts-expect-error not one of the status' values
    computed("c", p.status.eq("wom")),
    // @ts-expect-error text has no order
    computed("d", p.status.gt("open")),
    // @ts-expect-error a list has no value a formula can use
    computed("e", p.tags),
    // @ts-expect-error two values with no type in common
    computed("f", when(p.status.eq("won"), p.price, "none")),
    // @ts-expect-error a decimal quotient is rounded to a number of digits
    computed("g", p.price.dividedBy(p.price)),
    // @ts-expect-error telemetry isn't read
    computed("h", p.temperature.gt(30)),
    // @ts-expect-error unknown property
    computed("i", p.quantite),
    // @ts-expect-error a formula can't read the current time
    computed("k", p.paidOn.lt(new Date())),
    // @ts-expect-error a double isn't exact
    computed("j", p.rate.toDecimal()),
  ],
})

// ── Read, never written ─────────────────────────────────────
declare const sixb: Sixb

export async function reads() {
  const query = sixb.objects(Line).query()
  await query.where((line) => line.p.amount.gt(decimal("10"))).list()
}

export async function writes() {
  const lines = sixb.objects(Line)
  const facts = { id: "l-1", quantity: 1, price: decimal("2"), status: "open", level: 1 } as const
  const written = await lines.upsert({ properties: facts })
  const amount: DecimalValue = written.properties.amount

  // @ts-expect-error its formula gives its value
  await lines.upsert({ properties: { ...facts, amount } })
  // @ts-expect-error a copy of an object carries its computed values too
  await lines.upsert({ properties: { ...written.properties, id: "l-2" } })
}

export const batch = recordEdits({ runId: "act_1" }, ({ objects }) => {
  const line = objects(Line).byId("l-1")
  line.update({ quantity: 2 })
  // @ts-expect-error its formula gives its value
  line.update({ amount: decimal("4") })
  // @ts-expect-error nor can it be cleared
  line.unset("amount")
})

const lines = defineDataset("lines", {
  schema: [col("id", "string"), col("quantity", "int64"), col("amount", "decimal")],
})
defineProjection("lines", Line).fromDataset(lines).properties({ id: "id", quantity: "quantity" })
defineProjection("lines-amount", Line)
  .fromDataset(lines)
  // @ts-expect-error no column fills a computed property
  .properties({ id: "id", amount: "amount" })

defineMigration("line-amount", Line)
  .renameProperty("count", "quantity")
  // @ts-expect-error its formula gives its value
  .renameProperty("total", "amount")
// @ts-expect-error its formula gives its value
defineMigration("line-fill", Line).fillProperty("amount", () => decimal("1"))

// ── Inheritance and markings ────────────────────────────────
const secret = defineMarking("secret", { label: "Secret" })
const Taxed = defineObjectType({
  id: "taxed",
  name: "Taxed",
  extends: Line,
  properties: [prop("tax", "decimal", { required: true, markings: [secret] })],
  computed: ({ p }) => [computed("total", p.amount.plus(p.tax), { markings: [secret] })],
})
type _inherited = Expect<
  Equal<
    Pick<InferObjectProperties<typeof Taxed>, "amount" | "total">,
    { amount: DecimalValue; total: DecimalValue }
  >
>
type _redacted = Expect<
  Equal<Pick<ObjectTypeReadProperties<typeof Taxed>, "total">, { total?: DecimalValue }>
>

// Shared properties spread into a type are read like its own.
const audited = [prop("createdOn", "date", { required: true }), prop("closedOn", "date")]
const Case = defineObjectType({
  id: "case",
  name: "Case",
  properties: [...audited, prop("id", "string", { primary: true, required: true })],
  computed: ({ p }) => [computed("isClosed", p.closedOn.gte(p.createdOn))],
})
type _spread = Expect<
  Equal<InferObjectProperties<typeof Case>["isClosed" | "id"], boolean | string>
>

// A type without computed properties is typed as it was.
const Plain = defineObjectType({
  id: "plain",
  name: "Plain",
  properties: [prop("id", "string", { primary: true, required: true }), prop("owner", ref.user())],
})
type _plain = Expect<Equal<keyof typeof Plain.p, "id" | "owner">>
