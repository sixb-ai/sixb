import { spawn } from "node:child_process"
import { createInterface } from "node:readline/promises"
import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import { type BranchHere, branchRunningHere, signInHere } from "../branch-here"
import { age, type BranchesApi, type BranchSummary, productionBranches } from "../branches"
import { renderKeyValues, renderOutput, renderTable, style } from "../format"
import { currentGitBranch } from "../git-branch"
import { CliError, EXIT_API, fail, writeText } from "../output"
import { GROUP_HELP } from "./metadata"

// `sixb branches` and `sixb preview`: the branches next to production, as the developer signed in
// to production sees them. A name defaults to the current git branch.

export async function branches(api: ApiClient, args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args
  if (isHelp(sub) || requestsHelp(rest)) return writeText(GROUP_HELP.branches)

  // `sixb branches` alone lists them.
  if (sub === undefined || sub === "list" || sub.startsWith("-")) {
    const { options } = parseCommandArgs(
      sub === undefined || sub === "list" ? rest : args,
      { "--json": "boolean" },
      "branches list"
    )
    return runBranches({
      action: "list",
      json: options["--json"],
      api: () => productionBranches(api),
    })
  }

  if (sub === "create" || sub === "start" || sub === "stop") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--json": "boolean" },
      `branches ${sub}`,
      [0, 1]
    )
    return runBranches({
      action: sub,
      ...(positionals[0] ? { name: positionals[0] } : {}),
      json: options["--json"],
      api: () => productionBranches(api),
    })
  }

  if (sub === "refresh" || sub === "delete") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--yes": "boolean", "--json": "boolean" },
      `branches ${sub}`,
      [0, 1]
    )
    return runBranches({
      action: sub,
      ...(positionals[0] ? { name: positionals[0] } : {}),
      yes: options["--yes"],
      json: options["--json"],
      api: () => productionBranches(api),
    })
  }

  fail(`Unknown branches command '${sub}'.`)
}

export async function preview(api: ApiClient, args: readonly string[]): Promise<void> {
  if (requestsHelp(args)) return writeText(GROUP_HELP.preview)

  const { positionals, options } = parseCommandArgs(
    args,
    { "--json": "boolean" },
    "preview",
    [0, 1]
  )
  return runPreview({
    ...(positionals[0] ? { name: positionals[0] } : {}),
    json: options["--json"],
    api: () => productionBranches(api),
    here: (name) => branchRunningHere(api.baseUrl, name),
  })
}

export interface BranchesCommandOptions {
  readonly action: "list" | "create" | "start" | "stop" | "refresh" | "delete"
  readonly name?: string
  readonly yes?: boolean
  readonly json?: boolean
  /** Production's branches, as the person signed in. */
  readonly api: () => Promise<BranchesApi>
  /** The project's folder, where the current git branch is read. */
  readonly cwd?: string
}

export async function runBranches(options: BranchesCommandOptions): Promise<void> {
  const api = await options.api()

  if (options.action === "list") return listBranches(api, options)

  const name = options.name ?? (await currentGitBranch(options.cwd ?? process.cwd()))
  if (options.action === "create") return createBranch(api, name, options)

  const branch = await findBranch(api, name)

  if (options.action === "start") return startBranch(api, branch, options)
  if (options.action === "stop") return stopBranch(api, branch, options)
  if (options.action === "refresh") return refreshBranch(api, branch, options)
  return deleteBranch(api, branch, options)
}

async function listBranches(api: BranchesApi, options: BranchesCommandOptions): Promise<void> {
  const listing = await api.list()

  const now = Date.parse(listing.now) || Date.now()
  const rows = await Promise.all(
    listing.branches.map(async (branch) => [
      branch.name,
      dataWords(branch, now),
      await stateWords(api, branch),
      branch.previewUrl ?? "—",
    ])
  )

  // Without a sandbox, branches still run on a computer: said under the list, not in its place.
  const sandbox =
    !listing.unavailable && listing.sandboxUnavailable
      ? style.dim(
          `\nProduction can't run a branch in a sandbox: it needs ${listing.sandboxUnavailable.message}. 'sixb dev --branch' runs one on your computer.`
        )
      : ""

  renderOutput(listing, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderTable({
        headers: ["Branch", "Production's data", "Runs", "Preview"],
        rows,
        emptyMessage: listing.unavailable
          ? `Production can't branch its data: it needs ${listing.unavailable.message}.`
          : "No branch next to production yet. Run 'sixb branches create' or 'sixb dev --branch' in a git branch to create one.",
      }) + sandbox,
  })
}

