# Formulas

What `computed: ({ p }) => [computed("amount", p.quantity.times(p.price))]` declares, and how its
value stays current.

```text
defineObjectType          the function runs once; each call checks its types and builds a node
  -> Property.computed    the formula as plain data (FormulaNode), beside the property's schema
  -> OntologyRegistry     checks it again on the registered type, compiles it to a closure
  -> resolveObject        every commit evaluates it last, over the facts it leaves
  -> type shape           a deploy compares the node with the one the stored values come from
```

| File | Holds |
| --- | --- |
| `types.ts` | `FormulaNode`, and the types `p`, `when`… show for each schema |
| `typing.ts` | What each operation accepts and gives. Builders and registration share these rules |
| `builders.ts` | `computed()`, the context, and the value every operation returns |
| `evaluate.ts` | `compileComputedProperties`: one closure per property |
| `branches.ts` | The JavaScript a `computed` function can't use: `&&`, `||`, `??`, `?:`, `if`, `switch` |
| `format.ts` | A formula as text, for the Console, the API, lineage and the agent's docs |

## Why it is written, not read

Indexes, sorts, facets, view conditions, schedule conditions and events all read an object's stored
properties. A stored value gets them all without a line in a provider, and one evaluator serves
every provider: SQLite has no exact decimals.

## Invariants

- **A formula reads facts of its own object, only.** Facts change through `resolveObject`, so a
  stored value can't be older than what it reads. Telemetry, links and the clock are out: they
  change without a write of the object, or (telemetry) in units a formula doesn't see.
- **A formula over another holds that one's nodes.** `p.amount` of an inherited computed property
  is its formula, so formulas have no order and no cycle.
- **Every object holds the key.** A formula without a value stores `null`, never nothing: the
  property is `required`, and `nullable` when its formula may be missing a value. A migration can
  then set every value, and never has one to remove.
- **Nothing else writes it.** `assertNoComputedProperties` refuses it in an Action's edits and in
  every value a commit takes (`validateObjectAuthorityProperties`); types leave it out of each. A
  value written before the property was computed is overwritten at resolution. The deploy removes
  what a source row holds, and stops for what an edit does until a migration moves or removes it.
- **A formula carries the markings of what it tells.** Those of the properties it reads are checked
  at startup (`security/markings.ts`). Those of a marked computed property it builds on, inherited
  or through a `const`, are checked as it is declared (`assertKeepsMarkings`): once inlined, only
  the shared node says whose formula it was.
- **`isFactProperty`** tells the properties a projection's row must supply when they are required:
  neither telemetry nor computed ones.

## Values

- Decimals are `unscaled / 10^scale` in `BigInt` (`decimal-math.ts`). Integers and doubles are JS
  numbers, and rounding goes through the decimal a number prints as.
- A value that isn't what the formula reads (a string where a decimal is declared) counts as
  missing. A commit refuses it right after, against its own schema; a projection's rows may hold
  one after a deploy, until the projection runs again.
- A result no number or decimal holds throws, and fails the commit: an integer that isn't exact, an
  infinite double, a decimal over the digits storage takes. Checked at each step, since a later one
  can bring a wrong value back in range.
- A date in a formula is text with its offset, never a `Date`: `new Date()` would be another formula
  each time the code loads, and no process could agree with the recorded shape.

## Branches

The function runs once, over no object, so `p.late ? a : b` is always `a`: legal JavaScript, and a
wrong value for every object. `assertNoBranch` reads the function's source and refuses it. A
function it calls escapes that, so every property read and every condition built must also be in a
returned formula (`assertDeclared`), as for workflow conditions.
