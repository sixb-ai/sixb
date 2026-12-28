import { describe, expect, test } from "bun:test"
import {
  computed,
  decimal,
  type DecimalValue,
  defineObjectType,
  defineValueType,
  integerEnum,
  link,
  OntologyRegistry,
  prop,
  type Property,
  ref,
  stringEnum,
  valueTypeRef,
} from "../src"
import type { JsonValue } from "../src/json"
import { formulaReads } from "../src/ontology/formulas/evaluate"
import { formatFormula } from "../src/ontology/formulas/format"
import type { FormulaContext } from "../src/ontology/formulas/types"

const id = prop("id", "string", { primary: true, required: true })

/** Every kind of property a formula may read, each one optional but for `count` and `price`. */
const facts = [
  id,
  prop("count", "integer", { required: true }),
  prop("price", "decimal", { required: true }),
  prop("discount", "decimal"),
  prop("minutes", "integer"),
  prop("ratio", "double"),
  prop("active", "boolean"),
  prop("urgent", "boolean"),
  prop("status", stringEnum(["open", "won", "lost"])),
  prop("label", "string"),
  prop("level", integerEnum([1, 2, 3])),
  prop("dueOn", "date"),
  prop("sentOn", "date"),
  prop("startedAt", "timestamp"),
  prop("tags", { type: "array", items: "string" }),
  prop("owner", ref.user()),
  prop("team", ref.group()),
] as const

type Facts = FormulaContext<typeof facts>

/** Evaluates one formula over an object's facts, as a commit does. */
function evaluate(
  formula: (context: Facts) => Parameters<typeof computed>[1],
  properties: Readonly<Record<string, JsonValue>>
): JsonValue {
  const type = defineObjectType({
    id: "Thing",
    name: "Thing",
    properties: facts,
    computed: (context) => [computed("value", formula(context))],
  })
  const [property] = new OntologyRegistry({ sources: [type] }).listComputedProperties("Thing")
  return property!.evaluate(properties)
}

const line = { count: 3, price: "19.99" }

