import { spawn } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  branchRunnerHere,
  CliError,
  currentGitBranch,
  HERE_SIGN_IN_SECRET_HEADER,
  machineName,
  markBranchHere,
} from "@sixb/cli"
import {
  BRANCH_COPIED_AT_ENV,
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  BRANCH_HANDOVER_TOKEN_PATH,
  BRANCH_KEY_ENV,
  BRANCH_KEY_HEADER,
} from "@sixb/core/internal/branches"
import { branchModeEnv } from "@sixb/core/internal/runtime"
import type { DevOptions } from "../commands/dev-runner"
import {
  type BranchesApi,
  type CopyOpened,
  type CopySummary,
  productionBranches,
} from "./branch-api"
import { closeCopy, keepCopyOpen, openCopyWhenMade } from "./branch-copy"
import { type BranchValues, readBranchValues } from "./branch-values"
import {
  assertServedHereOnly,
  type BrowserTopology,
  resolveBrowserTopology,
} from "./browser-topology"
import type { DevBranchEvent } from "./dev-messages"
import { absentOnBranch } from "./env-config"
import { errorRemediation, plainMessage, SixbCliError } from "./errors"

// `sixb dev --branch`, its supervisor's side: signed in to production as the developer, it opens
// their own copy of production's data on the branch, and keeps it open for as long as it runs,
// across every restart of the dev process. Production gives it the copy's name and login, and no
// variable: it reads production's values from the project's source, as the developer, and hands them
// to each dev process in memory. Nothing of them is written to disk.
//
// It plays production's part in the handover too: it draws the key the dev processes let people
// in with, and signs the developer in through it, as production does for a branch it runs.

/** What production's sign-in is read from in the environment: no dev process gets it. */
export const PRODUCTION_SIGN_IN_ENV = [
  "SIXB_API_URL",
  "SIXB_API_TOKEN",
  "SIXB_TOKEN",
  "SIXB_PROFILE",
] as const

/**
 * Where production is served, and by whom. The branch is served here, as this computer sets these:
 * production's never reach it.
 */
const PRODUCTION_ADDRESS_ENV: ReadonlySet<string> = new Set([
  "SIXB_PUBLIC_ORIGIN",
  "SIXB_ALLOWED_ORIGINS",
  "SIXB_SHARE_PUBLIC_ORIGIN",
  "SIXB_TRUSTED_PROXIES",
])

/** What the supervisor holds while `sixb dev --branch` runs. */
export interface DevBranchSession {
  /** The git branch this computer runs. */
  readonly name: string
  /**
   * Whether this computer still has its copy, as production says now: asked when the dev process
   * starts failing, which may be the copy going away.
   */
  confirm(): Promise<boolean>
  /** Variables every dev process starts with, over the supervisor's own: undefined for without. */
  readonly env: Readonly<Record<string, string | undefined>>
  /**
   * The one-time link that signs the developer into the branch, on the API at `apiOrigin`, where
   * a dev process serves it: good once, within a minute.
   */
  signIn(apiOrigin: string): Promise<string>
  /**
   * A dev process serves the branch, its app's API at `apiOrigin` where browsers reach it (null
   * without an app): `sixb preview --local` gets a link from the supervisor that signs one in there, and
   * `sixb use`'s commands are signed in to it, for as long as the branch's sessions last. A token
   * still good for a while is kept, and one is renewed before it runs out, whether or not a dev
   * process starts again meanwhile.
   */
  serving(apiOrigin: string | null): Promise<void>
  /** Settles once production closed the copy under this computer. */
  readonly ended: Promise<{ readonly message: string; readonly remediation?: string }>
  /** Leaves the copy, which keeps its data. */
  close(): Promise<void>
}

export interface OpenDevBranchInput {
  readonly root: string
  readonly options: DevOptions
  /** The branch named after `--branch`, or `true` for the current git branch. */
  readonly branch: string | true
  /** Takes a new copy of production's data first: what was written to the old one is discarded. */
  readonly refresh: boolean
  readonly signal: AbortSignal
  /** Where the session's news goes: the live footer or the plain lines. */
  readonly report: (event: DevBranchEvent) => void
  /** A failure the session keeps running through. */
  readonly warn: (text: string) => void
  /** Production's branches; signed in as the CLI's profile by default. */
  readonly api?: () => Promise<BranchesApi>
  /** What the branch runs with, read as the developer; production's values by default. */
  readonly values?: (root: string) => Promise<BranchValues>
}

/**
 * Opens the developer's copy on the branch, with production's values read first: everything a dev
 * process needs to run on it. Every check that needs no production runs first, so a mistake costs
 * no copy.
 */
