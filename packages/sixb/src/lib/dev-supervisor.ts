import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import type { DevOptions } from "../commands/dev-runner"
import { DESKTOP_RUNNER_ENTRY, loadDesktop } from "./desktop"
import { branchTitle, closedLine, type DevBranchEvent, type DevChildMessage } from "./dev-messages"
import { type DevBranchSession, openInBrowser, withoutEnvFiles } from "./dev-on-branch"
import { watchDevSource } from "./dev-watch"
import { errorMessage } from "./errors"

/** What the supervisor opens before the first dev process: this computer's copy on a branch. */
export type DevSessionOpener = (hooks: {
  readonly signal: AbortSignal
  readonly report: (event: DevBranchEvent) => void
  readonly warn: (text: string) => void
}) => Promise<DevBranchSession>

/** How long a dev process has to be ready. */
export const DEV_STARTUP_TIMEOUT_MS = 60_000

/** A dev process's startup deadline: its minute to say it is ready. */
export function startupDeadline(onExpired: () => void): {
  observe(message: DevChildMessage): void
  clear(): void
} {
  const timer = setTimeout(onExpired, DEV_STARTUP_TIMEOUT_MS)

  return {
    observe(message) {
      if (message.type === "ready") clearTimeout(timer)
    },
    clear() {
      clearTimeout(timer)
    },
  }
}

/**
 * The lines `sixb dev --branch` prints of its branch. Production's progress is said once per step,
 * not at every poll.
 */
function branchLines(): (event: DevBranchEvent) => void {
  let waiting = ""

  return (event) => {
    if (event.kind === "waiting") {
      const step = event.text.replace(/… \d+ s$/, "…")
      if (step !== waiting) console.log(`[SixbDev] ${step}`)
      waiting = step
    } else if (event.kind === "opened") {
      console.log(`[SixbDev] ▰ ${branchTitle(event.view)}`)
    } else if (event.kind === "ended") {
      console.error(`[SixbDev] ${event.message.replace(/^\[Sixb[A-Za-z]*\]\s*/, "")}`)
      if (event.remediation) console.error(`[SixbDev] ${event.remediation}`)
    } else {
      console.log(`[SixbDev] ${closedLine(event.name)}`)
    }
  }
}