describe("a formula's value", () => {
  test("decimals are exact, whatever a binary number would give", () => {
    const total = (values: Record<string, JsonValue>) =>
      evaluate(({ p }) => p.count.toDecimal().times(p.price), values)

    expect(total(line)).toBe("59.97")
    expect(total({ count: 3, price: "0.1" })).toBe("0.3")
    expect(total({ count: -2, price: "1.50" })).toBe("-3")
    expect(evaluate(({ p }) => p.price.minus(decimal("0.02")), line)).toBe("19.97")
    expect(
      evaluate(({ p }) => p.price.plus(decimal("0.0000000000000000001")), {
        price: "12345678901234",
      })
    ).toBe("12345678901234.0000000000000000001")
  })

  test("rounds halves away from zero, decimals and doubles alike", () => {
    const rounded = (price: string) => evaluate(({ p }) => p.price.round(2), { price })
    expect(["1.005", "-1.005", "1.004", "2"].map(rounded)).toEqual(["1.01", "-1.01", "1", "2"])

    // 1.005 is stored as 1.00499999999999989…: rounding its binary value would give 1.
    const ratio = (value: number) => evaluate(({ p }) => p.ratio.round(2), { ratio: value })
    expect([1.005, -1.005, 1e-7, 1e21, 0.5].map(ratio)).toEqual([1.01, -1.01, 0, 1e21, 0.5])
  })

  test("divides, and has no value over zero", () => {
    const share = (values: Record<string, JsonValue>) =>
      evaluate(({ p }) => p.discount.dividedBy(p.price, 4), values)

    expect(share({ discount: "1", price: "3" })).toBe("0.3333")
    expect(share({ discount: "-2", price: "3" })).toBe("-0.6667")
    expect(share({ discount: "1", price: "0.00" })).toBeNull()
    expect(share({ discount: "1", price: "0.003" })).toBe("333.3333")

    expect(evaluate(({ p }) => p.minutes.dividedBy(60), { minutes: 90 })).toBe(1.5)
    expect(evaluate(({ p }) => p.minutes.dividedBy(p.count), { minutes: 90, count: 0 })).toBeNull()
  })

  test("is null when it reads a missing value, unless or gives one", () => {
    const net = ({ p }: Facts) => p.price.minus(p.discount)
    const orZero = ({ p }: Facts) => p.price.minus(p.discount.or(decimal("0")))

    expect(evaluate(net, line)).toBeNull()
    expect(evaluate(net, { ...line, discount: null })).toBeNull()
    expect(evaluate(net, { ...line, discount: "9.99" })).toBe("10")
    expect(evaluate(orZero, line)).toBe("19.99")
  })

  test("comparisons with a missing value are false, but for notEq", () => {
    const late = ({ p }: Facts) => p.sentOn.gt(p.dueOn)
    expect(evaluate(late, { sentOn: "2026-05-02", dueOn: "2026-05-01" })).toBe(true)
    expect(evaluate(late, { sentOn: "2026-05-01", dueOn: "2026-05-01" })).toBe(false)
    expect(evaluate(late, { sentOn: "2026-05-02" })).toBe(false)

    expect(evaluate(({ p }) => p.status.eq("won"), {})).toBe(false)
    expect(evaluate(({ p }) => p.status.notEq("won"), {})).toBe(true)
    expect(evaluate(({ p }) => p.price.gte(decimal("19.990")), line)).toBe(true)
    expect(
      evaluate(({ p }) => p.startedAt.lt("2026-05-01T02:00:00+02:00"), {
        startedAt: "2026-04-30T23:59:59.999Z",
      })
    ).toBe(true)
  })

  test("conditions combine, and a missing boolean counts as no", () => {
    const formula = ({ p, all, any, not }: Facts) =>
      all(any(p.active, p.count.gt(10)), not(p.status.eq("lost")), p.owner.isPresent())
    const owner = { type: "user", id: "u" }

    expect(evaluate(formula, { count: 1, active: true, owner })).toBe(true)
    expect(evaluate(formula, { count: 11, owner })).toBe(true)
    expect(evaluate(formula, { count: 1, owner })).toBe(false)
    expect(evaluate(formula, { count: 11, status: "lost", owner })).toBe(false)
    expect(evaluate(formula, { count: 11 })).toBe(false)
    expect(evaluate(({ p }) => p.tags.isMissing(), { tags: [] })).toBe(false)
  })

  test("when chooses between two values, null for none", () => {
    const size = ({ p, when }: Facts) =>
      when(
        p.price.gt(decimal("1000")),
        "large",
        when(p.price.gt(decimal("100")), "medium", "small")
      )
    expect(["5000", "500", "50"].map((price) => evaluate(size, { price }))).toEqual([
      "large",
      "medium",
      "small",
    ])

    const paid = ({ p, when }: Facts) => when(p.active, p.price, null)
    expect(evaluate(paid, { ...line, active: true })).toBe("19.99")
    expect(evaluate(paid, line)).toBeNull()
  })

  test("a value too large to store fails instead of being stored wrong", () => {
    const square = ({ p }: Facts) => p.count.times(p.count)
    expect(() => evaluate(square, { count: 2 ** 40 })).toThrow(
      "[Sixb] Computed property 'Thing.value' overflows: its value is too large to store."
    )
    expect(() => evaluate(({ p }) => p.ratio.times(p.ratio), { ratio: 1e200 })).toThrow("overflows")
    expect(evaluate(({ p }) => p.count.times(-1), { count: 0 })).toBe(0)

    // Anywhere in the formula: a result that isn't exact gives a wrong value, not a large one.
    const near = { count: 94906267, minutes: 94906267 }
    for (const formula of [
      ({ p }: Facts) => p.count.times(p.minutes).minus(p.count.times(94906266)),
      ({ p }: Facts) => p.count.times(p.minutes).toDecimal(),
    ]) {
      expect(() => evaluate(formula, near)).toThrow("overflows")
    }
    expect(() =>
      evaluate(({ p }) => p.ratio.times(p.ratio).minus(p.ratio.times(p.ratio)).gt(0), {
        ratio: 1e200,
      })
    ).toThrow("overflows")
  })

  test("a value that isn't what the formula reads counts as missing", () => {
    expect(evaluate(({ p }) => p.price.times(p.price), { price: "twelve" })).toBeNull()
    expect(evaluate(({ p }) => p.count.plus(1), { count: "3" })).toBeNull()

    // A double a projection imported before the property became an integer.
    const old = { count: 1.5 }
    expect(evaluate(({ p }) => p.count.plus(1), old)).toBeNull()
    expect(evaluate(({ p }) => p.count.toDecimal(), old)).toBeNull()
    expect(evaluate(({ p }) => p.count, old)).toBeNull()
  })
})