export async function openDevBranch(input: OpenDevBranchInput): Promise<DevBranchSession> {
  const name = input.branch === true ? await gitBranch(input.root) : input.branch
  assertLoopbackOnly(input.options)

  input.report({ kind: "waiting", text: "Reading production's values…" })
  const { values, absent } = await untilAborted(
    (input.values ?? readBranchValues)(input.root),
    input.signal
  )
  if (absent.length > 0) input.warn(absentOnBranch(absent))

  input.report({ kind: "waiting", text: `Opening your copy of ${name}…` })
  const api = await untilAborted((input.api ?? productionBranches)(), input.signal)
  await assertNotRunningHere(api.apiUrl, name)

  const opened = await openCopyWhenMade({
    api,
    name,
    machine: machineName(),
    refresh: input.refresh,
    signal: input.signal,
    onProgress: ({ copy, elapsedMs }) =>
      input.report({ kind: "waiting", text: waitingText(copy, elapsedMs) }),
    onUnanswered: () =>
      input.report({ kind: "waiting", text: "Production didn't answer: asking again…" }),
  })

  const kept = keepCopyOpen({
    api,
    opened,
    onRetry: (error) =>
      input.warn(`Couldn't tell production this run goes on, trying again: ${plainMessage(error)}`),
  })
  let ended = false
  void kept.closed.then(() => {
    ended = true
  })

  let unmark: (() => Promise<void>) | null = null
  // What the dev processes let people in with: only this supervisor holds it.
  const key = randomBytes(32).toString("base64url")
  // Where `sixb preview --local` asks for another sign-in: the first link went once, within a minute.
  const door = signInDoor({ key, person: opened.person })
  // Where `sixb use` sends the branch's commands meanwhile, and the token it signs them in with.
  const hereOrigin = localApiOrigin(devTopology(input.options))
  const here = {
    productionApiUrl: api.apiUrl,
    branch: name,
    apiOrigin: hereOrigin,
    signIn: door.signIn,
  }
  let hereToken: { readonly value: string; readonly expiresAt: string } | null = null
  let renewal: ReturnType<typeof setTimeout> | undefined
  let closed = false

  /** Signs `sixb use` in, unless its token has a while left, and renews it before it runs out. */
  const signInHere = async () => {
    clearTimeout(renewal)
    if (!hereToken || Date.parse(hereToken.expiresAt) - Date.now() <= HERE_TOKEN_MARGIN_MS) {
      hereToken = await cliToken({
        apiOrigin: hereOrigin,
        key,
        person: opened.person,
        clientName: `sixb use on ${machineName()}`,
      })
      if (closed) return
      unmark = await markBranchHere({ ...here, token: hereToken })
    }

    const due = Date.parse(hereToken.expiresAt) - HERE_TOKEN_MARGIN_MS - Date.now()
    renewWithin(Math.max(due, 0))
  }
  const renewWithin = (delayMs: number) => {
    clearTimeout(renewal)
    if (closed) return
    renewal = setTimeout(() => {
      signInHere().catch((error: unknown) => {
        input.warn(`Couldn't renew \`sixb use\`'s sign-in, trying again: ${plainMessage(error)}`)
        renewWithin(HERE_RENEW_RETRY_MS)
      })
    }, delayMs)
  }

  const close = async () => {
    closed = true
    clearTimeout(renewal)
    door.stop()
    kept.stop()
    // `sixb use` sends the branch's commands to its preview again from now on.
    await unmark?.().catch(() => {})
    // Once production ended the run, or stopped answering this sign-in, there is nothing to tell it.
    if (!ended) await closeCopy(api, opened, input.warn)
  }

  try {
    // Stopped as production answered: the copy is closed at once.
    input.signal.throwIfAborted()

    // From now on `sixb use <branch>` sends its commands here, where they say so while the runtime
    // starts.
    unmark = await markBranchHere(here)
    input.signal.throwIfAborted()
    input.report({ kind: "opened", view: { name, takenAt: opened.takenAt } })

    return {
      name,
      confirm: () => kept.confirm(),
      env: childEnv(opened, values, key),
      signIn: (apiOrigin) => handOver({ apiOrigin, key, person: opened.person }),
      serving: async (apiOrigin) => {
        door.serving(apiOrigin)
        await signInHere()
      },
      ended: kept.closed.then((error) => ({
        message: error.message,
        ...(errorRemediation(error) ? { remediation: errorRemediation(error) } : {}),
      })),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Variables a dev process of the branch starts with: production's values, then branch mode, as
 * production runs (`NODE_ENV=production`) and the key it lets people in with, but not
 * production's sign-in nor its address. The project's `.env*` files are `sixb dev`'s: neither the
 * dev process nor what it starts loads them, or they would fill what the branch runs without.
 */
export function childEnv(
  opened: Pick<CopyOpened, "branch" | "copy" | "login" | "takenAt">,
  values: BranchValues["values"],
  key: string
): Record<string, string | undefined> {
  const elsewhere = Object.entries(values).filter(([name]) => !PRODUCTION_ADDRESS_ENV.has(name))

  return {
    ...Object.fromEntries(elsewhere),
    ...branchModeEnv({
      branch: { name: opened.branch, copy: opened.copy },
      login: opened.login,
    }),
    NODE_ENV: "production",
    [BRANCH_KEY_ENV]: key,
    [BRANCH_COPIED_AT_ENV]: opened.takenAt,
    BUN_OPTIONS: [
      ...withoutEnvFiles((process.env.BUN_OPTIONS ?? "").split(/\s+/).filter(Boolean)),
      "--no-env-file",
    ].join(" "),
    ...Object.fromEntries(PRODUCTION_SIGN_IN_ENV.map((variable) => [variable, undefined])),
  }
}

/** Bun's own options but for the `.env` files they name: `--env-file=<path>`, or in two words. */
export function withoutEnvFiles(options: readonly string[]): string[] {
  return options.filter(
    (option, index) =>
      option !== "--env-file" &&
      !option.startsWith("--env-file=") &&
      options[index - 1] !== "--env-file"
  )
}

/** How long the dev process has to prepare a sign-in. */
const HANDOVER_TIMEOUT_MS = 10_000

/** `sixb use`'s token is replaced once it has less than this left. */
export const HERE_TOKEN_MARGIN_MS = 30 * 60_000

/** How long a renewal of `sixb use`'s token that failed waits before it tries again. */
export const HERE_RENEW_RETRY_MS = 60_000

interface HandoverInput {
  readonly apiOrigin: string
  readonly key: string
  readonly person: CopyOpened["person"]
}

/**
 * Asks the dev process, with its key, for a one-time code for `person`, as production asks a
 * branch it runs: the link that trades it, on the dev process's API, signs one browser in as them.
 */
export async function handOver(input: HandoverInput): Promise<string> {
  const code = await handoverCode(input)

  const link = new URL(BRANCH_HANDOVER_SIGN_IN_PATH, input.apiOrigin)
  link.searchParams.set("code", code)
  return link.toString()
}

/**
 * Where `sixb preview --local` asks this supervisor for a link that signs a browser into the branch as
 * `person`, on the API a dev process serves, as production's Console asks production: on this
 * computer's loopback only, and only with the secret in the here-file, which only its owner reads.
 */
export function signInDoor(input: {
  readonly key: string
  readonly person: HandoverInput["person"]
}): {
  readonly signIn: { readonly url: string; readonly secret: string }
  /** Where browsers reach the API of the app a dev process serves now: null without an app. */
  serving(apiOrigin: string | null): void
  stop(): void
} {
  const secret = randomBytes(32).toString("base64url")
  let apiOrigin: string | null = null

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.method !== "POST" || new URL(request.url).pathname !== HERE_SIGN_IN_PATH) {
        return Response.json({ error: "Not found." }, { status: 404 })
      }
      if (!sameSecret(request.headers.get(HERE_SIGN_IN_SECRET_HEADER), secret)) {
        return Response.json(
          { error: "This sign-in is for `sixb preview --local`." },
          { status: 401 }
        )
      }
      if (!apiOrigin) {
        return Response.json(
          { error: "no app of the branch serves on this computer yet." },
          { status: 503 }
        )
      }

      try {
        return Response.json({
          url: await handOver({ apiOrigin, key: input.key, person: input.person }),
        })
      } catch (error) {
        return Response.json({ error: plainMessage(error) }, { status: 502 })
      }
    },
  })

  return {
    signIn: { url: `http://127.0.0.1:${server.port}${HERE_SIGN_IN_PATH}`, secret },
    serving: (origin) => {
      apiOrigin = origin
    },
    stop: () => void server.stop(true),
  }
}

