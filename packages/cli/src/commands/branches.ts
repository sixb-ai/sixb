import { spawn } from "node:child_process"
import { createInterface } from "node:readline/promises"
import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import { type BranchHere, branchRunningHere, signInHere } from "../branch-here"
import {
  age,
  type BranchesApi,
  type BranchSummary,
  type CopySummary,
  previewCopy,
  productionBranches,
} from "../branches"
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
    { "--local": "boolean", "--json": "boolean" },
    "preview",
    [0, 1]
  )
  return runPreview({
    ...(positionals[0] ? { name: positionals[0] } : {}),
    local: options["--local"],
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
    listing.branches.flatMap((branch) =>
      branch.copies.map(async (copy) => {
        const isPreview = copy.holder.kind === "preview"
        return [
          branch.name,
          await holderWords(api, copy),
          dataWords(copy, now),
          isPreview ? previewWords(branch) : runtimeWords(copy),
          (isPreview && branch.previewUrl) || "—",
        ]
      })
    )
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
        headers: ["Branch", "Copy", "Production's data", "Runs", "Address"],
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
  const copy = previewCopy(branch)

  renderOutput(branch, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title:
          copy?.data.state === "ready"
            ? `${name} has a preview next to production`
            : `${name}'s preview gets a copy of production's data`,
        items: [{ label: "Production's data", value: dataWords(copy) }],
        note: "Run 'sixb branches start' to start it from the git branch you pushed. 'sixb dev --branch' runs your code on a copy of your own.",
      }),
  })
}

async function startBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const started = await api.start(branch.name)
  const copying = previewCopy(started)?.data.state !== "ready"

  renderOutput(started, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderKeyValues({
        title: `${branch.name}'s preview starts`,
        items: [{ label: "Preview", value: started.previewUrl ?? "once it has started" }],
        note: `It runs your pushed git branch${copying ? ", once production's data is copied" : ""}: 'sixb branches' follows it, 'sixb preview' opens it.`,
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
        items: [{ label: "Production's data", value: dataWords(previewCopy(stopped)) }],
        note: "Its data stays: 'sixb branches start' runs it again.",
      }),
  })
}

