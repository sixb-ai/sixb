import { createHash } from "node:crypto"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CliError, EXIT_API } from "./output"
import { type ProfileStoreOptions, resolveConfigPath } from "./profiles"
import { normalizeApiUrl } from "./session"

// Which branches this computer runs, as `sixb dev --branch` says while it runs one: `sixb use`
// sends that branch's commands to the local runtime then, with the branch CLI token the supervisor
// signed its person in for, through the runtime's handover. A file per branch beside the profiles,
// its owner's alone, gone when `sixb dev --branch` stops; one a crash left behind names a process
// that no longer runs, or a local API that runs no such branch.

/** How long the local API has to say which branch it runs. */
const PROBE_TIMEOUT_MS = 2_000

/** Where this computer's `sixb dev --branch` serves a branch. */
export interface BranchHere {
  readonly branch: string
  /** Production's API, which the branch is of. */
  readonly productionApiUrl: string
  /** The local runtime's API origin. */
  readonly apiOrigin: string
  /** The `sixb dev --branch` supervisor that runs the branch. */
  readonly pid: number
  /** A branch CLI token of the local runtime's, once the supervisor signed its person in. */
  readonly token?: { readonly value: string; readonly expiresAt: string }
  /**
   * Where the supervisor hands out a link that signs a browser into the branch, as its person,
   * to whoever holds `secret`: `sixb preview --local` asks it, as production's Console asks production.
   */
  readonly signIn?: { readonly url: string; readonly secret: string }
}

/** The header the supervisor's sign-in takes its secret in. */
export const HERE_SIGN_IN_SECRET_HEADER = "x-sixb-here-secret"

/** How long the supervisor has to hand out a sign-in link. */
const SIGN_IN_TIMEOUT_MS = 15_000

/**
 * Says this computer runs `branch` of production at `apiOrigin`, until the returned function
 * takes it back. Said again, with the token the supervisor got, it replaces what was said.
 */
export async function markBranchHere(
  input: Omit<BranchHere, "pid">,
  options: ProfileStoreOptions = {}
): Promise<() => Promise<void>> {
  const path = hereFile(input.productionApiUrl, input.branch, options)
  const directory = dirname(path)
  const here: BranchHere = {
    ...input,
    productionApiUrl: normalizeApiUrl(input.productionApiUrl),
    pid: process.pid,
  }

  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  await writeFile(path, `${JSON.stringify(here)}\n`, { mode: 0o600 })
  await chmod(path, 0o600)

  return async () => {
    // Another `sixb dev --branch` may have taken the branch over here since: its file stays.
    const current = await readHere(path)
    if (current?.pid === process.pid) await rm(path, { force: true })
  }
}

/** The local runtime this computer runs `branch` of production on, or null when it runs none. */
export async function branchRunningHere(
  productionApiUrl: string,
  branch: string,
  options: ProfileStoreOptions = {}
): Promise<BranchHere | null> {
  const here = await readHere(hereFile(productionApiUrl, branch, options))
  if (!here || here.branch !== branch) return null
  if (here.productionApiUrl !== normalizeApiUrl(productionApiUrl)) return null
  if (!isRunning(here.pid)) return null

  // A number the system gave another process since a crash: what answers there must be the
  // branch. One that doesn't answer yet is still starting.
  const serving = await servedBranch(here)
  return serving === undefined || serving === branch ? here : null
}

/**
 * The process of the `sixb dev --branch` that runs `branch` on this computer, or null when none does.
 * Its own sign-in answers for as long as it runs: the number a crash left behind may be another
 * process's by now.
 */
export async function branchRunnerHere(
  productionApiUrl: string,
  branch: string,
  options: ProfileStoreOptions = {}
): Promise<number | null> {
  const here = await readHere(hereFile(productionApiUrl, branch, options))
  if (!here?.signIn || !isRunning(here.pid)) return null

  const answers = await fetch(here.signIn.url, {
    redirect: "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  }).then(
    () => true,
    () => false
  )
  return answers ? here.pid : null
}

/**
 * The branch the local API says it runs, null for none, or undefined when it doesn't answer or
 * doesn't say: it tells only who signed in, and `sixb dev --branch` signs `sixb use` in once it
 * serves.
 */
async function servedBranch(here: BranchHere): Promise<string | null | undefined> {
  const response = await fetch(new URL("/api/project", here.apiOrigin), {
    ...(here.token ? { headers: { authorization: `Bearer ${here.token.value}` } } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  }).catch(() => null)
  if (!response || response.status === 401) return undefined

  const project = (await response.json().catch(() => null)) as {
    branch?: { name?: unknown }
  } | null
  const name = project?.branch?.name
  return typeof name === "string" ? name : null
}

/**
 * A one-time link, from the `sixb dev --branch` that runs the branch here, that signs a browser
 * into it as the person who runs it: good once, within a minute.
 */
export async function signInHere(here: BranchHere): Promise<string> {
  if (!here.signIn) {
    throw new CliError(
      {
        code: "branch.here",
        message: `The 'sixb dev --branch' running ${here.branch} here hands out no sign-in link.`,
        hint: "Stop it and run 'sixb dev --branch' again: it opens the branch signed in.",
      },
      EXIT_API
    )
  }

  const response = await fetch(here.signIn.url, {
    method: "POST",
    headers: { [HERE_SIGN_IN_SECRET_HEADER]: here.signIn.secret },
    redirect: "error",
    signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
  }).catch(() => null)
  const answer = (await response?.json().catch(() => null)) as {
    url?: unknown
    error?: unknown
  } | null
  if (response?.ok && typeof answer?.url === "string") return answer.url

  throw new CliError(
    {
      code: "branch.here",
      message: `The 'sixb dev --branch' running ${here.branch} here did not sign you in${typeof answer?.error === "string" ? `: ${answer.error}` : "."}`,
      hint: "Run 'sixb preview --local' again once the branch serves.",
    },
    EXIT_API
  )
}

function hereFile(productionApiUrl: string, branch: string, options: ProfileStoreOptions): string {
  const key = createHash("sha256")
    .update(`${normalizeApiUrl(productionApiUrl)}\n${branch}`)
    .digest("hex")
    .slice(0, 32)
  return join(dirname(resolveConfigPath(options)), "branches-here", `${key}.json`)
}

async function readHere(path: string): Promise<BranchHere | null> {
  const text = await readFile(path, "utf8").catch(() => null)
  if (text === null) return null

  try {
    const value = JSON.parse(text) as Partial<BranchHere>
    const valid =
      typeof value.branch === "string" &&
      typeof value.productionApiUrl === "string" &&
      typeof value.apiOrigin === "string" &&
      URL.canParse(value.apiOrigin) &&
      Number.isInteger(value.pid) &&
      (value.token === undefined ||
        (typeof value.token?.value === "string" && typeof value.token?.expiresAt === "string")) &&
      (value.signIn === undefined ||
        (typeof value.signIn?.url === "string" &&
          URL.canParse(value.signIn.url) &&
          typeof value.signIn?.secret === "string"))
    return valid ? (value as BranchHere) : null
  } catch {
    return null
  }
}

/**
 * Whether a process of this person's runs: signal 0 checks without sending anything. Someone
 * else's process (`EPERM`) reused the number, and is no `sixb dev` of theirs.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
