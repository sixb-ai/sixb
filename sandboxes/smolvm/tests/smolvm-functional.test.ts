import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SandboxFactory } from "@sixb/core"
import { runSandboxesContractSuite } from "@sixb/core/testing"
import { SmolvmSandboxFactory } from "../src/smolvm-sandbox-factory"

/**
 * End-to-end functional test of the full data path — env injection, working
 * directory, stdout/stderr separation, exit codes, in-guest file materialization,
 * timeout, and abort — driven through SmolvmSandboxFactory exactly as the agent
 * worker would.
 *
 * It uses a faithful fake `smolvm` whose `machine exec` honors smolvm's native
 * `--workdir` and `--env` flags and then runs the forwarded command. The guest
 * filesystem is not bind-mounted from the host; files reach the guest only by
 * writeFiles executing an in-guest script. The fake runs those "guest" commands
 * on the host filesystem, so materializing via writeFiles and reading it back
 * with runCommand genuinely exercises that path. Because those commands run on the host, every
 * sandbox gets a guest working directory inside the test's temp dir instead of `/workspace`. The
 * only thing not modeled here is the hypervisor isolation boundary (covered by
 * smolvm-integration.test.ts).
 */

let binDir: string
let bin: string
let workspace: string
let guest: string

// One script per file: macOS scans each newly written executable on its first run (~150ms).
beforeAll(async () => {
  binDir = await mkdtemp(join(tmpdir(), "sixb-smolvm-fn-bin-"))
  bin = join(binDir, "fake-smolvm.sh")
  // Faithful emulator: bookkeeping subcommands are no-ops; `machine exec` parses
  // --workdir/--env (as real smolvm does), then runs the command after `--`.
  const script = `#!/bin/sh
case "$2" in
  exec)
    shift 4                      # drop: machine exec --name <id>
    workdir=/
    while [ $# -gt 0 ] && [ "$1" != "--" ]; do
      case "$1" in
        --workdir) workdir="$2"; shift 2 ;;
        --env) export "$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    shift                        # drop --
    cd -P "$workdir" || exit 1   # physical, like smolvm's chdir: the contract compares pwd
    PATH=${JSON.stringify(join(binDir, "stubs"))}:"$PATH" exec "$@"
    ;;
  *) exit 0 ;;
esac
`
  await writeFile(bin, script, "utf-8")
  await chmod(bin, 0o755)
  // The guest's commands run unprivileged through setpriv, and its files are chowned to that user.
  // The test runs them as itself, so both are stand-ins: setpriv runs what follows its `--`.
  await mkdir(join(binDir, "stubs"))
  const stub = async (name: string, body: string) => {
    await writeFile(join(binDir, "stubs", name), `#!/bin/sh\n${body}\n`, "utf-8")
    await chmod(join(binDir, "stubs", name), 0o755)
  }
  await stub("setpriv", 'while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"')
  await stub("chown", "exit 0")
})

afterAll(async () => {
  await rm(binDir, { recursive: true, force: true })
})

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "sixb-smolvm-fn-"))
  guest = join(workspace, "guest")
})

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true })
})