async function refreshBranch(
  api: BranchesApi,
  branch: BranchSummary,
  options: BranchesCommandOptions
): Promise<void> {
  const copy = previewCopy(branch)
  const since =
    copy?.data.state === "ready"
      ? ` since it was copied (${age(Date.parse(copy.data.takenAt))})`
      : ""
  const confirmed = await confirm({
    question: `Refresh ${style.bold(branch.name)}'s preview from production?`,
    lost: [
      `What the preview wrote${since} is discarded: its objects, its datasets and its files.`,
      `It gets production's data again, as it is now. Nobody else's copy changes: 'sixb dev --branch ${branch.name} --refresh' refreshes yours.`,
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
        title: `${branch.name}'s preview gets production's data again`,
        items: [{ label: "Production's data", value: dataWords(previewCopy(refreshed)) }],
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
  const running = branch.copies.filter((copy) => copy.runtime && copy.holder.kind !== "preview")
  const stopping = await Promise.all(running.map((copy) => runWords(api, copy)))
  const confirmed = await confirm({
    question: `Delete ${style.bold(branch.name)} next to production?`,
    lost: [
      "Its preview is deleted, and every copy of production on it, with what was written there: its objects, its datasets and its files.",
      ...stopping.map((run) => `${run} stops.`),
      `Your git branch and its commits stay: 'sixb branches create ${branch.name}' or 'sixb dev --branch ${branch.name}' creates it again, on production's data as it is then.`,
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
        note: "Production drops its sandbox and its copies within a minute.",
      }),
  })
}

export interface PreviewCommandOptions {
  readonly name?: string
  /** The branch as `sixb dev --branch` runs it on this computer, instead of its preview. */
  readonly local?: boolean
  readonly json?: boolean
  readonly api: () => Promise<BranchesApi>
  readonly cwd?: string
  /** Opens the link; false when no browser could. */
  readonly open?: (url: string) => Promise<boolean>
  /** Where this computer's `sixb dev --branch` runs the branch, or null when it runs none. */
  readonly here?: (name: string) => Promise<BranchHere | null>
}

/**
 * Signs the developer into the branch's preview through production's handover, and opens it. A
 * preview that does not run is created if needed, started, and waited for: production copies its
 * data, then runs its pushed code. With `local`, the `sixb dev --branch` that runs the branch on
 * this computer signs the browser in instead: its first link went once, and the session it made
 * ends at 4 h. A link lets one browser in, once, within a minute: printed only where no browser
 * opens it.
 */
export async function runPreview(options: PreviewCommandOptions): Promise<void> {
  const name = options.name ?? (await currentGitBranch(options.cwd ?? process.cwd()))
  if (options.local) return openLocal(name, options)

  const api = await options.api()
  const listing = await api.list()
  const listed = listing.branches.find((candidate) => candidate.name === name)

  const serving = listed?.wanted === "running" && listed.state === "ready"
  // Without sandboxes, nothing would ever serve it: refused before production copies its data.
  if (!serving && listing.sandboxUnavailable) {
    throw new CliError(
      {
        code: "branch.unavailable",
        message: `Production can't run a branch's preview: it needs ${listing.sandboxUnavailable.message}.`,
        hint: `Run 'sixb dev --branch ${name}' to run it on this computer.`,
      },
      EXIT_API
    )
  }

  const branch = serving && listed ? listed : await started(api, name, options.json === true)

  const { url } = await api.signIn(branch.name)
  return openSignedIn(branch.name, url, options)
}

async function openLocal(name: string, options: PreviewCommandOptions): Promise<void> {
  const here = await options.here?.(name)
  if (here) return openSignedIn(name, await signInHere(here), options)

  throw new CliError(
    {
      code: "branch.here",
      message: `${name} doesn't run on this computer.`,
      hint: `Run 'sixb dev --branch ${name}' to run it here, or 'sixb preview ${name}' to open its preview.`,
    },
    EXIT_API
  )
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
              note: `It signs one browser in, once, within a minute: run 'sixb preview ${name}${options.local ? " --local" : ""}' again for another.`,
            }),
      }),
  })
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
  // A start takes a branch there is: it is created when there is none.
  await api.create(name)
  let branch: BranchSummary | undefined = await api.start(name)

  if (!json) {
    const copying = previewCopy(branch)?.data.state !== "ready"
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
    if (branch.wanted === "running" && branch.state === "ready") return branch
    const data = previewCopy(branch)?.data
    if (data?.state === "failed") {
      throw new CliError(
        {
          code: "branch.failed",
          message: `Production could not copy its data for ${name}: ${data.error}`,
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
          message: `${name} is still starting: production is ${data?.state === "copying" ? "copying its data" : "starting its code"}.`,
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

/** Whose a copy is, in plain words. */
async function holderWords(api: BranchesApi, copy: CopySummary): Promise<string> {
  if (copy.holder.kind === "preview") return "Preview"

  const theirs =
    copy.requestedBy.id === api.userId ? null : await personWords(api, copy.requestedBy.id)
  if (copy.holder.kind === "agent") return theirs ? `${theirs}'s agent` : "Your agent"
  return theirs ?? "Yours"
}

/** A person's name, or that it is someone's: the member directory takes its own grant. */
async function personWords(api: BranchesApi, userId: string): Promise<string> {
  return (await api.personName(userId)) ?? "Someone"
}

/** A copy's data, in plain words. */
function dataWords(copy: CopySummary | null, now = Date.now()): string {
  switch (copy?.data.state) {
    case "ready":
      return `from ${age(Date.parse(copy.data.takenAt), now)}`
    case "copying":
      return "Copying"
    case "failed":
      return "Copy failed"
    case "deleting":
      return "Deleting"
    default:
      return "None"
  }
}

/** Where a person's or an agent's copy runs, in plain words. */
function runtimeWords(copy: CopySummary): string {
  return copy.runtime ? `On ${copy.runtime.machine}` : "Not running"
}

/** How a branch's preview stands, in plain words. */
function previewWords(branch: BranchSummary): string {
  if (branch.wanted === "deleted") return "Deleting"
  // A sandbox that failed stops with its failure: it says so until someone starts it again.
  if (branch.state === "failed") return "Needs attention"
  if (branch.wanted === "stopped") return "Not running"
  if (branch.state === "ready") return "Running"

  // Started, with no data to run: it starts once a copy someone asks for lands.
  const data = previewCopy(branch)?.data.state
  if (data === "copying") return "Waiting for its data"
  return data === "failed" ? "Needs attention" : "Starting"
}

/** A run a delete stops, as it names it. */
async function runWords(api: BranchesApi, copy: CopySummary): Promise<string> {
  const machine = copy.runtime?.machine
  if (copy.runtime?.userId === api.userId) return `Your run on ${machine}`

  return `${await personWords(api, copy.requestedBy.id)}'s run on ${machine}`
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