/** Where the supervisor's sign-in answers `sixb preview --local`. */
const HERE_SIGN_IN_PATH = "/sign-in"

/** Whether `given` is `secret`, compared in constant time. */
function sameSecret(given: string | null, secret: string): boolean {
  const left = createHash("sha256")
    .update(given ?? "")
    .digest()
  const right = createHash("sha256").update(secret).digest()
  return given !== null && timingSafeEqual(left, right)
}

/** A branch CLI token for `person`, from a code the dev process prepared, as `sixb use` gets one. */
async function cliToken(
  input: HandoverInput & { readonly clientName: string }
): Promise<{ readonly value: string; readonly expiresAt: string }> {
  const code = await handoverCode(input)
  const answer = await answerOf(
    await fetch(new URL(BRANCH_HANDOVER_TOKEN_PATH, input.apiOrigin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, clientName: input.clientName }),
      redirect: "error",
      signal: AbortSignal.timeout(HANDOVER_TIMEOUT_MS),
    })
  )
  if (typeof answer.token !== "string" || typeof answer.expiresAt !== "string") {
    throw new SixbCliError("[SixbDev] The branch gave `sixb use` no token.")
  }
  return { value: answer.token, expiresAt: answer.expiresAt }
}

async function handoverCode(input: HandoverInput): Promise<string> {
  const answer = await answerOf(
    await fetch(new URL(BRANCH_HANDOVER_PREPARE_PATH, input.apiOrigin), {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: input.key },
      body: JSON.stringify(input.person),
      redirect: "error",
      signal: AbortSignal.timeout(HANDOVER_TIMEOUT_MS),
    })
  )
  if (typeof answer.code !== "string") {
    throw new SixbCliError("[SixbDev] The branch did not let you in: it gave no code.")
  }
  return answer.code
}

