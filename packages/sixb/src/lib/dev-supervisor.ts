import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import type { DevOptions } from "../commands/dev-runner"
import { type BranchOutput, branchOutput } from "./branch-output"
import { DESKTOP_RUNNER_ENTRY, loadDesktop } from "./desktop"
import { startBranchFront } from "./dev-branch"
import {
  branchTitle,
  type DevBranchEvent,
  type DevChildMessage,
  handedBackLine,
  previewLine,
  pushedLine,
} from "./dev-messages"
import { type DevBranchSession, openInBrowser } from "./dev-on-branch"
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

/** What the supervisor opens before the first dev process: a branch this computer holds. */
export type DevSessionOpener = (hooks: {
  readonly signal: AbortSignal
  readonly report: (event: DevBranchEvent) => void
  readonly warn: (text: string) => void
}) => Promise<DevBranchSession>

/** How long a dev process has to be ready. */
export const DEV_STARTUP_TIMEOUT_MS = 60_000

/** Why the supervisor stopped a dev process that did not become ready. */
export interface DevTimeout {
  readonly kind: "startup"
  readonly message: string
  readonly remediation: string
}

const STARTUP_TIMED_OUT: DevTimeout = {
  kind: "startup",
  message: "Startup timed out.",
  remediation: "Edit a source file to retry.",
}

/** A dev process's startup deadline: its minute to say it is ready. */
export function startupDeadline(onExpired: (timeout: DevTimeout) => void): {
  observe(message: DevChildMessage): void
  clear(): void
} {
  const timer = setTimeout(() => onExpired(STARTUP_TIMED_OUT), DEV_STARTUP_TIMEOUT_MS)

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
    } else if (event.kind === "attached") {
      console.log(`[SixbDev] ▰ ${branchTitle(event.view)}`)
      const preview = previewLine(event.view)
      if (preview) console.log(`[SixbDev] Preview: ${preview}`)
    } else if (event.kind === "pushed") {
      console.log(`[SixbDev] ${pushedLine(event.commit)}`)
    } else if (event.kind === "ended") {
      console.error(`[SixbDev] ${event.message.replace(/^\[Sixb[A-Za-z]*\]\s*/, "")}`)
      if (event.remediation) console.error(`[SixbDev] ${event.remediation}`)
    } else {
      console.log(`[SixbDev] Handed ${event.name} back: ${handedBackLine(event.sandboxRuns)}.`)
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
  // The branch this computer holds, across every dev process; `opening` stops its attach.
  let session: DevBranchSession | null = null
  let sessionEnded = false
  // The developer, signed into the branch once its first dev process serves the app: the branch
  // keeps the session across restarts.
  let signedIn: Promise<void> | null = null
  // The branch's dev processes' lines: silent once the branch is no longer this computer's.
  let childOutput: BranchOutput | null = null
  // No dev process starts before the branch is this computer's: a save meanwhile waits for it.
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
        front?.listener.starting()
        // A branch's dev process is piped through its gate; the others print to the terminal.
        const output = childOutput ? "pipe" : "inherit"
        const proc = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          env: {
            ...process.env,
            ...session?.env,
            SIXB_DEV_CHILD: "1",
            SIXB_DEV_GENERATION: crypto.randomUUID(),
            SIXB_DEV_READY: "",
          },
          detached: process.platform !== "win32",
          stdio: ["ignore", output, output, "ipc"],
        })
        if (childOutput) {
          const gate = childOutput
          forwardLines(proc.stdout, (text) => gate.write(text, "stdout"))
          forwardLines(proc.stderr, (text) => gate.write(text, "stderr"))
        }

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
          if (message.type === "ready") {
            const ready = () => console.log(`[SixbDev] Ready (pid ${proc.pid}). Watching ${root}`)
            appWatched = "watchesApp" in message && message.watchesApp === true
            const app = servedApp(message)
            if (session && app && !signedIn) signedIn = signInToBranch(session, app)

            if (session) {
              // `sixb preview` signs browsers in here, and `sixb use` reaches the branch here with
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
            if (stopping || restarting) return
            const exited = () => {
              report(`Dev process exited (${code}). Waiting for source changes.`)
              front?.listener.exited(code)
            }
            // On a branch, it waits like an error: the branch's database going away ends it too.
            if (childOutput) {
              childOutput.report(() => {
                if (!stopping) exited()
              })
            } else exited()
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

  /** Hands the branch back once no dev process runs on it. */
  async function closeSession() {
    const held = session
    session = null
    if (!held) return

    await held.close()
    if (!sessionEnded)
      branchNews({ kind: "released", name: held.name, sandboxRuns: held.sandboxRuns })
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
    // A second ctrl+c quits at once: whatever held the first, the lease lapses within a minute.
    if (stopping && input.branch) process.exit(130)
    void shutdown().catch(fail)
  }

  /**
   * Opens the branch before the first dev process, and stops `sixb dev` once the branch is no
   * longer this computer's: taken over, or ended by production. False when `sixb dev` stopped
   * meanwhile, the branch handed back already.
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
      // Stopped while production prepared the branch: nothing to say, nothing held.
      if (opening.signal.aborted) return false
      throw error
    }

    if (stopping) {
      await opened.close()
      return false
    }

    session = opened
    childOutput = branchOutput({
      confirm: () => opened.confirm(),
      show: (text, stream) => {
        if (stream === "stderr") console.error(text)
        else console.log(text)
      },
    })
    canStart = true
    void opened.ended.then((reason) => {
      if (stopping) return
      sessionEnded = true
      // What the dev process says of losing the branch's database is not news: this is.
      childOutput?.close()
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

/** Hands `line` each whole line a stream writes. */
function forwardLines(stream: NodeJS.ReadableStream | null, line: (text: string) => void): void {
  if (!stream) return
  let buffered = ""
  stream.setEncoding("utf8")
  stream.on("data", (chunk: string) => {
    buffered += chunk
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const text of lines) line(text.replace(/\r$/, ""))
  })
  stream.on("end", () => {
    if (buffered) line(buffered)
    buffered = ""
  })
}

/** Where the dev process serves the app, from its ready message; `null` when it serves none. */
function servedApp(message: object): { readonly url: string; readonly apiOrigin: string } | null {
  if (!("app" in message) || typeof message.app !== "object" || message.app === null) return null
  const { url, apiOrigin } = message.app as { readonly url?: unknown; readonly apiOrigin?: unknown }
  return typeof url === "string" && typeof apiOrigin === "string" ? { url, apiOrigin } : null
}
