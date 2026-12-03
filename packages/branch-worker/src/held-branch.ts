import { posix } from "node:path"
import {
  type Sandbox,
  type SandboxFactory,
  type SandboxNetworkPolicy,
  SandboxNotRunningError,
  type SandboxProcess,
  type SandboxRequestCredential,
  type SandboxSessionOptions,
  type SixbHostView,
} from "@sixb/core"
import {
  BRANCH_CHECKOUT_MARK,
  BRANCH_COPIED_AT_ENV,
  BRANCH_DEPENDENCY_FILES,
  BRANCH_INSTALL_COMMAND,
  BRANCH_KEY_ENV,
  BRANCH_KEY_HEADER,
  BRANCH_PORT_ENV,
  BRANCH_PRODUCTION_ORIGIN_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  BRANCH_RUNTIME_COMMAND,
  BRANCH_STATUS_PATH,
  type BranchEndpoint,
  branchCheckout,
  branchPreviewOrigin,
  dropBranchData,
  liveAttachment,
  parseBranchRuntimeStatus,
  providerEndpointsOf,
  revokedAttachment,
  sourceGitUrl,
} from "@sixb/core/internal/branches"
import { reportBranchFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure } from "@sixb/core/internal/errors"
import { modelOriginsOf } from "@sixb/core/internal/model-origins"
import { BRANCH_NAME_ENV } from "@sixb/core/internal/runtime"
import { waitUnlessAborted } from "@sixb/core/internal/workers"
import { SandboxStateUnavailableError, SandboxStillRunningError } from "@sixb/core/sandboxes"
import type {
  HostedBranchChanges,
  HostedBranchNotice,
  HostedBranchRecord,
  HostedBranchStorage,
} from "@sixb/core/storage"
import { copyBranchData } from "./copy"
import { branchNetwork, type ResolveHost } from "./network"
import { freeRuntimePort } from "./ports"
import { authorizeSourceRead } from "./source-auth"

/** How often an owner looks at its branch. */
export const BRANCH_TICK_MS = 3_000
/** How long a claim on a branch lasts unless its owner renews it. */
export const BRANCH_LEASE_MS = 60_000
/** A branch nobody reaches for this long stops. */
export const BRANCH_IDLE_MS = 20 * 60_000

/** The lease is renewed this often, apart from the ticks: a copy or a checkout can outlast it. */
const HEARTBEAT_MS = BRANCH_LEASE_MS / 3
/**
 * A step that destroys what the branch has runs only while the lease holds at least this long:
 * a worker back from a pause may find another worker running the branch.
 */
const FENCE_MS = 15_000
/** How far each push of the provider's deadline reaches, and so how often it is pushed. */
const KEEP_ALIVE_MS = 10 * 60_000
/** How long a started runtime may take to answer before the branch counts as failed. */
const ANSWER_DEADLINE_MS = 3 * 60_000
/** Source credentials are renewed this long before they expire. */
const CREDENTIALS_MARGIN_MS = 5 * 60_000
/** How long each step of a checkout may take, and a reinstall after a push. */
const INSTALL_TIMEOUT_MS = 10 * 60_000
/**
 * How long a branch waits for the last session of its saved sandbox to stop: that session's
 * worker died holding it, and its provider ends it once its last push of the deadline runs out.
 */
const RESUME_WAIT_MS = KEEP_ALIVE_MS + 2 * 60_000
/** How often it asks again meanwhile. */
const RESUME_RETRY_MS = 15_000
/**
 * A delete or an expiry that failed is tried again after this long, not at the next tick: the
 * worker keeps its name on the row until then, so no worker claims it before.
 */
const RETRY_MS = 2 * 60_000
/** A runtime that keeps exiting is started again after 5 s, then twice as long, up to 5 min. */
const RESTART_BACKOFF_MS = { first: 5_000, max: 5 * 60_000 } as const

export interface HeldBranchSettings {
  readonly owner: string
  readonly appPublicOrigin: string | undefined
  /** The values production started with, which each branch's runtime starts with too. */
  readonly productionEnv: () => Promise<Readonly<Record<string, string>>>
  /** What a branch's sandbox reaches beyond its defaults. */
  readonly allow: readonly BranchEndpoint[]
  /** How a TCP endpoint's host becomes addresses. Default: the system's resolver. */
  readonly resolve?: ResolveHost
}

/** What a branch nobody runs says of itself. */
export const STOPPED: HostedBranchChanges = {
  state: "stopped",
  url: null,
  generation: null,
  owner: null,
  leaseExpiresAt: null,
}

const MACHINE_ENDED: HostedBranchNotice = {
  code: "machine-ended",
  message: "Its machine reached its provider's time limit, so it stopped. Open it to go on.",
}

class LostBranchError extends Error {}