async function createBranch(
  api: BranchesApi,
  name: string,
  options: BranchesCommandOptions
): Promise<void> {
  const branch = await api.create(name)

  renderOutput(branch, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title:
          branch.data.state === "ready"
            ? `${name} is next to production`
            : `${name} gets a copy of production's data`,
        items: [{ label: "Production's data", value: dataWords(branch) }],
        note: "Run 'sixb dev --branch' to run it on this computer, or 'sixb branches start' to start its preview from the git branch you pushed.",
      }),
  })
}

async function startBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const started = await api.start(branch.name)

  renderOutput(started, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: `${branch.name}'s preview starts`,
        items: [{ label: "Preview", value: started.previewUrl ?? "once it has started" }],
        note:
          started.data.state === "failed"
            ? `Production's data couldn't be copied: ${started.data.error.replace(/\.?$/, ".")} It starts once a copy lands: 'sixb branches create ${branch.name}' asks for one.`
            : "It runs your pushed git branch, once its data is copied: 'sixb branches' follows it, 'sixb preview' opens it.",
      }),
  })
}

async function stopBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const stopped = await api.stop(branch.name)

  renderOutput(stopped, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: `${branch.name}'s preview stops`,
        items: [{ label: "Production's data", value: dataWords(stopped) }],
        note: "Its data stays: 'sixb branches start' runs it again, 'sixb dev --branch' on your computer.",
      }),
  })
}

async function refreshBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const since =
    branch.data.state === "ready"
      ? ` since it was branched (${age(Date.parse(branch.data.takenAt))})`
      : ""
  const holder = await holderWords(api, branch)
  const confirmed = await confirm({
    question: `Refresh ${style.bold(branch.name)} from production?`,
    lost: [
      `What the branch wrote${since} is discarded: its objects, its datasets and its schema in production's database.`,
      "It gets production's data again, as it is now.",
      ...(holder
        ? [`${holder}'s 'sixb dev --branch' stops; started again, it runs on the new data.`]
        : []),
    ],
    verb: "Refresh",
    yes: options.yes === true,
  })
  if (!confirmed) return

  const refreshed = await api.refresh(branch.name)
  renderOutput(refreshed, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: `${branch.name} gets production's data again`,
        items: [{ label: "Production's data", value: dataWords(refreshed) }],
        note:
          refreshed.wanted === "running"
            ? "Its preview restarts on the new data within minutes: 'sixb branches' follows it."
            : "Production copies it within minutes: 'sixb branches' follows it.",
      }),
  })
}

async function deleteBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const holder = await holderWords(api, branch)
  const confirmed = await confirm({
    question: `Delete ${style.bold(branch.name)} next to production?`,
    lost: [
      "Everything the branch holds is deleted: its data and what it wrote since (its schema in production's database, its datasets, its files) and its preview.",
      ...(holder ? [`${holder} stops.`] : []),
      "Your git branch and its commits stay: 'sixb branches create' or 'sixb dev --branch' creates it again, on production's data as it is then.",
    ],
    verb: "Delete",
    yes: options.yes === true,
  })
  if (!confirmed) return

  const deleted = await api.delete(branch.name)

  renderOutput(deleted, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: `${branch.name} is being deleted`,
        items: [{ label: "Branch", value: branch.name }],
        note: "Production drops its sandbox, its schema in production's database and its role within a minute.",
      }),
  })
}

export interface PreviewCommandOptions {
  readonly name?: string
  readonly json?: boolean
  readonly api: () => Promise<BranchesApi>
  readonly cwd?: string
  /** Opens the link; false when no browser could. */
  readonly open?: (url: string) => Promise<boolean>
  /** Where this computer's `sixb dev --branch` runs the branch, or null when it runs none. */
  readonly here?: (name: string) => Promise<BranchHere | null>
}

/**
 * Signs the developer into the branch, and opens it: through the `sixb dev --branch` that runs it
 * on this computer, else through production's handover, on its preview. A branch production does
 * not run in its sandbox is created if needed, started, and waited for: production copies its
 * data, then runs its pushed code. The link lets one browser in, once, within a minute: printed
 * only where no browser opens it.
 */
