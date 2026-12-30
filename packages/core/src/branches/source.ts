import { isPlainRecord } from "../json"
import { assertBranchName } from "../provider-branches"
import { RuntimeError } from "../runtime/errors"
import { captureSourceAuth, type SandboxSourceAuth } from "../sandboxes/auth"

/** Where the project's own code lives, so production follows its git branches. */
export interface ProjectSource {
  /**
   * The git repository: a GitHub repository written `owner/name`, or any URL git reads, such as
   * `https://git.example.com/acme/operations.git` or a path on this machine.
   */
  readonly repository: string
  /**
   * How Sixb reads a private repository, such as `githubApp(...)` from `@sixb/connector-github`.
   * Sixb asks for read access, for itself: no person requests it. Agents don't get it: theirs is
   * the sandbox factory's `auth`.
   */
  readonly auth?: SandboxSourceAuth
}

const GITHUB_REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

/** A frozen copy, or a clear error naming what to fix. */
export function captureProjectSource(source: unknown): ProjectSource {
  if (
    !isPlainRecord(source) ||
    Object.keys(source).some((key) => key !== "repository" && key !== "auth")
  ) {
    throw new RuntimeError(
      '[Sixb] source takes the project\'s `repository`, such as "acme/operations", and the `auth` that reads a private one.'
    )
  }

  const { repository, auth } = source
  if (typeof repository !== "string" || repository.trim() === "") {
    throw new RuntimeError(
      "[Sixb] source.repository must name the project's git repository, such as `acme/operations`."
    )
  }
  if (auth === undefined) return Object.freeze({ repository })

  return Object.freeze({
    repository,
    auth: captureSourceAuth(
      auth,
      () =>
        new RuntimeError(
          "[Sixb] source.auth must have an `authorize` function, such as what `githubApp(...)` returns."
        )
    ),
  })
}

/** The URL git reads the source at. */
export function sourceGitUrl(source: ProjectSource): string {
  return GITHUB_REPOSITORY.test(source.repository)
    ? `https://github.com/${source.repository}.git`
    : source.repository
}

/**
 * Branch names a shell also takes as one word: people paste them into commands, and a preview's
 * deploy takes one, so anything outside this set is refused rather than quoted.
 */
export function assertGitBranchName(branch: unknown): asserts branch is string {
  assertBranchName(branch, (message) => new RuntimeError(`[Sixb] ${message}`))
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) {
    throw new RuntimeError(
      "[Sixb] A branch is a git branch name of letters, digits, '.', '_', '-' and '/', such as `feature/invoices`."
    )
  }
}
