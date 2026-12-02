import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const supervisor = resolve(import.meta.dir, "../src/lib/dev-supervisor.ts")

// Guard check: remove process.execArgv from the spawn arguments in dev-supervisor.ts.
// The child then reports null instead of the global initialized by the preload.
test.concurrent.each([
  { runtimeArgs: ["--preload", "./preload.ts"] },
  { runtimeArgs: ["--preload=./preload.ts"] },
])("dev child preserves runtime options: %j", async ({ runtimeArgs }) => {
  const root = await mkdtemp(join(tmpdir(), "sixb-dev-supervisor-"))
  try {
    await writeFile(join(root, "preload.ts"), 'globalThis.preloaded = "initialized"\n')
    await writeFile(join(root, "sixb.config.ts"), "export default globalThis.preloaded ?? null\n")
    await writeFile(
      join(root, "entry.ts"),
      `
import { runDevSupervisor } from ${JSON.stringify(supervisor)}
if (process.env.SIXB_DEV_CHILD === "1") {
  const { default: value } = await import("./sixb.config.ts")
  console.log(JSON.stringify({ value, args: process.argv.slice(2) }))
  process.kill(process.ppid, "SIGTERM")
  process.exit(0)
} else {
  await runDevSupervisor({ entry: "./sixb.config.ts" })
}
`
    )
    const proc = Bun.spawn(
      [process.execPath, ...runtimeArgs, join(root, "entry.ts"), "dev", "--port", "4321"],
      {
        cwd: root,
        env: { ...process.env, SIXB_DEV_CHILD: "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      }
    )
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(code, stderr).toBe(0)
    expect(stdout).toContain(
      JSON.stringify({ value: "initialized", args: ["dev", "--port", "4321"] })
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 10_000)

// Guard check: drop the cursor's return from the child's exit in dev-supervisor.ts; the output never
// shows it again, and the kill timer ends the test.
test.skipIf(process.platform === "win32")(
  "shows the cursor again when the dev process is killed behind its spinner",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-dev-supervisor-"))
    let output = ""
    let shown = () => {}
    const cursorShown = new Promise<void>((resolve) => {
      shown = resolve
    })
    try {
      await writeFile(join(root, "sixb.config.ts"), "export default null\n")
      await writeFile(
        join(root, "entry.ts"),
        `
import { runDevSupervisor } from ${JSON.stringify(supervisor)}
if (process.env.SIXB_DEV_CHILD === "1") {
  process.stdout.write("\\x1b[?25l")
  process.kill(process.pid, "SIGKILL")
} else {
  await runDevSupervisor({ entry: "./sixb.config.ts" })
}
`
      )
      const proc = Bun.spawn([process.execPath, join(root, "entry.ts"), "dev"], {
        cwd: root,
        env: { ...process.env, SIXB_DEV_CHILD: "" },
        terminal: {
          data(_terminal, data) {
            output += new TextDecoder().decode(data)
            if (output.includes("\x1b[?25h")) shown()
          },
        },
      })
      const killTimer = setTimeout(() => proc.kill("SIGKILL"), 5000)
      try {
        await Promise.race([cursorShown, proc.exited])
        expect(output).toContain("\x1b[?25h")
        proc.kill("SIGTERM")
        expect(await proc.exited).toBe(0)
      } finally {
        clearTimeout(killTimer)
        proc.terminal?.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  10_000
)
