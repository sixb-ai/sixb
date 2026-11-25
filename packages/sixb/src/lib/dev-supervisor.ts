import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import type { DevOptions } from "../commands/dev-runner"
import { DESKTOP_RUNNER_ENTRY, loadDesktop } from "./desktop"
import { startBranchFront } from "./dev-branch"
import { type DevChildMessage, loadingLine } from "./dev-messages"
import { watchDevSource } from "./dev-watch"
import { errorMessage } from "./errors"
import { type HostedBranchRuntime, hostedBranchRuntime } from "./hosted-branch"

/**
 * Who hears of the dev processes besides the terminal: a hosted branch's front, which answers
 * production with their state. The terminal gets the supervisor's `[SixbDev]` lines either way.
 */
export interface DevListener {
  /** A new dev process is about to start. */
  starting(): void
  message(message: DevChildMessage): void
  exited(code: number | null): void
  timedOut(timeout: DevTimeout): void
}

/** How long a dev process has to be ready, besides loading a branch's copy. */
export const DEV_STARTUP_TIMEOUT_MS = 60_000

/** How long a branch's copy may load without progress before its dev process is stopped. */
export const DEV_LOAD_STALL_MS = 5 * 60_000

/** Why the supervisor stopped a dev process that did not become ready. */
export interface DevTimeout {
  readonly kind: "startup" | "load-stalled"
  readonly message: string
  readonly remediation: string
}

const STARTUP_TIMED_OUT: DevTimeout = {
  kind: "startup",
  message: "Startup timed out.",
  remediation: "Edit a source file to retry.",
}

const LOAD_STALLED: DevTimeout = {
  kind: "load-stalled",
  message: `Loading this branch's copy made no progress for ${DEV_LOAD_STALL_MS / 60_000} minutes.`,
  remediation: "Edit a source file to retry, or refresh the branch from production for a new copy.",
}

/**
 * A dev process's startup deadline. A branch's copy loading replaces it with a stall deadline: a
 * copy of millions of objects loads for minutes, and a process killed mid-load would load it
 * again, and be killed again, on every start. The load moves the stall deadline each time it
 * reads further into the copy, and, once it has read the whole copy, each time it reports that it
 * is still at work. Once the copy is loaded, the rest of the startup has its own minute.
 */
export function startupDeadline(onExpired: (timeout: DevTimeout) => void): {
  observe(message: DevChildMessage): void
  clear(): void
} {
  let timer: ReturnType<typeof setTimeout> | undefined
  let bytesRead = -1
  const arm = (ms: number, timeout: DevTimeout) => {
    clearTimeout(timer)
    timer = setTimeout(() => onExpired(timeout), ms)
  }

  arm(DEV_STARTUP_TIMEOUT_MS, STARTUP_TIMED_OUT)

  return {
    observe(message) {
      if (message.type === "ready") {
        clearTimeout(timer)
        return
      }
      if (message.type !== "loading") return

      if (message.done) {
        arm(DEV_STARTUP_TIMEOUT_MS, STARTUP_TIMED_OUT)
        return
      }

      const { progress } = message
      const moved = progress.bytesRead > bytesRead || progress.bytesRead >= progress.bytes
      bytesRead = progress.bytesRead
      if (moved) arm(DEV_LOAD_STALL_MS, LOAD_STALLED)
    },
    clear() {
      clearTimeout(timer)
    },
  }
}

