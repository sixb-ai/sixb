import { spawn } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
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
import { BRANCH_NAME_ENV } from "@sixb/core/internal/runtime"
import type { DevOptions } from "../commands/dev-runner"
import {
  type BranchAttachment,
  type BranchesApi,
  type BranchSummary,
  type LeaseRenewal,
  productionBranches,
} from "./branch-api"
import { attachWhenLoaded, holdLease, releaseLease } from "./branch-attachment"
import {
  assertServedHereOnly,
  type BrowserTopology,
  resolveBrowserTopology,
} from "./browser-topology"
import type { DevBranchEvent, DevBranchView } from "./dev-messages"
import { ENV_CONFIG_FILE, loadEnvConfig } from "./env-config"
import { errorRemediation, plainMessage, SixbCliError } from "./errors"

// `sixb dev --branch`, its supervisor's side: signed in to production as the developer, it attaches
// this computer to the branch and holds the lease for as long as it runs, across every restart of
// the dev process, and hands the branch back when it stops. Production gives it the lease and
// nothing else: it reads production's values from the project's env source itself, as the
// developer, and hands them to each dev process in memory. Nothing of them is written to disk.
//
// It plays production's part in the handover too: it draws the key the dev processes let people
// in with, and signs the developer in through it, as production does for a branch it runs.

/** What production's sign-in is read from in the environment: blank in every dev process. */
export const PRODUCTION_SIGN_IN_ENV = [
  "SIXB_API_URL",
  "SIXB_API_TOKEN",
  "SIXB_TOKEN",
  "SIXB_PROFILE",
] as const

/** What the supervisor holds while `sixb dev --branch` runs. */
export interface DevBranchSession {
  /** The git branch this computer holds. */
  readonly name: string
  /** Whether the branch's sandbox runs it once handed back, as production last said. */
  readonly sandboxRuns: boolean
  /**
   * Whether this computer still holds the branch, as production says now: asked when the dev
   * process starts failing, which may be the branch going to another computer.
   */
  confirm(): Promise<boolean>
  /** Variables every dev process starts with, over the supervisor's own. */
  readonly env: Readonly<Record<string, string>>
  /**
   * The one-time link that signs the developer into the branch, on the API at `apiOrigin`, where
   * a dev process serves it: good once, within a minute.
   */
  signIn(apiOrigin: string): Promise<string>
  /**
   * A dev process serves the branch, its app's API at `apiOrigin` where browsers reach it (null
   * without an app): `sixb preview` gets a link from the supervisor that signs one in there, and
   * `sixb use`'s commands are signed in to it, for as long as the branch's sessions last. A token
   * still good for a while is kept, and one is renewed before it runs out, whether or not a dev
   * process starts again meanwhile.
   */
  serving(apiOrigin: string | null): Promise<void>
  /** Settles once the branch went to someone else, or production ended this computer's run. */
  readonly ended: Promise<{ readonly message: string; readonly remediation?: string }>
  /** Hands the branch back. */
  close(): Promise<void>
}

export interface OpenDevBranchInput {
  readonly root: string
  readonly options: DevOptions
  /** The branch named after `--branch`, or `true` for the current git branch. */
  readonly branch: string | true
  readonly takeOver: boolean
  readonly signal: AbortSignal
  /** Where the session's news goes: the live footer or the plain lines. */
  readonly report: (event: DevBranchEvent) => void
  /** A failure the session keeps running through. */
  readonly warn: (text: string) => void
  /** Production's branches; signed in as the CLI's profile by default. */
  readonly api?: () => Promise<BranchesApi>
  /** Production's values, read as the developer; from the project's env source by default. */
  readonly productionValues?: (root: string) => Promise<Readonly<Record<string, string>>>
}

/**
 * Attaches this computer to the branch, with production's values read first: everything a dev
 * process needs to run on it. Every check that needs no production runs first, so a mistake costs
 * no attach.
 */