export async function runPreview(options: PreviewCommandOptions): Promise<void> {
  const name = options.name ?? (await currentGitBranch(options.cwd ?? process.cwd()))

  // This computer runs it: its `sixb dev --branch` signs the browser in, as production does for a
  // branch it runs. Its first link went once, within a minute; the session it made ends at 4 h.
  const here = await options.here?.(name)
  if (here) return openSignedIn(name, await signInHere(here), options)

  const api = await options.api()
  const listing = await api.list()
  const listed = listing.branches.find((candidate) => candidate.name === name)

  // Paused while a computer runs it: say whose, before production refuses.
  if (listed) await refuseAttached(api, listed)

  const serving = listed?.wanted === "running" && listed.state === "ready"
  // Without sandboxes, nothing would ever serve it: refused before production copies its data.
  if (!serving && listing.sandboxUnavailable) {
    throw new CliError(
      {
        code: "branch.unavailable",
        message: `Production can't run a branch's preview: it needs ${listing.sandboxUnavailable.message}.`,
        hint: "Run 'sixb dev --branch' to run it on this computer.",
      },
      EXIT_API
    )
  }

  const branch = serving && listed ? listed : await started(api, name, options.json === true)

  const { url } = await api.signIn(branch.name)
  return openSignedIn(branch.name, url, options)
}

/** Opens the link that signs a browser into `name`, or prints it where no browser opens it. */
async function openSignedIn(
  name: string,
  url: string,
  options: PreviewCommandOptions
): Promise<void> {
  const signedIn = { name, url }

  // Opened only for a person at a terminal: a program reads the link.
  const person =
    options.json !== true && process.stdout.isTTY === true && process.env.SIXB_OUTPUT !== "json"
  const opened =
    person && process.env.SIXB_CLI_NO_BROWSER !== "1" && (await (options.open ?? openUrl)(url))

  renderOutput(signedIn, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: opened
          ? `Opened ${name} in your browser, signed in`
          : `Open this link to sign into ${name}`,
        items: [{ label: "Preview", value: opened ? new URL(url).origin : url }],
        ...(opened
          ? {}
          : {
              note: "It signs one browser in, once, within a minute: run 'sixb preview' again for another.",
            }),
      }),
  })
}

/** Refuses a branch a computer runs: its preview is paused meanwhile. */
async function refuseAttached(api: BranchesApi, branch: BranchSummary): Promise<void> {
  const holder = branch.attachment
  if (!holder) return

  const yours = holder.userId === api.userId
  const whose = yours
    ? `your computer (${holder.machine})`
    : `${(await api.personName(holder.userId)) ?? "someone"}'s computer (${holder.machine})`

  throw new CliError(
    {
      code: "branch.attached",
      message: `${branch.name} runs on ${whose}: its preview is paused meanwhile.`,
      hint: yours
        ? "Open the app 'sixb dev --branch' serves there, or stop it and run this again."
        : "Run this again once they stop.",
    },
    EXIT_API
  )
}

/** How often `sixb preview` reads a starting branch again. */
const PREVIEW_POLL_MS = 3_000

/** How long `sixb preview` waits for a branch to start: a large copy can take longer. */
const PREVIEW_START_MS = 15 * 60_000

/**
 * Starts the branch in its sandbox, creating it when production has none by that name, and waits
 * until it serves. Production copies its data first: a few minutes for a large project.
 */