describe("what a formula declares", () => {
  const Line = defineObjectType({
    id: "Line",
    name: "Line",
    properties: facts,
    computed: ({ p, when }) => {
      const amount = p.count
        .toDecimal()
        .times(p.price)
        .minus(p.discount.or(decimal("0")))
        .round(2)

      return [
        computed("amount", amount, {
          name: "Amount",
          query: { searchable: true, sortable: true, filterable: true },
        }),
        computed("hours", p.minutes.dividedBy(60)),
        computed("size", when(amount.gt(decimal("100")), "large", "small")),
      ]
    },
  })
  const property = (propertyId: string): Property =>
    Line.properties.find((candidate) => candidate.id === propertyId)!

  test("the property's schema, and whether it may be null", () => {
    expect(property("amount")).toMatchObject({
      name: "Amount",
      schema: "decimal",
      required: true,
      query: { sortable: true },
    })
    expect(property("amount").nullable).toBeUndefined()
    expect(property("hours")).toMatchObject({ schema: "double", required: true, nullable: true })
    expect(property("size").schema).toEqual({
      type: "enum",
      valueType: "string",
      values: ["large", "small"],
    })
    expect(Line.p.amount.id).toBe("amount")
  })

  test("reads facts only: a formula over another holds that one's", () => {
    expect(formulaReads(property("size").computed!)).toEqual(["count", "price", "discount"])
  })

  test("reads as text", () => {
    expect(formatFormula(property("amount").computed!)).toBe(
      "round(count × price − (discount or 0), 2)"
    )
    expect(formatFormula(property("size").computed!)).toBe(
      'if round(count × price − (discount or 0), 2) > 100 then "large" else "small"'
    )
  })

  test("parentheses only where the order needs them", () => {
    const text = (formula: (context: Facts) => Parameters<typeof computed>[1]) => {
      const type = defineObjectType({
        id: "T",
        name: "T",
        properties: facts,
        computed: (context) => [computed("value", formula(context))],
      })
      return formatFormula(type.properties.find((candidate) => candidate.id === "value")!.computed!)
    }

    expect(text(({ p }) => p.count.minus(p.minutes.minus(p.count)))).toBe(
      "count − (minutes − count)"
    )
    expect(text(({ p }) => p.count.minus(p.minutes).minus(p.count))).toBe("count − minutes − count")
    expect(text(({ p }) => p.count.plus(p.minutes).times(2))).toBe("(count + minutes) × 2")
    expect(text(({ p }) => p.discount.dividedBy(p.price, 4))).toBe("round(discount ÷ price, 4)")
    expect(text(({ p, all, not }) => all(p.tags.isPresent(), not(p.status.eq("won"))))).toBe(
      'all(tags is present, not(status = "won"))'
    )
    expect(text(({ p, when }) => when(p.count.gt(9), "l", when(p.count.gt(4), "m", "s")))).toBe(
      'if count > 9 then "l" else if count > 4 then "m" else "s"'
    )
  })
})

/** What a definition written without types can call. */
type Untyped = {
  readonly p: Readonly<Record<string, Readonly<Record<string, (...args: unknown[]) => unknown>>>>
  readonly when: (...args: unknown[]) => unknown
}
const untyped = computed as unknown as (id: string, formula: unknown) => Property

/** A branch outside the function's own source, where only what it leaves out shows. */
const both = (left: unknown, right: unknown) => left && right

