import { hostBranch } from "./mode"

/**
 * Stops production from starting without what a connector, or a sign-in, was to be given from the
 * project's environment: its keys, and the ids and addresses that go with them. The deploy fails,
 * rather than the first call weeks later.
 *
 * A branch and `sixb dev` load without them. A branch signs people in through production and calls
 * no connector, so the project's `preview` values need not hold their keys; a developer may have
 * only those of what they work on. Whatever uses one then says which is missing.
 *
 * `owner` is the package as its messages name it, such as `SixbStripe`; each setting goes by its
 * option's name. One left out or blank is missing; of the `optional` ones, only one passed blank is.
 * A function is taken as it is: it answers later.
 */
export function requireInProduction(
  owner: string,
  settings: Readonly<Record<string, unknown>>,
  optional: Readonly<Record<string, unknown>> = {}
): void {
  if (process.env.NODE_ENV !== "production" || hostBranch()) return

  const missing = [
    ...Object.keys(settings).filter((option) => isMissing(settings[option])),
    ...Object.keys(optional).filter(
      (option) => optional[option] !== undefined && isMissing(optional[option])
    ),
  ]
  if (missing.length === 0) return

  throw new Error(
    `[${owner}] Missing ${missing.join(", ")}: production does not start without. ` +
      "Set the variable it is read from in production's environment."
  )
}

/** Left out, or read from a variable that is unset or empty: `Number(undefined)` is not a number. */
function isMissing(value: unknown): boolean {
  if (typeof value === "string") return value.trim() === ""
  return value === undefined || value === null || Number.isNaN(value)
}