describe("SmolvmSandbox functional (faithful guest emulation)", () => {
  test("applies static setup and explicit empty overrides", async () => {
    const factory = new SmolvmSandboxFactory({
      bin,
      image: "node:22-slim",
      setup: ["touch setup-marker"],
    })
    for (const [index, environment] of [undefined, {}].entries()) {
      // Separate directories stand in for separate VMs, which the fake runs on one host filesystem.
      const workingDirectory = join(guest, String(index))
      const sandbox = await factory.create({ environment, workingDirectory })
      try {
        expect((await sandbox.runCommand("test", ["-f", "setup-marker"])).exitCode).toBe(
          environment === undefined ? 0 : 1
        )
      } finally {
        await sandbox.destroy()
      }
    }
  })
  function factory(env?: Record<string, string>) {
    return new SmolvmSandboxFactory({ bin, image: "node:22-slim", timeout: 10_000, env })
  }

  // Regression check: pass `files` to buildWriteFilesScript without resolving their paths in
  // writeFiles; the script then runs from "/" and the relative file lands outside the workspace.
  test("writes relative and absolute files into workingDirectory and runs commands there", async () => {
    const sandbox = await factory().create({ workingDirectory: guest })
    try {
      // Mirror what the agent worker does: write its context files through the sandbox
      // capability rather than to the host filesystem directly.
      const contextPath = join(
        sandbox.workingDirectory,
        ".sixb",
        "agent",
        "context",
        "attachments.json"
      )
      await sandbox.writeFiles([
        { path: "nested/relative.txt", contents: "in-workspace" },
        { path: contextPath, contents: '{"runId":"run-1"}' },
      ])

      const pwd = await sandbox.runCommand("bash", ["-lc", "pwd"])
      expect(await realpath(pwd.stdout.trim())).toBe(await realpath(sandbox.workingDirectory))

      const relative = await sandbox.runCommand("cat", ["nested/relative.txt"])
      expect(relative.exitCode).toBe(0)
      expect(relative.stdout).toBe("in-workspace")

      const cat = await sandbox.runCommand("bash", [
        "-lc",
        "cat .sixb/agent/context/attachments.json",
      ])
      expect(cat.exitCode).toBe(0)
      expect(cat.stdout).toContain('"runId":"run-1"')
    } finally {
      await sandbox.destroy()
    }
  })

  test("separates stdout/stderr and reports the real exit code", async () => {
    const sandbox = await factory().create({ workingDirectory: guest })
    try {
      const result = await sandbox.runCommand("bash", ["-lc", "echo out; echo err 1>&2; exit 3"])
      expect(result.stdout.trim()).toBe("out")
      expect(result.stderr.trim()).toBe("err")
      expect(result.exitCode).toBe(3)
    } finally {
      await sandbox.destroy()
    }
  })

  test("propagates factory env and the API URL, with per-call overrides", async () => {
    const sandbox = await factory({
      SIXB_API_URL: "http://127.0.0.1:3002",
      SIXB_RUN_ID: "run-1",
      TOKEN: "base",
    }).create({ workingDirectory: guest })
    try {
      const result = await sandbox.runCommand(
        "bash",
        ["-lc", 'echo "$SIXB_RUN_ID@$SIXB_API_URL $TOKEN"'],
        { env: { TOKEN: "override" } }
      )
      expect(result.stdout.trim()).toBe("run-1@http://127.0.0.1:3002 override")
    } finally {
      await sandbox.destroy()
    }
  })

  test("warns that a loopback API is unreachable from the VM under restricted egress", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const sandbox = await factory().create({
        workingDirectory: guest,
        network: {
          mode: "restricted",
          allow: [{ name: "sixb-api", origin: "http://127.0.0.1:3002" }],
        },
      })
      await sandbox.destroy()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        "cannot reach the Sixb server at http://127.0.0.1:3002 over localhost"
      )
      expect(String(warn.mock.calls[0]?.[0])).toContain("SIXB_PUBLIC_ORIGIN")
    } finally {
      warn.mockRestore()
    }
  })

  test("times out a runaway command and flags it", async () => {
    const sandbox = await factory().create({ workingDirectory: guest })
    try {
      // The fake execs `sleep` in place, so the SIGKILL reaches it whenever the timer fires.
      const result = await sandbox.runCommand("sleep", ["30"], { timeout: 50 })
      expect(result.timedOut).toBe(true)
      expect(result.exitCode).not.toBe(0)
    } finally {
      await sandbox.destroy()
    }
  })

  test("an aborted command is killed", async () => {
    const sandbox = await factory().create({ workingDirectory: guest })
    try {
      const controller = new AbortController()
      const pending = sandbox.runCommand("bash", ["-lc", "sleep 30"], { signal: controller.signal })
      controller.abort()
      const result = await pending
      expect(result.exitCode).not.toBe(0)
    } finally {
      await sandbox.destroy()
    }
  })
})

// The shared contract through the same fake. Its sandboxes take no working directory, so each one
// gets the test's guest directory, as above.
runSandboxesContractSuite("SmolvmSandbox (faithful guest emulation)", {
  createFactory: () => {
    const factory = new SmolvmSandboxFactory({ bin, image: null })
    return Object.assign(Object.create(factory) as SandboxFactory, {
      create: (options: Parameters<SandboxFactory["create"]>[0]) =>
        factory.create({ workingDirectory: guest, ...options }),
    })
  },
  // The timer starts after the spawn, so any bound below `sleep`'s runtime proves the kill.
  shortTimeoutMs: 50,
})
