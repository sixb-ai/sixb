import { tmpdir } from "node:os"
import type { AuthorizablePrincipal, SandboxRequestCredential, SixbHostView } from "@sixb/core"
import {
  dropBranch,
  inBranchTransaction,
  sourceGitUrl,
  writeBranch,
} from "@sixb/core/internal/branches"
import type { SandboxSourceCredentials } from "@sixb/core/sandboxes"
import type { HostedBranchRecord, HostedBranchStorage } from "@sixb/core/storage"
import { authorizeSourceRead } from "./source-auth"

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
  private credentials: SandboxSourceCredentials | undefined
  /** Who the current credential reads as. */
  private readsAs: string | undefined
  /** Why the last read failed, said once. */
  private failure: string | null = null

  constructor(
    private readonly host: SixbHostView,
    private readonly branches: HostedBranchStorage
  ) {}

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

    const remoteUrl = this.url()
    const heads = await this.headsFor(rows, signal)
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

  /** Why the read failed, in git's or the source auth's words, and what a private one needs. */
  private explain(error: unknown): string {
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/^\[\w+\] /, "")
      .replace(/\.$/, "")
    const hint = this.host.sandboxDefinition?.auth
      ? ""
      : " A private repository needs the sandbox factory's `auth`, such as `githubApp(...)`."
    return `Could not read the branches of ${this.url()}, so none ends with its remote branch: ${reason}.${hint}`
  }

  /** Lets the source credential go. */
  async close(): Promise<void> {
    await this.credentials?.revoke().catch(() => {})
    this.credentials = undefined
  }

  /**
   * The remote's heads, read as the first of the branches' creators who can: one may have left, or
   * never connected their account.
   */
  private async headsFor(
    rows: readonly HostedBranchRecord[],
    signal: AbortSignal
  ): Promise<ReadonlyMap<string, string>> {
    const readers = readersOf(rows, this.readsAs)
    // Without the source's own authentication, everyone reads alike.
    if (!this.host.sandboxDefinition?.auth) readers.splice(1)

    const failures: unknown[] = []
    for (const reader of readers) {
      try {
        return await this.remoteHeads(signal, reader)
      } catch (error) {
        // Slow for one is slow for all.
        if (signal.aborted || error instanceof GitTimeoutError) throw error
        failures.push(error)
      }
    }
    throw failures[0]
  }

  /** The remote's heads: each branch's commit, by name. */
  private async remoteHeads(
    signal: AbortSignal,
    reader: AuthorizablePrincipal
  ): Promise<ReadonlyMap<string, string>> {
    const env = gitCredentialEnv((await this.authorize(signal, reader))?.requests ?? [])
    const result = await git(["ls-remote", "--", this.url(), "refs/heads/*"], {
      env,
      signal,
    })

    const heads = new Map<string, string>()
    for (const line of result.split("\n")) {
      const head = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/.exec(line)
      if (head?.[1] && head[2]) heads.set(head[2], head[1])
    }
    return heads
  }

  /**
   * Read access from the project's source authentication, as `reader`, kept until it nears its
   * expiry. An OAuth source reading as each person (`githubOAuth`) has no project-wide reader, so
   * the remote is read as someone who created a branch.
   */
  private async authorize(
    signal: AbortSignal,
    reader: AuthorizablePrincipal
  ): Promise<SandboxSourceCredentials | null> {
    const current = this.credentials
    const fresh = current && current.expiresAt.getTime() - Date.now() > CREDENTIALS_MARGIN_MS
    if (fresh && this.readsAs === reader.id) return current

    this.credentials =
      (await authorizeSourceRead(this.host, {
        signal,
        requestedBy: reader,
      })) ?? undefined
    this.readsAs = reader.id
    await current?.revoke().catch(() => {})
    return this.credentials ?? null
  }

  private url(): string {
    if (!this.host.source) throw new Error("[SixbBranchWorker] The project names no repository.")
    return sourceGitUrl(this.host.source)
  }
}

/**
 * Whom to read the remote as, in order: who last could, then people, then service accounts, which
 * connect no account of their own.
 */
function readersOf(
  rows: readonly HostedBranchRecord[],
  last: string | undefined
): AuthorizablePrincipal[] {
  const readers = new Map(rows.map(({ createdBy }) => [createdBy.id, createdBy]))
  const rank = ({ id, type }: AuthorizablePrincipal) => (id === last ? 0 : type === "user" ? 1 : 2)
  return [...readers.values()].sort((left, right) => rank(left) - rank(right))
}

/**
 * Each credential as git's `http.<origin>/.extraHeader`, through its environment: never in its
 * arguments, which other users of the host can read.
 */
export function gitCredentialEnv(
  credentials: readonly SandboxRequestCredential[]
): Record<string, string> {
  const env: Record<string, string> = {}
  credentials.forEach((credential, index) => {
    env[`GIT_CONFIG_KEY_${index}`] = `http.${credential.origin}/.extraHeader`
    env[`GIT_CONFIG_VALUE_${index}`] = `Authorization: ${credential.headers.Authorization}`
  })
  if (credentials.length > 0) env.GIT_CONFIG_COUNT = String(credentials.length)
  return env
}

class GitTimeoutError extends Error {}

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
      throw new GitTimeoutError(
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
