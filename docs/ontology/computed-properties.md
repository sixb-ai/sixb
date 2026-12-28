# Computed properties

A computed property gets its value from the other properties of its object, through a formula you
declare once. Sixb stores the value each time the object is written, so you read, sort and filter
by it like any other property.

```ts
// ontology/quote-line.ts
import { computed, decimal, defineObjectType, prop } from "@sixb/core/ontology"

export const QuoteLine = defineObjectType({
  id: "QuoteLine",
  name: "Quote line",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("quantity", "decimal", { required: true }),
    prop("unitPrice", "decimal", { required: true }),
    prop("discount", "decimal"),
  ],
  computed: ({ p }) => {
    const amount = p.quantity.times(p.unitPrice).minus(p.discount.or(decimal("0"))).round(2)

    return [
      computed("amount", amount, { query: { searchable: true, sortable: true } }),
      computed("isLarge", amount.gt(decimal("10000"))),
    ]
  },
})
```

The formula gives the property its type. `computed()` also takes `name`, `description`,
`semanticType`, `query` and `markings`, as `prop()` does.

## Write a formula

| On | Operations |
| --- | --- |
| Numbers and decimals | `plus`, `minus`, `times`, `dividedBy`, `round(digits)` |
| Numbers, decimals, dates | `gt`, `gte`, `lt`, `lte` |
| Text, enums, booleans too | `eq`, `notEq`, `or(fallback)` |
| Any property, lists and references included | `isPresent()`, `isMissing()` |

The function also receives `all`, `any` and `not` to combine conditions, and `when` to choose
between two values:

```ts
computed: ({ p, all, when }) => [
  computed("isOverBudget", all(p.status.eq("open"), p.spent.gt(p.budget))),
  computed("size", when(p.budget.gt(decimal("10000")), "large", "small")),
]
```

- **Decimals are exact** and only mix with decimals. Convert an integer property with
  `p.count.toDecimal()`. Dividing decimals takes a number of digits: `p.paid.dividedBy(p.total, 4)`.
- **A missing value** makes the result `null`, and so does dividing by zero. Give a fallback with
  `or`. Comparisons with a missing value are `false`, except `notEq`.
- Write a date as `"2026-01-31"` and a timestamp with its offset, `"2026-01-31T09:00:00Z"`.
- A formula isn't JavaScript run on each object: use `all`, `any` and `when`, not `&&`, `||` or
  `if`. Sixb refuses the definition otherwise.

## What a formula can read

A formula reads the properties of its own object, inherited ones included. It can't read telemetry,
linked objects or today's date: their values change without the object being written.

A subtype inherits its parent's formulas. Declaring one of them again changes that property only,
not the others that build on it.

When a dataset already holds the inputs, computing the column in a
[pipeline](../pipelines/overview.md) works too. A formula also covers the objects your actions write.

## Writing and permissions

- Actions, projections and `upsert` can't write a computed property. TypeScript and Sixb both
  refuse it.
- A formula that reads a [marked](../auth/markings.md) property has to declare its markings:
  `computed("margin", …, { markings: [financial] })`. Startup fails without them.

## Change a formula

Deploy it. When a formula is added or changes, the deploy computes the value of every stored object
again before the new code serves. No migration is needed, and no `object.updated` event fires.

- The services stop meanwhile, as for a [migration](migrations.md#running-one): about 20 seconds for
  a million objects. Running `sixb db migrate` yourself, stop them first: a write in between can
  leave its object with the old formula's value.
- Turning a property your actions wrote into a computed one replaces the values they stored. To keep
  them, rename them in a migration: `.renameProperty("amount", "enteredAmount")`.
- Turning one back into a plain property drops what its formula gave. A fill can keep it:
  `.fillProperty("amount", ({ object }) => decimal(String(object.amount)))`.
- A value too large for its type fails the deploy, which writes nothing and names the objects.