/**
 * One worker's hold on one branch: its copy, its sandbox, its runtime and the lease on its row.
 * A timer renews the lease beside the work, whatever it is doing, and lets the branch go when it
 * cannot renew it in time, as another worker may hold it then.
 */
export class HeldBranch {
  private readonly branches: HostedBranchStorage
  /** Ends what the hold does: the worker is stopping or draining, or the hold lost the branch. */
  private readonly controller = new AbortController()
  /**
   * The row as this hold last read or wrote it: what it decides on. The heartbeat keeps
   * `branch` fresh for its revision, and never moves this, so a delete it brings is still news
   * to `write`.
   */
  private decidedOn: HostedBranchRecord
  /** Whether the hold ended because another worker may hold the branch now. */
  private lost = false
  private sandbox: Sandbox | undefined
  /** The network policy the sandbox has now, as the worker last gave it. */
  private network: SandboxNetworkPolicy | undefined
  private runtime: { readonly process: SandboxProcess; exited: boolean } | undefined
  private url: string | undefined
  private credentials:
    | {
        readonly requests: readonly SandboxRequestCredential[]
        readonly expiresAt: Date
        revoke(): Promise<void>
      }
    | undefined
  private productionValues: Readonly<Record<string, string>> = {}
  private notices: readonly HostedBranchNotice[] = []
  /** The commit the sandbox's checkout is at, as far as this hold knows. */
  private checkedOut: string | null = null
  /** Until when the lease is known to be this hold's. */
  private leaseUntil: number
  private startedAt = 0
  private answered = false
  private requestsSeen = 0
  private restarts = 0
  private restartAt = 0
  private keptAliveAt = 0
  /**
   * The lease of the machine running the branch, while one does (`sixb dev --branch`): the
   * sandbox's runtime stays stopped until it ends.
   */
  private attachedTo: string | null = null
  private renewing: Promise<void> | undefined

  constructor(
    private readonly host: SixbHostView,
    private readonly settings: HeldBranchSettings,
    private branch: HostedBranchRecord,
    /** Aborts when the worker stops or drains: the hold puts the branch back for the next one. */
    private readonly stopping: AbortSignal
  ) {
    this.branches = host.storage.hostedBranches as HostedBranchStorage
    this.decidedOn = branch
    this.leaseUntil = branch.leaseExpiresAt?.getTime() ?? 0
    if (stopping.aborted) this.controller.abort()
    stopping.addEventListener("abort", () => this.controller.abort(), { once: true })
  }

  private get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Works toward what the branch's row wants until it lets the branch go. */
  async life(): Promise<void> {
    const heartbeat = setInterval(() => void this.renewLease(), HEARTBEAT_MS)
    try {
      if (this.branch.wanted === "deleted") return await this.teardown()

      await this.open()
      while (!this.signal.aborted) {
        if (await this.tick()) return
        await waitUnlessAborted(BRANCH_TICK_MS, this.signal)
      }

      // The worker is stopping, or lost the branch: its sandbox keeps its state for the next.
      await this.read()
      await this.close({})
    } catch (error) {
      await this.failed(error)
    } finally {
      clearInterval(heartbeat)
      await this.renewing
    }
  }

  /** Deletes the copy of a branch unopened for too long. Its next open takes a new one. */
  async expire(): Promise<void> {
    try {
      await this.fence()
      await dropBranchData(this.host, this.branch.name)
      if (this.branch.sandbox) await destroySaved(this.host, this.branch.sandbox)
      await this.write({ ...STOPPED, data: null, sandbox: null, port: null })
    } catch (error) {
      console.error(`[SixbBranchWorker] Branch '${this.branch.name}' kept its expired copy.`, error)
      await this.write({ leaseExpiresAt: new Date(Date.now() + RETRY_MS) }).catch(() => {})
    }
  }

  /** Lets the branch go after `error`, saying what became of it. */
  private async failed(error: unknown): Promise<void> {
    if (error instanceof LostBranchError || this.lost) {
      await this.release()
      return
    }

    // The worker stopped it mid-step: it goes back as any stop puts it, for the next worker.
    if (this.stopping.aborted) {
      await this.close({}).catch(async (closing: unknown) => {
        console.error(
          `[SixbBranchWorker] Could not put branch '${this.branch.name}' back.`,
          closing
        )
        await this.release()
      })
      return
    }

    await this.release()

    // A delete that failed stays wanted: a claim tries it again once the lease, held a while
    // longer, lapses.
    if (this.branch.wanted === "deleted") {
      console.error(`[SixbBranchWorker] Branch '${this.branch.name}' is not deleted yet.`, error)
      await this.write({
        leaseExpiresAt: new Date(Date.now() + RETRY_MS),
        error: { message: errorMessage(error) },
      }).catch(() => {})
      return
    }

    // Its provider ended the machine, at its time limit: the branch stops, and says why.
    if (error instanceof SandboxNotRunningError) {
      await this.write({
        ...STOPPED,
        wanted: "stopped",
        notices: [...this.notices.filter((notice) => notice !== MACHINE_ENDED), MACHINE_ENDED],
      }).catch(() => {})
      return
    }

    // It stays failed until someone opens it again: the project hears of it as of any failure.
    reportBranchFailure(this.host, error, {
      projectId: this.host.id,
      branch: this.branch.name,
      failure: captureSixbFailure(error, {
        allowedCodes: ["internal.unexpected"],
        defaultCode: "internal.unexpected",
      }),
    })
    await this.write({
      ...STOPPED,
      wanted: "stopped",
      state: "failed",
      error: { message: errorMessage(error) },
    }).catch(() => {})
  }