export async function openDevBranch(input: OpenDevBranchInput): Promise<DevBranchSession> {
  const name = input.branch === true ? await gitBranch(input.root) : input.branch
  assertLoopbackOnly(input.options)

  input.report({ kind: "waiting", text: "Reading production's values…" })
  const values = await untilAborted(
    (input.productionValues ?? readProductionValues)(input.root),
    input.signal
  )

  input.report({ kind: "waiting", text: `Attaching ${name} to this computer…` })
  const api = await untilAborted((input.api ?? productionBranches)(), input.signal)

  const attachment = await attachWhenLoaded({
    api,
    name,
    machine: machineName(),
    takeOver: input.takeOver,
    signal: input.signal,
    onProgress: ({ branch, elapsedMs }) =>
      input.report({ kind: "waiting", text: waitingText(branch, elapsedMs) }),
    onUnanswered: () =>
      input.report({ kind: "waiting", text: "Production didn't answer: asking again…" }),
  })

  // A push reaches the sandbox's checkout while this computer holds the branch: said, once each,
  // while its sandbox runs it.
  const pushes = pushWatch()
  const onRenewed = (renewal: LeaseRenewal) => {
    const commit = pushes.next(renewal)
    if (commit) input.report({ kind: "pushed", commit })
  }

  const lease = holdLease({
    api,
    attachment,
    onRenewed,
    onRetry: (error) =>
      input.warn(`Couldn't renew the branch's lease, trying again: ${plainMessage(error)}`),
  })
  let unmark: (() => Promise<void>) | null = null
  // What the dev processes let people in with: only this supervisor holds it.
  const key = randomBytes(32).toString("base64url")
  // Where `sixb preview` asks for another sign-in: the first link went once, within a minute.
  const door = signInDoor({ key, person: attachment.person })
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
        person: attachment.person,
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
    lease.stop()
    // `sixb use` sends the branch's commands to its preview again from now on.
    await unmark?.().catch(() => {})
    await releaseLease(api, attachment, input.warn)
  }

  try {
    // Stopped as production answered: the branch goes back at once.
    input.signal.throwIfAborted()

    // From now on its preview is paused: `sixb use <branch>` sends its commands here, where they
    // say so while the runtime starts.
    unmark = await markBranchHere(here)

    // Only for the screen: a listing that fails leaves the preview unsaid, nothing more.
    const branch = await api
      .list(AbortSignal.timeout(10_000))
      .then((listing) => listing.branches.find((candidate) => candidate.name === name))
      .catch(() => undefined)
    if (branch)
      pushes.start({ remoteCommit: branch.remoteCommit, sandboxRuns: branch.wanted === "running" })
    const view = branchView(attachment, branch, pushes.sandboxRuns)
    input.signal.throwIfAborted()
    input.report({ kind: "attached", view })

    return {
      name,
      get sandboxRuns() {
        return pushes.sandboxRuns
      },
      confirm: () => lease.confirm(),
      env: childEnv(name, attachment, values, key),
      signIn: (apiOrigin) => handOver({ apiOrigin, key, person: attachment.person }),
      serving: async (apiOrigin) => {
        door.serving(apiOrigin)
        await signInHere()
      },
      ended: lease.ended.then((error) => ({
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
 * Production's values, read from the project's env source as the developer: with their own
 * sign-in to it, never a server's token. A project without a source has none to give a branch.
 */
export async function readProductionValues(
  root: string
): Promise<Readonly<Record<string, string>>> {
  const source = (await loadEnvConfig(root))?.source
  if (!source) {
    throw new SixbCliError(
      `[SixbDev] \`sixb dev --branch\` runs the branch with production's values, read from the project's env source as you, and ${ENV_CONFIG_FILE} names none.`,
      {
        remediation:
          'Name it in sixb.env.ts, such as `source: doppler({ project: "shop" })` from @sixb/env-doppler, then run `sixb dev --branch` again.',
      }
    )
  }
  return source.read("prod")
}

/**
 * Variables a dev process of the branch starts with: production's values, then branch mode, as
 * production runs (`NODE_ENV=production`), the key it lets people in with, and production's
 * sign-in blanked. Blank, not deleted: each dev process is a new Bun process, which loads `.env*`
 * again and would fill a missing variable, never one that is set.
 */
export function childEnv(
  name: string,
  attachment: Pick<BranchAttachment, "copy">,
  values: Readonly<Record<string, string>>,
  key: string
): Record<string, string> {
  return {
    ...values,
    [BRANCH_NAME_ENV]: name,
    NODE_ENV: "production",
    [BRANCH_KEY_ENV]: key,
    [BRANCH_COPIED_AT_ENV]: attachment.copy.takenAt,
    ...Object.fromEntries(PRODUCTION_SIGN_IN_ENV.map((variable) => [variable, ""])),
  }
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
  readonly person: BranchAttachment["person"]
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
 * Where `sixb preview` asks this supervisor for a link that signs a browser into the branch as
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
        return Response.json({ error: "This sign-in is for `sixb preview`." }, { status: 401 })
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

/** Where the supervisor's sign-in answers `sixb preview`. */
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

/** Refuses to serve a branch beyond this computer: it serves production's data over plain http. */
export function assertLoopbackOnly(options: DevOptions): void {
  assertServedHereOnly(devTopology(options))
}

/** Where the dev processes serve: what they resolve from the same options. */
function devTopology(options: DevOptions): BrowserTopology {
  return resolveBrowserTopology({
    role: "dev",
    host: options.host,
    apiHost: options.apiHost,
    port: options.port,
    apiPort: options.apiPort,
    apiPublicOrigin: options.apiPublicOrigin,
    appPublicOrigin: options.appPublicOrigin,
  })
}

/** The local API at the loopback address it binds, which needs no name resolved. */
function localApiOrigin(topology: BrowserTopology): string {
  const host = topology.apiHost.includes(":") ? `[${topology.apiHost}]` : topology.apiHost
  return `http://${host}:${topology.apiPort}`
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
 * How long a branch may wait for production's branch worker before it is said: a worker takes a
 * new one within seconds, as the Console's own wait does.
 */
const WORKER_WAIT_MS = 60_000

/** What production does while this computer waits for the branch's data, in words. */
export function waitingText(branch: BranchSummary, elapsedMs: number): string {
  const waited = elapsedMs >= 5_000 ? ` ${Math.round(elapsedMs / 1000)} s` : ""
  if (!branch.claimed && elapsedMs >= WORKER_WAIT_MS) {
    return `Waiting for production's branch worker…${waited} Check production's orchestrator: it starts the branch worker, and its output says why none runs.`
  }
  return `Copying production's data…${waited}`
}

/** What the screen shows of the branch once this computer holds it. */
function branchView(
  attachment: BranchAttachment,
  branch: BranchSummary | undefined,
  sandboxRuns: boolean
): DevBranchView {
  return {
    name: attachment.branch,
    takenAt: attachment.copy.takenAt,
    previewUrl: branch?.previewUrl ?? null,
    sandboxRuns,
  }
}

/**
 * Where production last read the git branch's remote, and whether the branch's sandbox runs it
 * once this computer lets go.
 */
export interface RemoteHead {
  readonly remoteCommit: string | null
  readonly sandboxRuns: boolean
}

/**
 * The git branch's pushes, as production says where its remote stands: each new commit once,
 * while the branch's sandbox runs it, which runs that commit once handed back. Where it stood as
 * this computer took the branch is no news; nor is the first answer when production's listing did
 * not say, or a commit production does not give.
 */
export function pushWatch(): {
  /** Where the remote stood as this computer took the branch. */
  start(remote: RemoteHead): void
  /** The commit pushed since production last said, or null. */
  next(remote: RemoteHead): string | null
  /** Whether the branch's sandbox runs it once handed back, as production last said. */
  readonly sandboxRuns: boolean
} {
  let sandboxRuns = false
  // Undefined until production said; null before the first push.
  let last: string | null | undefined

  return {
    start(remote) {
      sandboxRuns = remote.sandboxRuns
      if (last === undefined) last = remote.remoteCommit
    },
    next(remote) {
      sandboxRuns = remote.sandboxRuns
      const commit = remote.remoteCommit
      if (commit === null || commit === last) return null

      const known = last !== undefined
      last = commit
      return known && sandboxRuns ? commit : null
    },
    get sandboxRuns() {
      return sandboxRuns
    },
  }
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
