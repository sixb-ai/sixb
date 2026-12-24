import { dirname, resolve } from "node:path"
import { runDevSupervisor } from "../lib/dev-supervisor"
import { SixbCliError } from "../lib/errors"
import { hostedBranchRuntime } from "../lib/hosted-branch"
import type { DevOptions } from "./dev-runner"
import { assertDevEnv } from "./env"

export type { DevOptions } from "./dev-runner"

export async function runDev(options: DevOptions = {}) {
  if (process.env.SIXB_DEV_CHILD === "1" && process.send) {
    // The parent cannot enforce its deadline after it dies. Arm our own before
    // importing the runner so a stuck import/startup also has a shutdown bound.
    let deadline: ReturnType<typeof setTimeout> | undefined
    const forceExit = () => {
      if (process.platform !== "win32") process.kill(-process.pid, "SIGKILL")
      else process.exit(1)
    }
    const disconnected = () => {
      deadline ??= setTimeout(forceExit, 10_000)
      process.kill(process.pid, "SIGTERM")
    }
    process.once("disconnect", disconnected)
    try {
      const { runDevRuntime } = await import("./dev-runner")
      await runDevRuntime(options)
    } finally {
      process.off("disconnect", disconnected)
      clearTimeout(deadline)
      // Graceful cleanup can finish while unowned compiler/sandbox descendants
      // remain. With no parent, this process must reap its isolated group itself.
      if (!process.connected) forceExit()
    }
    process.exit(process.exitCode ?? 0)
  }
  const root = dirname(resolve(options.entry ?? "sixb.config.ts"))
  const hosted = hostedBranchRuntime()
  assertBranchOptions(options, hosted !== null)

  // A branch production runs has production's own values, not the project's `dev` ones.
  if (hosted === null) await assertDevEnv(root)

  const branch = options.branch
  await runDevSupervisor(
    options,
    branch === undefined
      ? {
          // On a git branch production runs too, `sixb dev` says once that `--branch` would run
          // the code on its data. A branch's own runtime has nothing to suggest.
          ...(hosted === null
            ? {
                hint: async () => {
                  const { branchHint } = await import("../lib/branch-hint")
                  return branchHint({ root })
                },
              }
            : {}),
        }
      : {
          // Local code on the developer's own copy: the branch's preview goes on beside it.
          branch: async (hooks) => {
            const { openDevBranch } = await import("../lib/dev-on-branch")
            return openDevBranch({
              root,
              options,
              branch,
              refresh: options.refresh === true,
              ...hooks,
            })
          },
        }
  )
}

function assertBranchOptions(options: DevOptions, hosted: boolean): void {
  if (options.refresh && options.branch === undefined) {
    throw new SixbCliError("[SixbDev] --refresh takes a new copy of production for a branch.", {
      remediation: "Run `sixb dev --branch --refresh`.",
    })
  }
  // The window opens the app signed out, and a branch signs nobody in but through the link its
  // supervisor opens in the browser.
  if (options.branch !== undefined && options.desktop) {
    throw new SixbCliError(
      "[SixbDev] --desktop doesn't open a branch: its window can't sign into one.",
      {
        remediation:
          "Run `sixb dev --branch` without --desktop: it opens the branch in your browser, signed in, and `sixb preview --local` signs in another.",
      }
    )
  }
  if (options.branch !== undefined && hosted) {
    throw new SixbCliError(
      "[SixbDev] --branch runs a branch on your computer, not in production's sandbox.",
      {
        remediation:
          "Run `sixb dev` without --branch: production starts the branch's runtime here.",
      }
    )
  }
}
