import { parseCommandArgs, requestsHelp } from "../arguments"
import {
  type BranchUseDependencies,
  branchInUse,
  selectBranch,
  selectProduction,
  type UseResult,
} from "../branch-use"
import { renderKeyValues, renderOutput } from "../format"
import { writeText } from "../output"
import { GROUP_HELP } from "./metadata"

// `sixb use <branch>`, `sixb use production`, and `sixb use` alone: where the profile's instance
// commands (`sixb objects`, `sixb actions`…) go. Never git's current branch: only this command
// changes it. `production` is the word for production, so a git branch of that name cannot be used.

export async function use(args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(GROUP_HELP.use)

  const { positionals, options } = parseCommandArgs(
    args,
    { "--profile": "string", "--json": "boolean" },
    "use",
    [0, 1]
  )
  return runUse({
    ...(positionals[0] ? { name: positionals[0] } : {}),
    ...(options["--profile"] ? { profile: options["--profile"] } : {}),
    json: options["--json"],
  })
}

export interface UseCommandOptions {
  /** A branch, `production`, or nothing to say what is in use. */
  readonly name?: string
  readonly json?: boolean
  readonly profile?: string
  readonly dependencies?: BranchUseDependencies
}

export async function runUse(options: UseCommandOptions): Promise<void> {
  const { name, dependencies } = options
  const input = options.profile ? { profile: options.profile } : {}

  const result =
    name === undefined
      ? await branchInUse(input, dependencies)
      : name === "production"
        ? await selectProduction(input, dependencies)
        : await selectBranch({ ...input, name }, dependencies)

  renderOutput(result, {
    ...(options.json ? { json: true } : {}),
    renderText: () => whereView(result, name !== undefined),
  })
}

function whereView(result: UseResult, changed: boolean): string {
  // `production` is the profile's own instance, named after it: a staging profile's is staging.
  if (result.using === "production") {
    return renderKeyValues({
      title: `Commands go to ${result.profile}${changed ? " again" : ""}`,
      items: [{ label: "Profile", value: result.profile }],
      ...(changed ? {} : { note: "Run 'sixb use <branch>' to send them to a branch." }),
    })
  }

  const here = result.reached === "here"
  return renderKeyValues({
    title: `${changed ? "Commands now go to" : "Commands go to"} ${result.branch}`,
    items: [
      { label: "Profile", value: result.profile },
      {
        label: "Reached at",
        value: here
          ? `${result.url}, this computer's sixb dev --branch`
          : (result.url ?? "its preview, signed in at the next command"),
      },
      ...(result.tokenExpiresAt
        ? [
            {
              label: "Signed in",
              value: `until ${clock(result.tokenExpiresAt)}, then again on its own`,
            },
          ]
        : []),
    ],
    note: "'sixb objects', 'sixb actions' and the other instance commands act on the branch, as you. Back to production: 'sixb use production'.",
  })
}

/** A time today, or a date and time, as the terminal's locale writes it. */
function clock(iso: string): string {
  const at = new Date(iso)
  const today = at.toDateString() === new Date().toDateString()
  return today
    ? at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}
