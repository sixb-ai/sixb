import type { GitHubRequestOptions } from "./common"

/**
 * What a tree entry points at: a file or symlink (`blob`), a directory (`tree`), or a submodule's
 * commit (`commit`).
 */
export type GitHubTreeEntryType = "blob" | "tree" | "commit"

/** One entry of a tree. In a recursive listing, `path` runs from the repository root. */
export interface GitHubTreeEntry {
  readonly path: string
  /** `100644` a file, `100755` an executable, `120000` a symlink, `040000` a directory, `160000` a submodule. */
  readonly mode: string
  readonly type: GitHubTreeEntryType
  /** The blob, tree or commit SHA; two trees hold the same file where their blob SHAs match. */
  readonly sha: string
  /** A blob's size in bytes; GitHub leaves it out for trees and submodules. */
  readonly size?: number
  readonly url?: string
}

/** A tree as `git.trees.get()` returns it. */
export interface GitHubTree {
  /** The SHA the tree was asked for, which may name its commit rather than the tree itself. */
  readonly sha: string
  readonly url: string
  readonly tree: readonly GitHubTreeEntry[]
  /**
   * `true` when GitHub stopped listing before the end: a recursive listing holds at most 100,000
   * entries and 7 MB. Read the remaining subtrees one at a time without `recursive`.
   */
  readonly truncated: boolean
}

export interface GetTreeOptions extends GitHubRequestOptions {
  /** List every entry below the tree, not only its own. */
  readonly recursive?: boolean
}

export interface RepositoryGitTreesApi {
  /**
   * Read the tree at a tree SHA, a commit SHA, or a branch or tag name. Comparing the blob SHAs of
   * two recursive trees lists every file that differs between two commits, without the 300-file
   * cap of `compare()`.
   */
  get(treeish: string, options?: GetTreeOptions): Promise<GitHubTree>
}

/** Git's own objects, beneath branches and pull requests. */
export interface RepositoryGitApi {
  readonly trees: RepositoryGitTreesApi
}
