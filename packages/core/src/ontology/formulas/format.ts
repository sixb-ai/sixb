import { formulaReads } from "./evaluate"
import type { FormulaComparison, FormulaNode } from "./types"

/** How tightly each form binds: a child that binds less takes parentheses. */
const ALTERNATIVE = 1
const COMPARISON = 2
const SUM = 3
const PRODUCT = 4
const TERM = 5

const COMPARISONS: Record<FormulaComparison, string> = {
  eq: "=",
  notEq: "≠",
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
}

/** The formula as someone reads it: `round(quantity × unitPrice − (discount or 0), 2)`. */
export function formatFormula(node: FormulaNode): string {
  return format(node).text
}

/** A computed property as the API, the Console and the ontology documentation describe it. */
export interface FormulaDescription {
  readonly formula: string
  /** The properties it reads, in the order it names them. */
  readonly reads: readonly string[]
}

export function describeFormula(node: FormulaNode): FormulaDescription {
  return { formula: formatFormula(node), reads: formulaReads(node) }
}

interface Formatted {
  readonly text: string
  readonly binding: number
}

function format(node: FormulaNode): Formatted {
  switch (node.kind) {
    case "property":
      return term(node.propertyId)
    case "value":
      return term(node.type === "text" ? JSON.stringify(node.value) : String(node.value))
    case "none":
      return term("no value")

    case "math": {
      if (node.op === "times") return binary(node.left, "×", node.right, PRODUCT)
      return binary(node.left, node.op === "plus" ? "+" : "−", node.right, SUM)
    }
    case "divide": {
      const quotient = binary(node.left, "÷", node.right, PRODUCT)
      return node.digits === undefined ? quotient : call("round", quotient.text, node.digits)
    }
    case "round":
      return call("round", format(node.value).text, node.digits)
    // The value is the same: only how it is stored changes.
    case "toDecimal":
      return format(node.value)

    case "or":
      return binary(node.value, "or", node.otherwise, ALTERNATIVE)
    case "compare":
      return binary(node.left, COMPARISONS[node.op], node.right, COMPARISON)
    case "isPresent":
      return { text: `${within(node.value, TERM)} is present`, binding: COMPARISON }
    case "isMissing":
      return { text: `${within(node.value, TERM)} is missing`, binding: COMPARISON }

    case "all":
    case "any":
      return call(node.kind, ...node.items.map((item) => format(item).text))
    case "not":
      return call("not", format(node.value).text)
    case "when":
      return {
        text:
          `if ${format(node.condition).text} then ${within(node.value, ALTERNATIVE)} ` +
          // One choice after another reads as "else if".
          `else ${node.otherwise.kind === "when" ? format(node.otherwise).text : within(node.otherwise, ALTERNATIVE)}`,
        binding: 0,
      }
  }
}

/** Left-associative: `a − (b − c)` keeps its parentheses, `(a − b) − c` needs none. */
function binary(left: FormulaNode, symbol: string, right: FormulaNode, binding: number): Formatted {
  return { text: `${within(left, binding)} ${symbol} ${within(right, binding + 1)}`, binding }
}

function within(node: FormulaNode, binding: number): string {
  const formatted = format(node)
  return formatted.binding < binding ? `(${formatted.text})` : formatted.text
}

function call(name: string, ...args: readonly (string | number)[]): Formatted {
  return term(`${name}(${args.join(", ")})`)
}

function term(text: string): Formatted {
  return { text, binding: TERM }
}