async function started(api: BranchesApi, name: string, json: boolean): Promise<BranchSummary> {
  // Created when there is none, and a copy that failed is taken again: a start alone never does.
  await api.create(name)
  let branch: BranchSummary | undefined = await api.start(name)

  if (!json) {
    const copying = branch.data.state !== "ready"
    process.stderr.write(
      `${style.dim(`Starting ${name}: ${copying ? "production copies its data, then runs" : "production runs"} your pushed code…`)}\n`
    )
  }

  const deadline = Date.now() + PREVIEW_START_MS
  for (;;) {
    if (!branch || branch.wanted === "deleted") {
      throw new CliError(
        { code: "not_found", message: `${name} was deleted as it started.` },
        EXIT_API
      )
    }
    await refuseAttached(api, branch)

    if (branch.wanted === "running" && branch.state === "ready") return branch
    if (branch.data.state === "failed") {
      throw new CliError(
        {
          code: "branch.failed",
          message: `Production could not branch ${name}'s data: ${branch.data.error}`,
          hint: "Run 'sixb preview' again to try once more.",
        },
        EXIT_API
      )
    }
    if (branch.state === "failed" || branch.wanted === "stopped") {
      throw new CliError(
        {
          code: "branch.failed",
          message: `${name} could not start${branch.error ? `: ${branch.error.message}` : "."}`,
          hint: "Run 'sixb branches' to see how it stands, then 'sixb preview' again.",
        },
        EXIT_API
      )
    }
    if (Date.now() >= deadline) {
      throw new CliError(
        {
          code: "timeout",
          message: `${name} is still starting: production is ${branch.data.state === "copying" ? "branching its data" : "starting its code"}.`,
          hint: "Run 'sixb preview' again in a few minutes.",
        },
        EXIT_API
      )
    }

    await new Promise((resolve) => setTimeout(resolve, PREVIEW_POLL_MS))
    branch = (await api.list()).branches.find((candidate) => candidate.name === name)
  }
}

/** The branch production runs under `name`, or why there is none. */
async function findBranch(api: BranchesApi, name: string): Promise<BranchSummary> {
  const branch = (await api.list()).branches.find((candidate) => candidate.name === name)
  if (branch) return branch

  throw new CliError(
    {
      code: "not_found",
      message: `There is no branch '${name}' next to production.`,
      hint: `Run 'sixb branches create ${name}' to create it, or 'sixb branches' to list them.`,
    },
    EXIT_API
  )
}

/** Its copy of production's data, in plain words. */
function dataWords(branch: BranchSummary, now = Date.now()): string {
  switch (branch.data.state) {
    case "ready":
      return `from ${age(Date.parse(branch.data.takenAt), now)}`
    case "copying":
      return "Copying"
    default:
      return "Copy failed"
  }
}

/** Where a branch runs, in plain words. */
async function stateWords(api: BranchesApi, branch: BranchSummary): Promise<string> {
  const holder = branch.attachment
  if (holder) {
    if (holder.userId === api.userId) return "On your computer"

    // A name production won't give (the member directory takes its own grant): the machine's.
    const person = await api.personName(holder.userId)
    return person ? `On ${person}'s computer` : `On ${holder.machine}`
  }

  if (branch.wanted === "deleted") return "Deleting"
  // A sandbox that failed stops with its failure: it says so until someone starts it again.
  if (branch.state === "failed") return "Needs attention"
  if (branch.wanted === "stopped") return "Not running"
  if (branch.state === "ready") return "Running"
  if (branch.data.state === "copying") return "Waiting for its data"
  // Started, with no data to run: it starts once a copy someone asks for lands.
  return branch.data.state === "failed" ? "Needs attention" : "Starting"
}

/** Who runs the branch on their computer, as a refresh or a delete names them, or null. */
async function holderWords(api: BranchesApi, branch: BranchSummary): Promise<string | null> {
  const holder = branch.attachment
  if (!holder) return null
  if (holder.userId === api.userId) return `Your run on ${holder.machine}`

  return `${(await api.personName(holder.userId)) ?? "Someone"}'s run on ${holder.machine}`
}

/**
 * Asks before something is lost, saying what. Without a terminal there is nobody to ask: only
 * `--yes` goes ahead.
 */
async function confirm(input: {
  readonly question: string
  readonly lost: readonly string[]
  readonly verb: string
  readonly yes: boolean
}): Promise<boolean> {
  if (input.yes) return true
  if (!process.stdin.isTTY) {
    fail(
      `${input.verb} needs a yes, and nobody is here to say it.`,
      "confirmation_required",
      "Pass --yes to go ahead without being asked."
    )
  }

  const say = (line: string) => process.stderr.write(`${line}\n`)
  say(input.question)
  for (const line of input.lost) say(style.dim(`  ${line}`))

  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  const answer = await prompt.question(`${input.verb}? [y/N] `).finally(() => prompt.close())
  const confirmed = /^y(es)?$/i.test(answer.trim())
  if (!confirmed) say(style.dim("Nothing changed."))
  return confirmed
}

/** Opens a URL in the default browser: whether something opened it. */
function openUrl(url: string): Promise<boolean> {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]

  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" })
    child.once("error", () => resolve(false))
    child.once("exit", (code) => resolve(code === 0))
  })
}