/** The parent never imports project modules: every generation gets a fresh module graph. */
export async function runDevSupervisor(options: DevOptions): Promise<void> {
  const root = dirname(resolve(options.entry ?? "sixb.config.ts"))
  // Loaded first, so a project without the package hears so before the dev server starts.
  const desktop = options.desktop ? await loadDesktop(root) : null
  // Opened once the app is first served, and kept open across restarts: the app reloads itself.
  let desktopWindow: Promise<{ close(): void } | null> | null = null
  let child: { process: ReturnType<typeof spawn>; exited: Promise<number | null> } | null = null
  let stopping = false
  let restarting = false
  let pending = false
  // While the dev process runs and watches `app/`, its app server reloads app sources itself.
  let appWatched = false
  let started = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let startup: ReturnType<typeof startupDeadline> | undefined
  let complete!: () => void
  const finished = new Promise<void>((resolve) => {
    complete = resolve
  })
  // Its own `[SixbDev]` lines. The dev process prints its screens itself, on the same terminal, and
  // a spinner until it starts: cleared first, so a line doesn't end up on it.
  let spinning = false
  const clearSpinner = () => {
    if (spinning && process.stdout.isTTY) process.stdout.write("\r\x1b[2K")
  }
  const report = (text: string) => {
    clearSpinner()
    console.error(`[SixbDev] ${text}`)
  }

  // A hosted branch answers production through its front, which follows every dev process.
  const hosted = hostedBranchRuntime()
  const front = hosted ? startBranchFront({ ...branchFrontOptions(options, hosted), root }) : null

  function terminate(current: NonNullable<typeof child>, signal: NodeJS.Signals) {
    try {
      if (process.platform !== "win32" && current.process.pid) {
        process.kill(-current.process.pid, signal)
      } else {
        current.process.kill(signal)
      }
    } catch (error) {
      if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ESRCH") {
        throw error
      }
    }
  }

  async function stopChild() {
    startup?.clear()
    const current = child
    if (!current) return
    // Give the runtime ownership of graceful shutdown. Kill the isolated process group
    // only on the deadline (or after exit) to reap any compiler/sandbox descendants too.
    current.process.kill("SIGTERM")
    const deadline = setTimeout(() => {
      report("Shutdown timed out; terminating the dev process.")
      terminate(current, "SIGKILL")
    }, 10_000)
    try {
      await current.exited
    } finally {
      clearTimeout(deadline)
      if (child === current) child = null
    }
  }

  async function restart() {
    if (stopping || restarting) return
    restarting = true
    try {
      while (pending && !stopping) {
        await stopChild()
        if (stopping) break
        appWatched = false
        if (started) await watcher.refresh()
        else await watcher.ready
        if (stopping) break
        started = true
        // All saves before this spawn are already in its fresh module graph.
        pending = false
        clearTimeout(timer)
        front?.listener.starting()
        const proc = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          env: {
            ...process.env,
            SIXB_DEV_CHILD: "1",
            SIXB_DEV_GENERATION: crypto.randomUUID(),
            SIXB_DEV_READY: "",
          },
          detached: process.platform !== "win32",
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        })
        const current = {
          process: proc,
          exited: new Promise<number | null>((resolve, reject) => {
            proc.once("exit", resolve)
            proc.once("error", reject)
          }),
        }
        proc.on("message", (message: unknown) => {
          if (child !== current || !message || typeof message !== "object") return
          if (!("type" in message)) return
          const said = message as DevChildMessage
          startup?.observe(said)
          front?.listener.message(said)
          if (said.type === "ready" || said.type === "startup-error") spinning = false
          if (said.type === "loading") {
            clearSpinner()
            console.log(`[SixbDev] ${loadingLine(said)}`)
          }
          if (message.type === "ready") {
            console.log(`[SixbDev] Ready (pid ${proc.pid}). Watching ${root}`)
            appWatched = "watchesApp" in message && message.watchesApp === true
            const app = servedApp(message)
            if (desktop && app && !desktopWindow) {
              desktopWindow = desktop
                .openDesktopApp({
                  projectRoot: root,
                  runnerEntry: DESKTOP_RUNNER_ENTRY,
                  appUrl: app.url,
                  apiOrigin: app.apiOrigin,
                })
                .catch((error: unknown) => {
                  report(`Could not open the desktop window: ${errorMessage(error)}`)
                  // The next generation to come up tries again.
                  desktopWindow = null
                  return null
                })
            }
          } else if (message.type === "startup-error") {
            appWatched = false
          }
        })
        child = current
        spinning = true
        startup = startupDeadline((timeout) => {
          if (child === current) {
            report(`${timeout.message} ${timeout.remediation}`)
            front?.listener.timedOut(timeout)
            terminate(current, "SIGKILL")
          }
        })
        void current.exited
          .then((code) => {
            terminate(current, "SIGKILL")
            if (spinning && process.stdout.isTTY) {
              // Killed, it never put back the cursor its spinner hid.
              clearSpinner()
              process.stdout.write("\x1b[?25h")
            }
            spinning = false
            if (child !== current) return
            startup?.clear()
            child = null
            appWatched = false
            if (!stopping && !restarting) {
              report(`Dev process exited (${code}). Waiting for source changes.`)
              front?.listener.exited(code)
            }
          })
          .catch(fail)
      }
    } finally {
      restarting = false
    }
  }

  const watcher = watchDevSource(
    root,
    () => appWatched,
    (filename) => {
      if (stopping) return
      pending = true
      clearTimeout(timer)
      timer = setTimeout(() => {
        clearSpinner()
        console.log(`[SixbDev] Source changed${filename ? `: ${filename}` : ""}. Restarting…`)
        void restart().catch(fail)
      }, 150)
    },
    fail
  )

  async function shutdown() {
    if (stopping) return
    stopping = true
    clearTimeout(timer)
    try {
      // First, or the window says the app is unreachable as the server stops. Not awaited: a window
      // still being set up closes once it opens, and does not hold up the rest of the shutdown.
      void desktopWindow?.then((opened) => opened?.close())
      await watcher.close()
      await stopChild()
    } finally {
      complete()
    }
  }

  function fail(error: unknown) {
    report(errorMessage(error))
    process.exitCode = 1
    void shutdown().catch((shutdownError) =>
      report(`Shutdown failed: ${errorMessage(shutdownError)}`)
    )
  }

  const requestShutdown = () => {
    void shutdown().catch(fail)
  }
  process.on("SIGINT", requestShutdown)
  process.on("SIGTERM", requestShutdown)
  try {
    pending = true
    await restart()
    await finished
  } finally {
    process.off("SIGINT", requestShutdown)
    process.off("SIGTERM", requestShutdown)
    await shutdown()
    await front?.stop()
  }
}

/** Where a hosted branch's front listens, and where it forwards. */
function branchFrontOptions(options: DevOptions, hosted: HostedBranchRuntime) {
  if (options.desktop) throw new Error("[SixbDev] A branch's runtime has no desktop window.")

  return {
    branch: hosted.branch,
    key: hosted.key,
    host: options.host ?? "127.0.0.1",
    port: hosted.ports.front,
    apiPort: hosted.ports.api,
    appPort: hosted.ports.app,
  }
}

/** Where the dev process serves the app, from its ready message; `null` when it serves none. */
function servedApp(message: object): { readonly url: string; readonly apiOrigin: string } | null {
  if (!("app" in message) || typeof message.app !== "object" || message.app === null) return null
  const { url, apiOrigin } = message.app as { readonly url?: unknown; readonly apiOrigin?: unknown }
  return typeof url === "string" && typeof apiOrigin === "string" ? { url, apiOrigin } : null
}