  /**
   * Pushes the lease out, whatever the hold is doing. A row another worker holds now ends the
   * hold; so does a lease it could not renew before it ran out, as another worker may take the
   * branch then: the hold stops acting on it.
   */
  private renewLease(): Promise<void> {
    this.renewing ??= (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const row = await this.branches.get({ projectId: this.host.id, name: this.branch.name })
          if (!row || row.owner !== this.settings.owner) {
            this.lose()
            return
          }

          const until = Date.now() + BRANCH_LEASE_MS
          const renewed = await this.branches.update(
            { projectId: this.host.id, name: row.name, revision: row.revision, at: new Date() },
            { leaseExpiresAt: new Date(until) }
          )
          if (renewed) {
            this.leaseUntil = until
            if (renewed.revision > this.branch.revision) this.branch = renewed
            return
          }
        }
      } catch (error) {
        console.error(
          `[SixbBranchWorker] Could not renew the lease on '${this.branch.name}'.`,
          error
        )
      } finally {
        this.renewing = undefined
      }

      if (Date.now() + HEARTBEAT_MS >= this.leaseUntil) {
        console.error(
          `[SixbBranchWorker] The lease on '${this.branch.name}' runs out unrenewed: letting the branch go.`
        )
        this.lose()
      }
    })()
    return this.renewing
  }

  /**
   * Goes on only while this hold owns the branch, for long enough: right before each step that
   * destroys what the branch has, its data or its sandbox. A worker paused past its
   * lease (a machine asleep) wakes to I/O that runs before its heartbeat: renewing first tells
   * it whether another worker took the branch meanwhile.
   */
  private async fence(): Promise<void> {
    this.signal.throwIfAborted()
    if (Date.now() + FENCE_MS < this.leaseUntil) return

    await this.renewLease()
    this.signal.throwIfAborted()
    if (Date.now() + FENCE_MS >= this.leaseUntil) throw new LostBranchError()
  }

  /** Ends the hold: another worker may hold the branch now, so it touches nothing more. */
  private lose(): void {
    this.lost = true
    this.controller.abort()
  }

  /** Returns whether this owner is done with the branch. */
  private async tick(): Promise<boolean> {
    const branch = await this.read()
    const now = Date.now()

    if (branch.wanted === "deleted") {
      await this.stopRuntime()
      await this.teardown()
      return true
    }
    if (branch.wanted === "stopped") {
      await this.close({})
      return true
    }
    // A machine running the branch uses it: it never stops idle meanwhile. A lease production
    // revoked holds the branch too, until it expires or the machine releases it: the machine runs
    // on the branch's data until its next renewal tells it, so no new copy replaces that data yet.
    const attachment = liveAttachment(branch, now) ?? revokedAttachment(branch, now)
    if (!attachment && now - branch.lastSeenAt.getTime() > BRANCH_IDLE_MS) {
      await this.close({ wanted: "stopped" })
      return true
    }
    // A machine running the branch needs no sandbox: one that ended stops the branch only once
    // its lease ends, when the sandbox would run it again.
    if (!attachment && this.sandbox && this.sandbox.status !== "running") {
      throw new SandboxNotRunningError(`[SixbBranchWorker] The sandbox of '${branch.name}' ended.`)
    }

    if (now - this.keptAliveAt > KEEP_ALIVE_MS / 2) {
      this.keptAliveAt = now
      await this.sandbox?.keepAlive?.(KEEP_ALIVE_MS).catch((error: unknown) => {
        console.error(`[SixbBranchWorker] Could not keep branch '${branch.name}' alive.`, error)
      })
    }
    await this.renewCredentials(now)

    if (attachment) await this.attach(attachment.id)
    else if (this.attachedTo) await this.handBack()

    if (!this.attachedTo && this.needsCopy()) {
      // A new copy replaces the old one whole: what the branch wrote goes with it.
      await this.stopRuntime()
      if (await this.copy()) await this.startRuntime()
    }

    // A push reaches the checkout either way: the sandbox's runtime starts on it at its next start.
    if (branch.remoteCommit && branch.remoteCommit !== this.checkedOut) await this.pull(branch)
    if (this.attachedTo) return false

    await this.restartExited(now)
    await this.report(now)
    return false
  }

  /**
   * A machine holds the branch: the sandbox's runtime stops, its sandbox stays. The machine runs
   * on the branch's same data, so the branch holds one runtime: its own, from here.
   */
  private async attach(id: string): Promise<void> {
    const first = this.attachedTo === null
    this.attachedTo = id
    if (!first) return

    await this.stopRuntime()
    this.restartAt = 0
    await this.write({ state: "stopped", generation: null, error: null })
  }

  /**
   * The machine's lease ended, released or lapsed: the sandbox's runtime starts again, on the last
   * push. A lapsed lease is written away first, over the revision read, so a renewal that comes
   * late is refused rather than run the branch twice. A lease taken meanwhile stands, and the
   * next tick sees it.
   */
  private async handBack(): Promise<void> {
    const branch = await this.read()
    if (liveAttachment(branch)) return

    // Its idle time starts now, and the sandbox's runtime is on its way.
    const now = new Date()
    const handedBack = await this.branches.update(
      { projectId: this.host.id, name: branch.name, revision: branch.revision, at: now },
      { attachment: null, lastSeenAt: now, state: "starting" }
    )
    // Moved on meanwhile: the next tick looks again.
    if (!handedBack) return
    this.branch = handedBack
    this.decidedOn = handedBack
    this.attachedTo = null

    if (this.sandbox && this.sandbox.status !== "running") {
      throw new SandboxNotRunningError(`[SixbBranchWorker] The sandbox of '${branch.name}' ended.`)
    }
    if (!this.needsCopy()) await this.startRuntime()
  }

  private async open(): Promise<void> {
    const { host } = this
    const sandboxes = host.sandboxes
    if (!sandboxes) throw new Error("[SixbBranchWorker] The project has no sandbox factory.")
    requireSource(host)

    await this.authorizeSource()
    // A machine may hold the branch already: the sandbox is made ready, and its runtime waits.
    const attachment = liveAttachment(this.branch) ?? revokedAttachment(this.branch)
    this.attachedTo = attachment?.id ?? null
    await this.write({ state: attachment ? "stopped" : "starting", error: null })

    // The worker's own environment never reaches the sandbox, and its network reaches only what
    // the branch needs: production's providers among it, which it opens on the branch.
    this.network = await this.branchNetwork()
    const session = {
      network: this.network,
      ...(this.credentials?.requests.length
        ? { requestCredentials: this.credentials.requests }
        : {}),
    }

    this.sandbox = (await this.resumeSaved(sandboxes, session)) ?? undefined
    // The worker is stopping, or the branch is no longer wanted running: `close` saves what was
    // resumed, and the tick does the rest.
    if (this.signal.aborted || this.branch.wanted !== "running") return

    this.sandbox ??= await this.createSandbox(sandboxes, session)

    const { start, url } = this.sandbox
    if (!start || !url) {
      throw new Error(
        `[SixbBranchWorker] The sandbox provider '${this.sandbox.provider}' cannot run a branch: it needs start and url.`
      )
    }
    this.url = url(this.branch.port as number)
    this.checkedOut = await this.headCommit()

    this.productionValues = await this.settings.productionEnv()
    this.notices = []

    // A machine holding the branch runs on its data meanwhile: a copy waits for its lease to end.
    if (!attachment) {
      const waiting = this.needsCopy() && !(await this.copy())
      if (!waiting) await this.startRuntime()
    }
    await this.write({ url: this.url, notices: this.notices })
  }

  /**
   * The branch's saved sandbox, resumed with this session; null when there is none to resume, as
   * its provider has no saved state or its state is gone. One whose last session still runs, its
   * worker gone without stopping it, is waited for until its provider stops it: a sandbox made
   * meanwhile could not take its name. Anything else fails the branch, and the name stays.
   */
  private async resumeSaved(
    sandboxes: SandboxFactory,
    session: SandboxSessionOptions
  ): Promise<Sandbox | null> {
    const name = this.branch.sandbox
    if (!sandboxes.resume || !name || this.branch.port === null) return null

    const deadline = Date.now() + RESUME_WAIT_MS
    let stoppedStale = false
    for (;;) {
      try {
        const sandbox = await sandboxes.resume(name, session)
        if (await this.finishedCheckout(sandbox)) return sandbox

        // Its first checkout failed, or its worker died during it: it is made anew.
        console.error(
          `[SixbBranchWorker] Branch '${this.branch.name}''s saved sandbox never finished its checkout; making it anew.`
        )
        await sandbox.stop()
        return null
      } catch (error) {
        if (error instanceof SandboxStateUnavailableError) {
          console.error(
            `[SixbBranchWorker] Branch '${this.branch.name}' has no saved sandbox left; making it anew.`
          )
          return null
        }
        if (!(error instanceof SandboxStillRunningError)) throw error
        if (Date.now() >= deadline) {
          throw new Error(
            `[SixbBranchWorker] The last session of branch '${this.branch.name}''s sandbox still runs after ${RESUME_WAIT_MS / 60_000} minutes. Stop it from the provider's dashboard, then open the branch again.`,
            { cause: error }
          )
        }
      }

      // Its worker died holding it, and the provider keeps it up while its deadline lasts: this
      // hold owns the branch now, so it stops that session, saving its state, then resumes it.
      if (!stoppedStale && sandboxes.stop) {
        await this.fence()
        await sandboxes.stop(name)
        stoppedStale = true
        continue
      }

      console.error(
        `[SixbBranchWorker] The last session of branch '${this.branch.name}''s sandbox still runs; waiting for it to stop.`
      )
      await waitUnlessAborted(RESUME_RETRY_MS, this.signal)
      if (this.signal.aborted) return null

      // Stopped or deleted meanwhile: the tick does what was asked.
      if ((await this.read()).wanted !== "running") return null
    }
  }

  /**
   * A new sandbox for the branch. A provider that saves sandboxes keeps one under the branch's
   * name, which it makes only once: whatever an earlier sandbox left there goes first. It serves
   * the ports a sandbox was made with, so the name keeps its port.
   */
  private async createSandbox(
    sandboxes: SandboxFactory,
    session: SandboxSessionOptions
  ): Promise<Sandbox> {
    const { host } = this
    const name = sandboxes.resume ? `sixb-branch-${host.id}-${this.branch.namespace}` : null
    const port = name && this.branch.port !== null ? this.branch.port : await freeRuntimePort()

    if (name) await destroySaved(host, name)

    // Written first, so a crash during creation still names what it left behind.
    await this.write({ sandbox: name, port })
    const sandbox = await sandboxes.create({
      ...session,
      signal: this.signal,
      environment: {},
      ports: [port],
      ...(name ? { persistence: { name } } : {}),
    })

    try {
      await this.checkOut(sandbox)
    } catch (error) {
      // A saved sandbox keeps its name, unmarked: its next open makes it anew.
      await (name ? sandbox.stop() : sandbox.destroy()).catch(() => {})
      throw error
    }
    return sandbox
  }

  /**
   * Clones the branch into a new sandbox and installs what it needs, each step a command of the
   * worker's own: bounded as a reinstall is, and failing with its own words.
   */
  private async checkOut(sandbox: Sandbox): Promise<void> {
    const steps = branchCheckout({
      source: requireSource(this.host),
      branch: followedRef(this.branch),
    })

    for (const step of steps) {
      const result = await sandbox.runCommand("sh", ["-c", step.script], {
        timeout: INSTALL_TIMEOUT_MS,
        signal: this.signal,
      })
      if (result.timedOut) {
        throw new Error(
          `[SixbBranchWorker] Could not ${step.name}: it took longer than ${INSTALL_TIMEOUT_MS / 60_000} minutes.`
        )
      }
      if (result.exitCode !== 0) {
        throw new Error(
          `[SixbBranchWorker] Could not ${step.name}: ${lastLines(result.stderr) || `exit ${result.exitCode}`}`
        )
      }
    }
  }

  /** Whether a resumed sandbox's checkout finished: its last step leaves a mark. */
  private async finishedCheckout(sandbox: Sandbox): Promise<boolean> {
    const mark = await sandbox.runCommand("test", ["-f", BRANCH_CHECKOUT_MARK], {
      timeout: 30_000,
      signal: this.signal,
    })
    return mark.exitCode === 0
  }

  /**
   * Has production's providers copy all of production's data for the branch: `copy.ts` says how.
   * False while there is no place for it: the next tick asks again.
   */
  private async copy(): Promise<boolean> {
    // Until the copy ends, the branch has none, rather than half of one.
    await this.read()
    await this.write({ state: "copying", error: null, data: null })

    const copied = await copyBranchData(this.host, this.branch, () => this.fence())
    if (!copied) return false

    // A copy that took long counts as use: the branch stops idle only from here.
    await this.write({
      state: "starting",
      lastSeenAt: new Date(),
      data: { takenAt: copied.takenAt },
    })
    return true
  }

  /** Whether the branch needs a new copy: it has none, or a refresh was asked for after it. */
  private needsCopy(): boolean {
    const copied = this.branch.data?.takenAt
    if (!copied) return true
    if (!this.branch.refreshRequestedAt) return false
    return this.branch.refreshRequestedAt.getTime() > copied.getTime()
  }

  /** What the branch's sandbox may reach, its providers' hosts resolved now. */
  private branchNetwork(): Promise<SandboxNetworkPolicy> {
    const { host } = this

    return branchNetwork({
      gitUrl: sourceGitUrl(requireSource(host)),
      endpoints: providerEndpointsOf(host),
      models: modelOriginsOf(host.definitions.models),
      duckLake: host.lakeStorage.standard?.id === "ducklake",
      allow: this.settings.allow,
      ...(this.settings.resolve ? { resolve: this.settings.resolve } : {}),
    })
  }

  /**
   * Starts the runtime with production's values, in branch mode: it opens production's providers
   * on the branch before anything uses them. Never while a machine holds the branch.
   */
  private async startRuntime(): Promise<void> {
    const { sandbox } = this
    if (!sandbox?.start || this.attachedTo) return

    await this.refreshNetwork(sandbox)

    const process = await sandbox.start("sh", ["-c", BRANCH_RUNTIME_COMMAND], {
      cwd: this.projectDirectory(),
      env: this.runtimeEnv(),
    })

    const runtime = { process, exited: false }
    this.runtime = runtime
    this.startedAt = Date.now()
    this.answered = false
    this.requestsSeen = 0
    void process.exited.then(() => {
      runtime.exited = true
    })
  }

  /**
   * What the runtime starts with: production's values, then branch mode's variables over them, as
   * production runs (`NODE_ENV=production`), with its front's key and port.
   */
  private runtimeEnv(): Record<string, string> {
    const { branch } = this
    const origin = this.publicOrigin()
    const publicOrigin: Readonly<Record<string, string>> = origin
      ? { [BRANCH_PUBLIC_ORIGIN_ENV]: origin }
      : {}
    // Production's app, which the branch's bar links back to.
    const production: Readonly<Record<string, string>> = this.settings.appPublicOrigin
      ? { [BRANCH_PRODUCTION_ORIGIN_ENV]: this.settings.appPublicOrigin.replace(/\/+$/, "") }
      : {}
    const copiedAt: Readonly<Record<string, string>> = branch.data
      ? { [BRANCH_COPIED_AT_ENV]: branch.data.takenAt.toISOString() }
      : {}

    return {
      ...this.productionValues,
      [BRANCH_NAME_ENV]: branch.name,
      NODE_ENV: "production",
      [BRANCH_KEY_ENV]: branch.key,
      [BRANCH_PORT_ENV]: String(branch.port),
      ...publicOrigin,
      ...production,
      ...copiedAt,
    }
  }

  /**
   * Resolves production's providers again before a runtime starts: a managed database's address
   * moves on failover, and a runtime restarted on the old one would never reach it. A provider
   * whose policy is fixed when the sandbox is made keeps the addresses it had, until the branch is
   * opened again.
   */
  private async refreshNetwork(sandbox: Sandbox): Promise<void> {
    const network = await this.branchNetwork()
    if (JSON.stringify(network) === JSON.stringify(this.network)) return

    if (!sandbox.setNetwork) {
      console.warn(
        `[SixbBranchWorker] Branch '${this.branch.name}': production's providers moved, and the sandbox provider '${sandbox.provider}' cannot change a sandbox's network. The branch reaches them again once it is opened anew.`
      )
      return
    }

    await sandbox.setNetwork(network)
    this.network = network
  }

  private async stopRuntime(): Promise<void> {
    await this.runtime?.process.kill().catch(() => {})
    this.runtime = undefined
  }

  /** Starts a runtime that exited again: 5 s after it exits, then twice as long each time. */
  private async restartExited(now: number): Promise<void> {
    if (!this.runtime?.exited) return

    if (this.restartAt === 0) {
      this.restartAt =
        now + Math.min(RESTART_BACKOFF_MS.first * 2 ** this.restarts, RESTART_BACKOFF_MS.max)
      this.restarts += 1
    }
    if (now < this.restartAt) return

    this.restartAt = 0
    await this.startRuntime()
  }

  /**
   * Makes the checkout the branch's head on the remote. A checkout already there rewrites
   * nothing, so the runtime's watcher restarts only on a change. A push that changes the
   * dependencies stops the runtime, installs them, then starts it: no generation starts on the
   * old ones.
   */
  private async pull(branch: HostedBranchRecord): Promise<void> {
    const sandbox = this.requireSandbox()
    const inCheckout = (script: string, timeout = 120_000) =>
      sandbox.runCommand("sh", ["-c", script], {
        cwd: this.checkoutDirectory(),
        env: { BRANCH_REF: followedRef(branch) },
        timeout,
        signal: this.signal,
      })

    const fetched = await inCheckout(
      'git fetch --quiet origin "$BRANCH_REF" && git diff --name-only HEAD FETCH_HEAD'
    )
    if (fetched.exitCode !== 0) {
      console.error(
        `[SixbBranchWorker] Could not update branch '${branch.name}': ${fetched.stderr.trim()}`
      )
      return
    }

    const dependencies = fetched.stdout
      .split("\n")
      .some((path) => BRANCH_DEPENDENCY_FILES.includes(posix.basename(path.trim())))
    if (dependencies) await this.stopRuntime()

    await inCheckout("git reset --quiet --hard FETCH_HEAD")
    if (dependencies) {
      const installed = await inCheckout(BRANCH_INSTALL_COMMAND, INSTALL_TIMEOUT_MS)
      if (installed.exitCode !== 0) {
        console.error(
          `[SixbBranchWorker] Could not install branch '${branch.name}''s dependencies: ${installed.stderr.trim()}`
        )
      }
      await this.startRuntime()
    }
    this.checkedOut = (await this.headCommit()) ?? branch.remoteCommit
  }

  private async headCommit(): Promise<string | null> {
    const head = await this.requireSandbox()
      .runCommand("git", ["rev-parse", "HEAD"], {
        cwd: this.checkoutDirectory(),
        timeout: 30_000,
      })
      .catch(() => null)
    return head?.exitCode === 0 ? head.stdout.trim() || null : null
  }

  /** Writes what the runtime's front reports, and when someone last used it. */
  private async report(now: number): Promise<void> {
    const { url, branch } = this
    if (!url) return

    // The branch's code answers here: a redirect would have production's worker carry the key
    // anywhere on its network.
    const status = await fetch(new URL(BRANCH_STATUS_PATH, url), {
      headers: { [BRANCH_KEY_HEADER]: branch.key },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    })
      .then(async (response) => parseBranchRuntimeStatus(await response.json()))
      .catch(() => null)

    if (!status) {
      if (!this.answered && now - this.startedAt > ANSWER_DEADLINE_MS) {
        throw new Error(`The branch's runtime never answered.${await this.logTail()}`)
      }
      return
    }

    this.answered = true
    if (status.state === "ready") this.restarts = 0

    const changes: HostedBranchChanges = {
      state: status.state,
      generation: status.generation,
      commit: status.commit,
      error: status.error,
    }
    const changed = (Object.keys(changes) as (keyof typeof changes)[]).some(
      (key) => JSON.stringify(changes[key]) !== JSON.stringify(branch[key])
    )
    const used = status.requests > this.requestsSeen
    this.requestsSeen = status.requests

    if (changed || used) {
      await this.write({ ...changes, ...(used ? { lastSeenAt: new Date(now) } : {}) })
    }
  }

  /** The end of the runtime's log, which says why it does not answer. */
  private async logTail(): Promise<string> {
    const tail = await this.sandbox
      ?.runCommand("tail", ["-n", "20", ".sixb/branch.log"], {
        cwd: this.projectDirectory(),
        timeout: 10_000,
      })
      .catch(() => null)
    const lines = tail?.exitCode === 0 ? tail.stdout.trim() : ""
    return lines ? ` Its log ends with:\n${lines}` : ""
  }

  /** Read access to the repository, as the branch's creator, from the project's source auth. */
  private async authorizeSource(): Promise<void> {
    this.credentials =
      (await authorizeSourceRead(this.host, {
        signal: this.signal,
        requestedBy: { type: "user", id: this.branch.createdBy },
      })) ?? undefined
  }

  private async renewCredentials(now: number): Promise<void> {
    const current = this.credentials
    if (!current || current.expiresAt.getTime() - now > CREDENTIALS_MARGIN_MS) return

    await this.authorizeSource()
    await this.sandbox?.setRequestCredentials?.(this.credentials?.requests ?? [])
    await current.revoke().catch(() => {})
  }

  /** Stops the runtime and saves the sandbox, then lets the branch go. */
  private async close(changes: HostedBranchChanges): Promise<void> {
    await this.stopRuntime()
    await this.credentials?.revoke().catch(() => {})
    const sandbox = this.sandbox
    this.sandbox = undefined
    if (sandbox) {
      await sandbox.stop()
      if (!this.host.sandboxes?.resume) await sandbox.destroy()
    }
    await this.write({ ...STOPPED, ...changes })
  }

  /**
   * Drops everything the branch has: its sandbox, its data, then its row. A step that
   * fails keeps the row, wanted deleted, so the next claim tries again: a sandbox still running
   * branch code is never left without one.
   */
  private async teardown(): Promise<void> {
    await this.credentials?.revoke().catch(() => {})
    await this.untilMachineDone()
    await this.fence()
    await this.sandbox?.destroy()
    this.sandbox = undefined
    if (this.branch.sandbox) await destroySaved(this.host, this.branch.sandbox)
    await this.fence()
    await dropBranchData(this.host, this.branch.name)
    await this.branches.delete({ projectId: this.host.id, name: this.branch.name })
  }

  /**
   * Waits while a machine whose lease production revoked may still run on the branch's data: it
   * learns at its next renewal, then releases the branch. Its lease expiring ends the wait anyway.
   */
  private async untilMachineDone(): Promise<void> {
    while (revokedAttachment(await this.read())) {
      await waitUnlessAborted(BRANCH_TICK_MS, this.signal)
      this.signal.throwIfAborted()
    }
  }

  /**
   * Drops this worker's hold without touching the sandbox's saved state. A hold that lost the
   * branch to another worker stops its own session still: a saved sandbox's handle is pinned to
   * the session this hold resumed or made, so stopping it never reaches the session another
   * worker resumes, and a session left running would keep the name from resuming.
   */
  private async release(): Promise<void> {
    await this.stopRuntime()
    await this.credentials?.revoke().catch(() => {})
    await this.sandbox?.stop().catch(() => {})
    if (!this.host.sandboxes?.resume) await this.sandbox?.destroy().catch(() => {})
  }

  /**
   * The branch as stored, while this worker still holds it. A worker back from a pause past its
   * lease finds another worker's name on the row, or a revision moved on under its writes.
   */
  private async read(): Promise<HostedBranchRecord> {
    const branch = await this.branches.get({ projectId: this.host.id, name: this.branch.name })
    if (!branch || branch.owner !== this.settings.owner) throw new LostBranchError()

    this.branch = branch
    this.decidedOn = branch
    return branch
  }

  /**
   * Writes over what this worker last read, reading again when someone else moved it on. What it
   * wants for the branch it decided on the row it read: once someone asked for something since,
   * it writes what it found and leaves `wanted` to them.
   */
  private async write(changes: HostedBranchChanges): Promise<void> {
    const decidedOn = this.decidedOn

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const written = await this.branches.update(
        {
          projectId: this.host.id,
          name: this.branch.name,
          revision: this.branch.revision,
          at: new Date(),
        },
        askedSince(decidedOn, this.branch) ? withoutWanted(changes) : changes
      )
      if (written) {
        this.branch = written
        this.decidedOn = written
        return
      }
      await this.read()
    }
    throw new Error(
      `[SixbBranchWorker] Branch '${this.branch.name}' kept changing under its owner.`
    )
  }

  /** Where people open the branch: under the preview domain, or at its sandbox's URL. */
  private publicOrigin(): string | null {
    return this.url
      ? branchPreviewOrigin(
          { namespace: this.branch.namespace, url: this.url },
          this.host.source?.previewDomain ?? null
        )
      : null
  }

  private requireSandbox(): Sandbox {
    if (!this.sandbox) throw new Error("[SixbBranchWorker] The branch has no sandbox yet.")
    return this.sandbox
  }

  /** The checkout: the sandbox's working directory. */
  private checkoutDirectory(): string {
    return this.sandbox?.workingDirectory ?? "."
  }

  /** Where the project is in the checkout: `source.path`, or its root. */
  private projectDirectory(): string {
    return posix.join(this.checkoutDirectory(), requireSource(this.host).path ?? ".")
  }
}

