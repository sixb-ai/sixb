import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"

/** The branch every file under a package's `tests/on-branch/` runs on. */
export const ON_BRANCH = "feature/invoices"

/** The copy of production they run on, which their providers are opened on. */
export const ON_BRANCH_COPY = `${ON_BRANCH}@1a2b3c4d`

/**
 * Runs each `*.branch.ts` file in `directory` in a `bun test` process of its own, on a branch as
 * production starts one: `SIXB_BRANCH` and `SIXB_BRANCH_COPY` set before core loads, which nothing
 * in this process can do, since core read them when it loaded. A file that fails prints what its process said.
 */
export function runOnBranch(directory: string, timeoutMs = 60_000): void {
  const files = readdirSync(directory)
    .filter((file) => file.endsWith(".branch.ts"))
    .sort()

  for (const file of files) {
    test(
      `on branch ${ON_BRANCH}: ${file}`,
      async () => {
        const child = Bun.spawn([process.execPath, "test", `./${file}`], {
          cwd: directory,
          env: { ...process.env, SIXB_BRANCH: ON_BRANCH, SIXB_BRANCH_COPY: ON_BRANCH_COPY },
          stdout: "pipe",
          stderr: "pipe",
        })
        const kill = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]).finally(() => clearTimeout(kill))

        expect(exitCode, `${stdout}\n${stderr}`).toBe(0)
      },
      timeoutMs + 5_000
    )
  }
}
