import { FormulaError } from "./typing"

/** What text holds isn't code: `"A || B"`, a template, a comment. */
const TEXT =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g

/** Each way JavaScript picks one value over another, and the call a formula has for it. */
const BRANCHES: readonly { readonly code: RegExp; readonly name: string; readonly use: string }[] =
  [
    { code: /\|\|/, name: "||", use: "any(...) between conditions, and .or(...) for a fallback" },
    { code: /\?\?/, name: "??", use: ".or(...) for a fallback" },
    { code: /&&/, name: "&&", use: "all(...) between conditions" },
    { code: /(?<![\w$.])if\s*\(/, name: "if", use: "when(...) to choose between two values" },
    {
      code: /(?<![\w$.])switch\s*\(/,
      name: "switch",
      use: "when(...) to choose between two values",
    },
    // `a?.b` picks nothing, unless a digit follows: `a?.5:1`.
    { code: /\?(?!\.\D)/, name: "a ternary", use: "when(...) to choose between two values" },
  ]

/**
 * Refuses a `computed` function that branches. It runs once, over no object: `p.late ? a : b` is
 * always `a`, whatever the object holds, and nothing it returns says that `b` was there. So the
 * function's own source is read. A function it calls isn't; `assertDeclared` still catches the
 * parts one leaves out.
 */
export function assertNoBranch(build: (...args: never[]) => unknown): void {
  const code = Function.prototype.toString.call(build).replace(TEXT, '""')
  const branch = BRANCHES.find((candidate) => candidate.code.test(code))
  if (!branch) return

  throw new FormulaError(
    `the function uses ${branch.name}, which JavaScript settles once, before any object. ` +
      `Use ${branch.use}.`
  )
}