/**
 * Deletes the sandbox a provider saved under `name`, by name: no session, no credentials. One
 * already gone is done; a failure throws, so the branch keeps the name and tries again.
 */
async function destroySaved(host: SixbHostView, name: string): Promise<void> {
  const destroy = host.sandboxes?.destroy
  if (!destroy) {
    throw new Error(
      `[SixbBranchWorker] The sandbox provider cannot delete the saved sandbox '${name}': it needs destroy(name).`
    )
  }
  await destroy.call(host.sandboxes, name)
}

function requireSource(host: SixbHostView) {
  if (!host.source) throw new Error("[SixbBranchWorker] The project names no repository.")
  return host.source
}

/** The remote branch the checkout follows: the git branch, or the default one until it is pushed. */
function followedRef(branch: HostedBranchRecord): string {
  return branch.remoteBranch ?? branch.name
}

/** Whether someone asked something of the branch since `before`: a delete, a stop, an open. */
function askedSince(before: HostedBranchRecord, now: HostedBranchRecord): boolean {
  return (
    now.wanted !== before.wanted ||
    now.openedAt.getTime() !== before.openedAt.getTime() ||
    now.refreshRequestedAt?.getTime() !== before.refreshRequestedAt?.getTime()
  )
}

function withoutWanted(changes: HostedBranchChanges): HostedBranchChanges {
  const { wanted: _wanted, ...rest } = changes
  return rest
}

/** The end of a command's output: where git and installers say what went wrong. */
function lastLines(output: string, count = 20): string {
  return output.trim().split("\n").slice(-count).join("\n")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