/** The parent never imports project modules: every generation gets a fresh module graph. */
export async function runDevSupervisor(
  options: DevOptions,
  input: {
    readonly branch?: DevSessionOpener
    /** A suggestion to say once, asked as the first dev process starts: null for none. */
    readonly hint?: () => Promise<string | null>
  } = {}
): Promise<void> {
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
  // This computer's copy on the branch, across every dev process; `opening` stops asking for it.
  let session: DevBranchSession | null = null
  let sessionEnded = false
  // The developer, signed into the branch once its first dev process serves the app: the branch
  // keeps the session across restarts.
  let signedIn: Promise<void> | null = null
  // No dev process starts before the copy is this computer's: a save meanwhile waits for it.
  let canStart = !input.branch
  const opening = new AbortController()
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
  const branchNews = branchLines()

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
    if (stopping || restarting || !canStart) return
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
        const bunOptions = session ? withoutEnvFiles(process.execArgv) : process.execArgv
        const proc = spawn(process.execPath, [...bunOptions, ...process.argv.slice(1)], {
          env: {
            ...process.env,
            ...session?.env,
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
          if (said.type === "ready" || said.type === "startup-error") spinning = false
          if (message.type === "ready") {
            const ready = () => console.log(`[SixbDev] Ready (pid ${proc.pid}). Watching ${root}`)
            appWatched = "watchesApp" in message && message.watchesApp === true
            const app = servedApp(message)
            if (session && app && !signedIn) signedIn = signInToBranch(session, app)

            if (session) {
              // `sixb preview --local` signs browsers in here, and `sixb use` reaches the branch here with
              // its token; without, its commands are refused. Ready means both work.
              void session
                .serving(app?.apiOrigin ?? null)
                .catch((error: unknown) =>
                  report(`Could not sign \`sixb use\` into the branch: ${errorMessage(error)}`)
                )
                .finally(() => {
                  if (child === current) ready()
                })
            } else {
              ready()
            }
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
        startup = startupDeadline(() => {
          if (child === current) {
            report("Startup timed out. Edit a source file to retry.")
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
            if (stopping || restarting) return
            report(`Dev process exited (${code}). Waiting for source changes.`)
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
      // Before the first start, the first start reads it.
      if (stopping || !canStart) return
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
      await closeSession()
    } finally {
      complete()
    }
  }

  /** Leaves the copy once no dev process runs on it. */
  async function closeSession() {
    const held = session
    session = null
    if (!held) return

    await held.close()
    if (!sessionEnded) branchNews({ kind: "closed", name: held.name })
  }

  /**
   * Signs the developer into the branch through its handover, as production would, and opens the
   * app with the one-time link. Where no browser opens it, the link is printed: it signs one
   * browser in, once, within a minute. A failure is said; the next dev process tries again.
   */
  async function signInToBranch(
    held: DevBranchSession,
    app: { readonly url: string; readonly apiOrigin: string }
  ): Promise<void> {
    try {
      const link = await held.signIn(app.apiOrigin)
      const opened =
        process.stdout.isTTY === true &&
        process.env.SIXB_CLI_NO_BROWSER !== "1" &&
        (await openInBrowser(link))

      clearSpinner()
      if (opened) console.log(`[SixbDev] Opened ${app.url} in your browser, signed in as you.`)
      else console.log(`[SixbDev] Sign in as you, within a minute: ${link}`)
    } catch (error) {
      report(`Could not sign you into the branch: ${errorMessage(error)}`)
      signedIn = null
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
    // A second ctrl+c quits at once: whatever held the first, production notices within a minute.
    if (stopping && input.branch) process.exit(130)
    void shutdown().catch(fail)
  }

  /**
   * Opens the copy before the first dev process, and stops `sixb dev` once production closed it
   * under this computer. False when `sixb dev` stopped meanwhile, the copy closed already.
   */
  async function openSession(open: DevSessionOpener): Promise<boolean> {
    let opened: DevBranchSession
    try {
      opened = await open({
        signal: opening.signal,
        report: branchNews,
        warn: report,
      })
    } catch (error) {
      // Stopped while production made the copy: nothing to say, nothing open.
      if (opening.signal.aborted) return false
      throw error
    }

    if (stopping) {
      await opened.close()
      return false
    }

    session = opened
    canStart = true
    void opened.ended.then((reason) => {
      if (stopping) return
      sessionEnded = true
      branchNews({ kind: "ended", ...reason })
      process.exitCode = 1
      requestShutdown()
    })
    return true
  }
  process.on("SIGINT", requestShutdown)
  process.on("SIGTERM", requestShutdown)
  try {
    if (input.branch) {
      const opened = await openSession(input.branch)
      if (!opened) return
    }

    // Said once per `sixb dev`, alongside the first start: restarts never ask again.
    if (input.hint) {
      void input
        .hint()
        .then((text) => {
          if (!text || stopping) return
          clearSpinner()
          console.log(`[SixbDev] ${text}`)
        })
        .catch(() => {})
    }

    pending = true
    await restart()
    await finished
  } finally {
    process.off("SIGINT", requestShutdown)
    process.off("SIGTERM", requestShutdown)
    await shutdown()
  }
}

/** Where the dev process serves the app, from its ready message; `null` when it serves none. */
function servedApp(message: object): { readonly url: string; readonly apiOrigin: string } | null {
  if (!("app" in message) || typeof message.app !== "object" || message.app === null) return null
  const { url, apiOrigin } = message.app as { readonly url?: unknown; readonly apiOrigin?: unknown }
  return typeof url === "string" && typeof apiOrigin === "string" ? { url, apiOrigin } : null
}
