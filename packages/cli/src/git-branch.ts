import { execFile } from "node:child_process"
import { CliError } from "./output"

/** How long git has to name the branch. */
const GIT_TIMEOUT_MS = 10_000

/**
 * The git branch checked out in `cwd`: what branch commands act on when no name is given. A
 * detached HEAD has none, and says so.
 */
export function currentGitBranch(cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      { cwd, timeout: GIT_TIMEOUT_MS },
      (error, stdout, stderr) => {
        const name = stdout.trim()
        if (!error && name) return resolve(name)

        // `symbolic-ref --quiet` exits 1, silent, on a detached HEAD; anything else is git's to say.
        const code = error && typeof error.code === "number" ? error.code : null
        if (code === 1 && !stderr.trim()) {
          return reject(
            new CliError({
              code: "no_git_branch",
              message: "This checkout is on no branch (a detached HEAD).",
              hint: "Check a branch out, or name the branch.",
            })
          )
        }
        reject(
          new CliError({
            code: "no_git_branch",
            message: `Couldn't read the current git branch here: ${stderr.trim() || error?.message || "git named none"}`,
            hint: "Run this in the project's git checkout, or name the branch.",
          })
        )
      }
    )
  })
}
