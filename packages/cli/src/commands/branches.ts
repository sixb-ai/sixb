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

  if (sub === "delete") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--yes": "boolean", "--json": "boolean" },
      "branches delete",
      [0, 1]
    )
    return runBranches({
      action: "delete",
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
  readonly action: "list" | "delete"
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
  return deleteBranch(api, await findBranch(api, name), options)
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
          sizeWords(copy.sizeBytes),
          isPreview ? previewWords(branch) : runtimeWords(copy),
          (isPreview && branch.previewUrl) || "—",
        ]
      })
    )
  )

  renderOutput(listing, {
    ...(options.json ? { json: true } : {}),
    renderText: () =>
      renderTable({
        headers: ["Branch", "Copy", "Production's data", "Size", "Runs", "Address"],
        rows,
        emptyMessage: listing.unavailable
          ? `Production can't branch its data: it needs ${listing.unavailable.message}.`
          : "No branch next to production yet. In a git branch, run 'sixb dev --branch' to work on a copy of its data, or 'sixb deploy --preview <branch>' to deploy a preview on one.",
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
      "Every copy of production on it goes, with what was written there: its objects, its datasets and its files.",
      ...(branch.deployment
        ? [
            `Its deployed preview stops working: 'sixb deploy --destroy-preview ${branch.name}' takes it down.`,
          ]
        : []),
      ...stopping.map((run) => `${run} stops.`),
      `Your git branch and its commits stay: 'sixb dev --branch ${branch.name}' copies production again, as it is then.`,
    ],
    verb: "Delete",
    yes: options.yes === true,
  })
  if (!confirmed) return

  await api.delete(branch.name)

  renderOutput(
    { name: branch.name, deleted: true },
    {
      ...(options.json ? { json: true } : {}),
      renderText: () =>
        renderKeyValues({
          title: `${branch.name} is being deleted`,
          items: [{ label: "Branch", value: branch.name }],
          note: "Production drops its copies within a minute or two.",
        }),
    }
  )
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
 * Signs the developer into the branch's deployed preview through production's handover, and opens
 * it. With `local`, the `sixb dev --branch` that runs the branch on this computer signs the browser
 * in instead: its first link went once, and the session it made ends at 4 h. A link lets one browser
 * in, once, within a minute: printed only where no browser opens it.
 */
export async function runPreview(options: PreviewCommandOptions): Promise<void> {
  const name = options.name ?? (await currentGitBranch(options.cwd ?? process.cwd()))
  if (options.local) return openLocal(name, options)

  const api = await options.api()
  const { branches } = await api.list()
  if (!branches.find((branch) => branch.name === name)?.previewUrl) {
    throw new CliError(
      {
        code: "not_found",
        message: `${name} has no preview.`,
        hint: `Run 'sixb deploy --preview ${name}' to deploy one, or 'sixb dev --branch ${name}' to run it on this computer.`,
      },
      EXIT_API
    )
  }

  const { url } = await api.signIn(name)
  return openSignedIn(name, url, options)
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

/** The branch next to production under `name`, or why there is none. */
async function findBranch(api: BranchesApi, name: string): Promise<BranchSummary> {
  const branch = (await api.list()).branches.find((candidate) => candidate.name === name)
  if (branch) return branch

  throw new CliError(
    {
      code: "not_found",
      message: `There is no branch '${name}' next to production.`,
      hint: "Run 'sixb branches' to list them.",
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
function dataWords(copy: CopySummary, now: number): string {
  switch (copy.data.state) {
    case "ready":
      return `from ${age(Date.parse(copy.data.takenAt), now)}`
    case "copying":
      return "Copying"
    case "failed":
      return "Copy failed"
    case "deleting":
      return "Deleting"
  }
}

/** What a copy adds to production's database. */
function sizeWords(bytes: number | null): string {
  if (bytes === null) return "—"

  const units = ["MB", "GB", "TB"]
  let size = bytes / 1024 ** 2
  while (size >= 1024 && units.length > 1) {
    size /= 1024
    units.shift()
  }
  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[0]}`
}

/** Where a person's or an agent's copy runs, in plain words. */
function runtimeWords(copy: CopySummary): string {
  return copy.runtime ? `On ${copy.runtime.machine}` : "Not running"
}

/** What a branch's preview runs, in plain words. */
function previewWords({ deployment, remoteCommit }: BranchSummary): string {
  if (!deployment) return "Not deployed"

  const behind = remoteCommit !== null && remoteCommit !== deployment.commit
  return `${deployment.commit.slice(0, 7)}${behind ? ", not the last push" : ""}`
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