/** A handover route's answer, or its refusal in words. */
async function answerOf(response: Response): Promise<Record<string, unknown>> {
  const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null
  if (response.ok && answer) return answer

  const reason = typeof answer?.error === "string" ? answer.error : `HTTP ${response.status}`
  throw new SixbCliError(`[SixbDev] The branch did not let you in: ${reason}`)
}

/** Opens a URL in the default browser: whether something opened it. */
export function openInBrowser(url: string): Promise<boolean> {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]

  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" })
    child.once("error", () => resolve(false))
    child.once("exit", (code) => resolve(code === 0))
  })
}

/**
 * Refuses a second run of the branch on this computer. Production would take it for the first one
 * started again after a crash, and give it the copy: both would write on it until the first one's
 * next word, which stops it.
 */
async function assertNotRunningHere(productionApiUrl: string, branch: string): Promise<void> {
  const pid = await branchRunnerHere(productionApiUrl, branch)
  if (pid === null) return

  throw new SixbCliError(`[SixbDev] This computer runs ${branch} already (pid ${pid}).`, {
    remediation:
      "Open it with `sixb preview --local`, or stop that `sixb dev --branch` before you run it again.",
  })
}

/** Refuses to serve a branch beyond this computer: it serves production's data over plain http. */
export function assertLoopbackOnly(options: DevOptions): void {
  assertServedHereOnly(devTopology(options))
}

/** Where the dev processes serve: what they resolve from the same options. */
function devTopology(options: DevOptions): BrowserTopology {
  return resolveBrowserTopology({
    role: "dev",
    host: options.host,
    port: options.port,
    publicOrigin: options.publicOrigin,
  })
}

/** The local server at the loopback address it binds, which needs no name resolved. */
function localApiOrigin(topology: BrowserTopology): string {
  const host = topology.host.includes(":") ? `[${topology.host}]` : topology.host
  return `http://${host}:${topology.port}`
}

/** `work`, or the signal's reason as soon as it aborts: an answer that never comes holds nothing. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)

    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/**
 * How long a copy may wait for production's branch worker before it is said: a worker takes one
 * within seconds, as the Console's own wait does.
 */
const WORKER_WAIT_MS = 60_000

/** What production does while this computer waits for its copy, in words. */
export function waitingText(copy: CopySummary, elapsedMs: number): string {
  const waited = elapsedMs >= 5_000 ? ` ${Math.round(elapsedMs / 1000)} s` : ""
  const unclaimed = copy.data.state === "copying" && copy.data.startedAt === null
  if (unclaimed && elapsedMs >= WORKER_WAIT_MS) {
    return `Waiting for production's branch worker…${waited} Check that 'sixb serve worker branches' runs next to production.`
  }
  return `Copying production's data…${waited}`
}

/** The git branch checked out in `root`, or why there is none, as `sixb dev` says it. */
async function gitBranch(root: string): Promise<string> {
  try {
    return await currentGitBranch(root)
  } catch (error) {
    if (!(error instanceof CliError)) throw error
    throw new SixbCliError(`[SixbCLI] ${error.message}`, {
      ...(error.body.hint ? { remediation: error.body.hint } : {}),
    })
  }
}
