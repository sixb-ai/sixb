/**
 * How a provider branches what it holds. Optional on `Storage`, `LakeStorage` and `BlobStorage`:
 * a provider without it cannot be branched.
 *
 * A branch is what the provider held at `create`, in the provider's own storage, plus what the
 * branch writes afterwards. Nothing a branch writes reaches what it was created from, and dropping
 * it deletes everything it owns.
 *
 * Names are git branch names, such as `feature/churn`, of at most 255 bytes in UTF-8: no spaces,
 * control characters or `~ ^ : ? * [ \`, no `..`, `//` or `@{`, nothing that starts with `-` or
 * `/` or ends with `/` or `.`, and no part between slashes that starts with `.` or ends with
 * `.lock`. Each provider refuses any other name, and derives its own identifiers from them.
 */
export interface Branches<T> {
  /**
   * Branches what this provider holds, as it is now. Refuses a name that already exists.
   *
   * A provider that keeps a branch in a database gives it a login of its own, which reaches the
   * branch and nothing else there, and returns it. Without one `create` returns nothing, and whoever
   * opens the branch does so with the project's credentials.
   *
   * `login` is one another provider made for the same branch: what this provider keeps in that
   * database becomes its too.
   */
  create(name: string, login?: BranchLogin): Promise<BranchLogin | undefined>

  /**
   * The provider on the branch: a normal `T`, whose reads and writes stay on the branch. The
   * provider `open` returns has no `branches`: a branch is not branched.
   *
   * `login` is the one `create` returned, or was given. A provider that takes it connects with
   * nothing else: the process that opens the branch needs no credentials for the rest.
   */
  open(name: string, login?: BranchLogin): Promise<T>

  /** The names of the branches this provider holds, sorted. */
  list(): Promise<readonly string[]>

  /**
   * The bytes these branches take in the provider's database, by name: what each one adds to it.
   * Leaves out a branch it does not hold, or cannot measure now. Only a provider that copies what it
   * holds has one: the others read it in place.
   */
  sizes?(names: readonly string[]): Promise<ReadonlyMap<string, number>>

  /** Deletes the branch and everything it owns. Dropping a branch that does not exist does nothing. */
  drop(name: string): Promise<void>
}

/** A branch's own database login: it owns what the branch holds there, and can read nothing else. */
export interface BranchLogin {
  readonly user: string
  readonly password: string
}

/** The longest branch name, in UTF-8 bytes: what git and most file systems take as one name. */
const MAX_BRANCH_NAME_BYTES = 255

/**
 * Refuses a name that is not a branch name, as `Branches` defines it, with the error `refuse`
 * makes of the message.
 */
export function assertBranchName(
  name: unknown,
  refuse: (message: string) => Error = (message) => new Error(`[Sixb] ${message}`)
): asserts name is string {
  if (typeof name === "string" && isBranchName(name)) return

  throw refuse(
    `Invalid branch name ${JSON.stringify(name)}: use a git branch name of at most ${MAX_BRANCH_NAME_BYTES} bytes, such as "feature/churn".`
  )
}

/** What `git check-ref-format --branch` accepts, within the length every provider can name. */
function isBranchName(name: string): boolean {
  if (name.length === 0 || new TextEncoder().encode(name).length > MAX_BRANCH_NAME_BYTES) {
    return false
  }

  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(name)) return false
  if (name === "@" || name.includes("..") || name.includes("//") || name.includes("@{")) {
    return false
  }
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
    return false
  }

  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"))
}