describe("a formula that can't work", () => {
  const declare = (build: (context: Untyped) => unknown) => () =>
    defineObjectType({
      id: "Bad",
      name: "Bad",
      properties: facts,
      computed: build as unknown as (context: Facts) => readonly Property[],
    })

  test.each([
    [
      "an unknown property",
      ({ p }: Untyped) => [untyped("x", p.cuont.plus(1))],
      "Computed properties of 'Bad': it reads p.cuont, which isn't a property of the type.",
    ],
    [
      "a decimal and a number",
      ({ p }: Untyped) => [untyped("x", p.price.times(p.count))],
      "times mixes a decimal and a number. Convert an integer property with toDecimal()",
    ],
    [
      "text in arithmetic",
      ({ p }: Untyped) => [untyped("x", p.label.plus(1))],
      "plus needs numbers, not text.",
    ],
    [
      "a value of another enum",
      ({ p }: Untyped) => [untyped("x", p.status.eq("wom"))],
      "'wom' is not one of the values it is compared with: open, won, lost.",
    ],
    ["ordered text", ({ p }: Untyped) => [untyped("x", p.label.gt("a"))], "gt can't order text."],
    [
      "zero",
      ({ p }: Untyped) => [untyped("x", p.count.dividedBy(0))],
      "dividedBy can't divide by zero.",
    ],
    [
      "no digits",
      ({ p }: Untyped) => [untyped("x", p.price.dividedBy(p.discount))],
      "dividedBy takes a number of decimals between 0 and 100.",
    ],
    [
      "two types",
      ({ p, when }: Untyped) => [untyped("x", when(p.active, p.count, p.label))],
      "when can't give a number or text: both values need the same type.",
    ],
    [
      "a list",
      ({ p }: Untyped) => [untyped("x", p.tags)],
      'computed("x", …) takes a formula with a value',
    ],
    [
      "a reference",
      ({ p }: Untyped) => [untyped("x", p.team)],
      'computed("x", …) takes a formula with a value',
    ],
    [
      "&&",
      ({ p }: Untyped) => [untyped("x", p.active && p.urgent)],
      "the function uses &&, which JavaScript settles once, before any object. Use all(...)",
    ],
    [
      "||",
      ({ p }: Untyped) => [untyped("x", p.active || p.urgent)],
      "the function uses ||, which JavaScript settles once, before any object. Use any(...)",
    ],
    [
      "??",
      ({ p }: Untyped) => [untyped("x", p.minutes ?? 0)],
      "the function uses ??, which JavaScript settles once, before any object. Use .or(...)",
    ],
    [
      "if, on a value used elsewhere",
      ({ p }: Untyped) => {
        const active = p.active
        if (active) return [untyped("x", active), untyped("y", p.price)]
        return [untyped("x", active), untyped("y", p.discount)]
      },
      "the function uses if, which JavaScript settles once, before any object. Use when(...)",
    ],
    [
      "switch",
      ({ p }: Untyped) => {
        const status = p.status
        switch (status as unknown) {
          case "won":
            return [untyped("x", status), untyped("y", p.price)]
          default:
            return [untyped("x", status), untyped("y", p.discount)]
        }
      },
      "the function uses switch, which JavaScript settles once, before any object. Use when(...)",
    ],
    [
      "a property a function it calls leaves out",
      ({ p }: Untyped) => [untyped("x", both(p.active, p.urgent))],
      "p.active is read and never used. Combine conditions with all(...) or any(...)",
    ],
    [
      "a condition a function it calls leaves out",
      ({ p }: Untyped) => {
        const count = p.count
        return [untyped("x", both(count.gt(1), count.lt(9)))]
      },
      "a condition is written and never used.",
    ],
    [
      "today",
      ({ p }: Untyped) => [untyped("x", p.startedAt.lt(new Date()))],
      'a timestamp is written as text, such as "2026-01-31T09:00:00Z". A formula can\'t read the current time',
    ],
    [
      "a time without an offset, another instant per time zone",
      ({ p }: Untyped) => [untyped("x", p.startedAt.lt("2026-01-01T00:00"))],
      "a timestamp is written as text",
    ],
    [
      "a value of another integer enum",
      ({ p }: Untyped) => [untyped("x", p.level.eq(7))],
      "'7' is not one of the values it is compared with: 1, 2, 3.",
    ],
    [
      "a name every object has",
      ({ p }: Untyped) => [untyped("x", p.constructor)],
      "it reads p.constructor, which isn't a property of the type.",
    ],
    [
      "a ternary, on a value used elsewhere",
      ({ p }: Untyped) => {
        const active = p.active
        return [untyped("x", active), untyped("y", active ? p.price : p.discount)]
      },
      "the function uses a ternary, which JavaScript settles once, before any object. Use when(...)",
    ],
    ["no list", ({ p }: Untyped) => untyped("x", p.count.plus(1)), "the function returns the list"],
  ])("%s", (_case, build, message) => {
    expect(declare(build)).toThrow(message)
  })

  // Removal proof: match `BRANCHES` in the source as it is, text included.
  test("nothing for what looks like a branch in text, a comment or a name", () => {
    const named = declare(({ p }: Untyped) => {
      // Late || lost ?? unknown: if (none) && all?
      const label = p.label?.or('it\'s "A || B"')
      /* a ? b : c */
      return [untyped("x", label), untyped("y", p.status.eq("won")), untyped("z", p.label.or(`a?`))]
    })
    expect(named).not.toThrow()
  })

  test("a telemetry property", () => {
    const declareSensor = () =>
      defineObjectType({
        id: "Sensor",
        name: "Sensor",
        properties: [id, prop("temperature", "double", { mode: "telemetry" })],
        // @ts-expect-error telemetry isn't offered to formulas
        computed: ({ p }) => [computed("hot", p.temperature.gt(30))],
      })

    expect(declareSensor).toThrow(
      "it reads p.temperature, a telemetry property, which a formula can't read."
    )
  })

  test("an id the type already declares", () => {
    const declareTwice = () =>
      defineObjectType({
        id: "Twice",
        name: "Twice",
        properties: [id, prop("count", "integer")],
        computed: ({ p }) => [computed("count", p.count.plus(1))],
      })

    expect(declareTwice).toThrow(
      "Computed properties of 'Twice': 'count' is already a property of the type."
    )
  })
})

