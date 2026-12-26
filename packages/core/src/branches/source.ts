import { isPlainRecord } from "../json"
import { assertBranchName } from "../provider-branches"
import { RuntimeError } from "../runtime/errors"

/** Where the project's own code lives, so production follows its git branches. */
export interface ProjectSource {
  /**
   * The git repository: a GitHub repository written `owner/name`, or any URL git reads, such as
   * `https://git.example.com/acme/operations.git` or a path on this machine.
   */
  readonly repository: string
}

const GITHUB_REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

/** A frozen copy, or a clear error naming what to fix. */
export function captureProjectSource(source: unknown): ProjectSource {
  if (!isPlainRecord(source) || Object.keys(source).some((key) => key !== "repository")) {
    throw new RuntimeError(
      '[Sixb] source takes the project\'s repository alone, such as `{ repository: "acme/operations" }`.'
    )
  }

  const { repository } = source
  if (typeof repository !== "string" || repository.trim() === "") {
    throw new RuntimeError(
      "[Sixb] source.repository must name the project's git repository, such as `acme/operations`."
    )
  }
  return Object.freeze({ repository })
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
