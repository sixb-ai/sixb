import { createHash } from "node:crypto"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { type ProfileStoreOptions, resolveConfigPath } from "./profiles"
import { normalizeApiUrl } from "./session"

// Which branches this computer runs, as `sixb dev --branch` says while it holds one: `sixb use`
// sends that branch's commands to the local runtime then, with the branch CLI token the
// supervisor signed its person in for, through the runtime's handover. A file per branch beside the profiles, its owner's alone, gone when
// `sixb dev --branch` stops; one a crash left behind names a process that no longer runs, or a
// local API that runs no such branch.

/** Where this computer's `sixb dev --branch` serves a branch. */
export interface BranchHere {
  readonly branch: string
  /** Production's API, which the branch is of. */
  readonly productionApiUrl: string
  /** The local runtime's API origin. */
  readonly apiOrigin: string
  /** The `sixb dev --branch` supervisor that holds the branch. */
  readonly pid: number
  /** A branch CLI token of the local runtime's, once the supervisor signed its person in. */
  readonly token?: { readonly value: string; readonly expiresAt: string }
  /**
   * Where the supervisor hands out a link that signs a browser into the branch, as its person,
   * to whoever holds `secret`: `sixb preview` asks it, as production's Console asks production.
   */
  readonly signIn?: { readonly url: string; readonly secret: string }
}

/** The header the supervisor's sign-in takes its secret in. */
export const HERE_SIGN_IN_SECRET_HEADER = "x-sixb-here-secret"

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
