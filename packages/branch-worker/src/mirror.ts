import { tmpdir } from "node:os"
import type { ProjectSource, SandboxRequestCredential, SixbHostView } from "@sixb/core"
import {
  dropBranch,
  inBranchTransaction,
  sourceGitUrl,
  writeBranch,
} from "@sixb/core/internal/branches"
import type { SandboxSourceCredentials } from "@sixb/core/sandboxes"
import type { HostedBranchStorage } from "@sixb/core/storage"

/** How long one `git ls-remote` may take before the check gives up until the next one. */
const GIT_TIMEOUT_MS = 2 * 60_000
/** A source credential is replaced this long before it expires. */
const CREDENTIALS_MARGIN_MS = 5 * 60_000

/**
 * What the project's remote holds, read for every branch at once. A new commit reaches the row's
 * `remoteCommit`, which tells a preview that is behind. A branch whose remote branch is gone ends,
 * once the remote had it, and its copies go. One the remote never had stays as it is: people run a
 * branch on their computers before they push it. A merge ends nothing by itself: the branch ends
 * when its remote branch is deleted, as a merged one usually is, or once its copies are unused.
 *
 * Only `git ls-remote`: nothing is fetched on production's host.
 */
export class BranchMirror {
  private readonly url: string
  private credentials: SandboxSourceCredentials | undefined
  /** Why the last read failed, said once. */
  private failure: string | null = null

  constructor(
    private readonly host: SixbHostView,
    private readonly source: ProjectSource,
    private readonly branches: HostedBranchStorage
  ) {
    this.url = sourceGitUrl(source)
  }

  /**
   * Reads the remote's heads, and writes what they say of each branch to its row. A read that fails
   * changes nothing, and is said once for as long as it fails the same way.
   */
  async check(signal: AbortSignal): Promise<void> {
    try {
      await this.read(signal)
      this.failure = null
    } catch (error) {
      // A stopping worker kills its git: nothing went wrong.
      if (signal.aborted) return

      const failure = this.explain(error)
      if (failure !== this.failure) console.error(`[SixbBranchWorker] ${failure}`)
      this.failure = failure
    }
  }

  private async read(signal: AbortSignal): Promise<void> {
    const rows = await this.branches.list({ projectId: this.host.id })
    if (rows.length === 0) return

    const remoteUrl = this.url
    const heads = await this.remoteHeads(signal)
    for (const row of rows) {
      const head = heads.get(row.name)
      // A row moved on meanwhile is told at the next read.
      if (head && (head !== row.remoteCommit || remoteUrl !== row.remoteUrl)) {
        await writeBranch(this.branches, row, { remoteCommit: head, remoteUrl })
      }
      // Gone from the remote, which had it: so is the branch, and all of its copies. A project moved
      // to another repository deletes nothing before its branches are pushed there.
      if (!head && row.remoteCommit !== null && row.remoteUrl === remoteUrl) {
        await inBranchTransaction(this.host, (tx, branches) => dropBranch(tx, branches, row))
      }
    }
  }

  /** Why the read failed, in git's words or the `auth`'s, and what a private one needs. */
  private explain(error: unknown): string {
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/^\[\w+\] /, "")
      .replace(/\.$/, "")
    const http = isHttp(this.url)
    const needs = `${http ? "" : "an HTTPS URL and "}\`source.auth\`, such as \`githubApp(...)\``
    const hint = this.source.auth && http ? "" : ` A private repository needs ${needs}.`
    return `Could not read the branches of ${this.url}, so none ends with its remote branch: ${reason}.${hint}`
  }

  /** Lets the source credential go. */
  async close(): Promise<void> {
    await this.credentials?.revoke().catch(() => {})
    this.credentials = undefined
  }

  /** The remote's heads: each branch's commit, by name. */
  private async remoteHeads(signal: AbortSignal): Promise<ReadonlyMap<string, string>> {
    const credentials = await this.authorize(signal)
    let result: string
    try {
      const env = credentials ? gitCredentialEnv(this.url, credentials.requests) : {}
      result = await git(["ls-remote", "--", this.url, "refs/heads/*"], { env, signal })
    } catch (error) {
      // The remote may have refused the credential before its expiry: the next check asks again.
      await this.close()
      throw error
    }

    const heads = new Map<string, string>()
    for (const line of result.split("\n")) {
      const head = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line)
      if (head?.[1] && head[2]) heads.set(head[2], head[1])
    }
    return heads
  }

  /** Read access from the source's `auth`, kept until it nears its expiry. Null without one. */
  private async authorize(signal: AbortSignal): Promise<SandboxSourceCredentials | null> {
    const { auth } = this.source
    if (!auth) return null

    const current = this.credentials
    if (current && current.expiresAt.getTime() - Date.now() > CREDENTIALS_MARGIN_MS) return current

    this.credentials = await auth.authorize({
      source: { type: "git", url: this.url, access: "read" },
      signal,
    })
    await current?.revoke().catch(() => {})
    return this.credentials
  }
}

/**
 * The credential for the repository at `url`, as git's `http.<origin>/.extraHeader`. It goes through
 * git's environment, never its arguments, which other users of the host can read.
 *
 * One alone: git adds the header to every request it makes, and a source's `auth` lists the
 * requests of one repository apart. GitHub refuses a request with two `Authorization` headers.
 *
 * Nothing for a remote read without HTTP, such as a path on this machine.
 */
export function gitCredentialEnv(
  url: string,
  credentials: readonly SandboxRequestCredential[]
): Record<string, string> {
  if (!isHttp(url)) return {}

  // As git asks it: the URL may name a user, a default port, or its host in capitals.
  const { origin, pathname } = new URL(url)
  const refs = `${pathname.replace(/\/+$/, "")}/info/refs`
  const credential = credentials.find(
    ({ origin: covered, path, method }) =>
      covered === origin &&
      (typeof path === "string" ? path === refs : refs.startsWith(path.prefix)) &&
      (typeof method === "string" ? method === "GET" : method.includes("GET"))
  )
  if (!credential) {
    throw new Error(
      `[SixbBranchWorker] \`source.auth\` gave no credential for GET ${origin}${refs}.`
    )
  }

  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${credential.origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: ${credential.headers.Authorization}`,
  }
}

function isHttp(url: string): boolean {
  return /^https?:/i.test(url)
}

/** One git command, with a bound, its output. */
async function git(
  args: readonly string[],
  options: { readonly env: Record<string, string>; readonly signal: AbortSignal }
): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd: tmpdir(),
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const kill = () => child.kill("SIGKILL")
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, GIT_TIMEOUT_MS)
  options.signal.addEventListener("abort", kill, { once: true })

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (timedOut) {
      throw new Error(
        `[SixbBranchWorker] git ${args[0]} took longer than ${GIT_TIMEOUT_MS / 1_000} s.`
      )
    }
    if (exitCode !== 0) {
      throw new Error(`[SixbBranchWorker] git ${args[0]} failed: ${stderr.trim()}`)
    }
    return stdout
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener("abort", kill)
  }
}