describe("inheritance", () => {
  const Line = defineObjectType({
    id: "Line",
    name: "Line",
    properties: [
      id,
      prop("quantity", "decimal", { required: true }),
      prop("price", "decimal", { required: true }),
    ],
    computed: ({ p }) => [computed("amount", p.quantity.times(p.price))],
    links: [link.self("parent")],
  })

  test("a subtype inherits the formulas, and its own read theirs", () => {
    const Taxed = defineObjectType({
      id: "TaxedLine",
      name: "Taxed line",
      extends: Line,
      properties: [prop("rate", "decimal", { required: true })],
      computed: ({ p }) => [computed("tax", p.amount.times(p.rate).round(2))],
    })
    const evaluated = new OntologyRegistry({ sources: [Line, Taxed] })
      .listComputedProperties("TaxedLine")
      .map(({ propertyId, evaluate }) => [
        propertyId,
        evaluate({ quantity: "2", price: "9.99", rate: "0.2" }),
      ])

    expect(evaluated).toEqual([
      ["amount", "19.98"],
      ["tax", "4"],
    ])
  })

  // Removal proof: drop `assertComputedPropertyDefinition`, and the subtype registers with a
  // formula that reads its decimals as text.
  test("a subtype that redefines what a formula reads declares it again", () => {
    const Broken = defineObjectType({
      id: "BrokenLine",
      name: "Broken line",
      extends: Line,
      properties: [prop("price", "string", { required: true })],
    })
    expect(() => new OntologyRegistry({ sources: [Line, Broken] })).toThrow(
      "[Sixb] Computed property 'BrokenLine.amount': it reads 'price' as a decimal, and 'price' is text."
    )

    const Counted = defineObjectType({
      id: "Counted",
      name: "Counted",
      properties: [id, prop("count", "integer", { required: true })],
      computed: ({ p }) => [computed("many", p.count.times(2).gt(10))],
    })
    const Measured = defineObjectType({
      id: "Measured",
      name: "Measured",
      extends: Counted,
      properties: [prop("count", "double", { required: true })],
    })
    expect(() => new OntologyRegistry({ sources: [Counted, Measured] })).toThrow(
      "Computed property 'Measured.many': it computes with integers, and reads doubles now"
    )

    const Optional = defineObjectType({
      id: "OptionalLine",
      name: "Optional line",
      extends: Line,
      properties: [prop("price", "decimal")],
    })
    expect(() => new OntologyRegistry({ sources: [Line, Optional] })).toThrow(
      "Declare 'amount' again on 'OptionalLine'."
    )
  })

  test("value types and integer enums read as what they hold", () => {
    const Money = defineValueType({ id: "Money", name: "Money", schema: "decimal" })
    const Priced = defineObjectType({
      id: "Priced",
      name: "Priced",
      properties: [id, prop("price", valueTypeRef(Money), { required: true })],
      computed: ({ p }) => [computed("double", p.price.times(decimal("2")))],
    })
    const [property] = new OntologyRegistry({ sources: [Priced] }).listComputedProperties("Priced")
    const value: DecimalValue = decimal("2.5")
    expect(property!.evaluate({ price: value })).toBe("5")
  })
})
