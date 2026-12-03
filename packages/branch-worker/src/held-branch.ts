import { posix } from "node:path"
import {
  type Sandbox,
  type SandboxFactory,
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
  branchCheckout,
  branchPreviewOrigin,
  branchSandboxUnavailable,
  copyWanted,
  dropBranchData,
  liveAttachment,
  parseBranchRuntimeStatus,
  revokedAttachment,
} from "@sixb/core/internal/branches"
import { reportBranchFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure } from "@sixb/core/internal/errors"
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
  message: "Its machine reached its provider's time limit, so it stopped. Start it to go on.",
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

  /**
   * One step toward what the row wants: its data first, then its sandbox's runtime when it is
   * wanted running. Returns true once the hold lets the branch go.
   */
  private async tick(): Promise<boolean> {
    const branch = await this.read()
    const now = Date.now()

    if (branch.wanted === "deleted") {
      await this.stopRuntime()
      await this.teardown()
      return true
    }

    // A machine running the branch on its data: its lease, or one production revoked that the
    // machine may still run on until it learns, at its next renewal.
    const attachment = liveAttachment(branch, now) ?? revokedAttachment(branch, now)
    if (attachment) await this.attach(attachment.id)
    else if (this.attachedTo) await this.handBack()

    // The data first, which the sandbox's runtime runs on: a new copy replaces the old one whole,
    // so the runtime stops meanwhile, and what the branch wrote goes with it. A machine on the
    // data holds the copy back until it is done.
    if (!this.attachedTo && copyWanted(branch)) {
      await this.stopRuntime()
      if (!(await this.copy())) return false
    }

    if (this.branch.wanted !== "running") {
      // Nothing runs in its sandbox. A copy waiting for a machine is the next claim's.
      await this.close(this.branch.state === "failed" ? { state: "failed" } : {})
      return true
    }

    // A machine running the branch uses it: it never stops idle meanwhile.
    if (!attachment && now - this.branch.lastSeenAt.getTime() > BRANCH_IDLE_MS) {
      await this.close({ wanted: "stopped" })
      return true
    }
    // Without data, its sandbox has nothing to run: the copy failed and says why. It stays wanted
    // running, so the copy someone asks again brings its preview back.
    if (this.branch.copyError !== null) {
      await this.close({})
      return true
    }
    // Its sandbox clones the pushed git branch: the next claim waits for the remote's word.
    if (this.branch.remoteCommit === null) {
      await this.close({})
      return true
    }

    // Opened once per hold; a hold stopping or no longer wanted running meanwhile goes on to close.
    if (this.url === undefined) await this.openSandbox()
    if (this.url === undefined) return false
    const sandbox = this.requireSandbox()

    // A machine running the branch needs no sandbox: one that ended stops the branch only once
    // its lease ends, when the sandbox would run it again.
    if (!attachment && sandbox.status !== "running") {
      throw new SandboxNotRunningError(`[SixbBranchWorker] The sandbox of '${branch.name}' ended.`)
    }

    if (now - this.keptAliveAt > KEEP_ALIVE_MS / 2) {
      this.keptAliveAt = now
      await sandbox.keepAlive?.(KEEP_ALIVE_MS).catch((error: unknown) => {
        console.error(`[SixbBranchWorker] Could not keep branch '${branch.name}' alive.`, error)
      })
    }
    await this.renewCredentials(now)

    // A push reaches the checkout either way: the sandbox's runtime starts on it at its next start.
    const remoteCommit = this.branch.remoteCommit
    if (remoteCommit !== this.checkedOut) await this.pull(remoteCommit)
    if (this.attachedTo) return false

    if (!this.runtime) {
      if (this.branch.state !== "starting") await this.write({ state: "starting", error: null })
      await this.startRuntime()
    }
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
   * The machine's lease ended, released or lapsed: the sandbox's runtime, when it is wanted, starts
   * again on the last push. A lapsed lease is written away first, over the revision read, so a
   * renewal that comes late is refused rather than run the branch twice. A lease taken meanwhile
   * stands, and the next tick sees it.
   */
  private async handBack(): Promise<void> {
    const branch = await this.read()
    if (liveAttachment(branch)) return

    // Its idle time starts now.
    const now = new Date()
    const handedBack = await this.branches.update(
      { projectId: this.host.id, name: branch.name, revision: branch.revision, at: now },
      { attachment: null, lastSeenAt: now }
    )
    // Moved on meanwhile: the next tick looks again.
    if (!handedBack) return
    this.branch = handedBack
    this.decidedOn = handedBack
    this.attachedTo = null
  }

  /**
   * Makes the branch's sandbox ready to run it: resumed, or made anew with its checkout, as the
   * branch's creator reads the repository. The runtime starts at the tick, unless a machine holds
   * the branch.
   */
  private async openSandbox(): Promise<void> {
    const { host } = this
    const unavailable = branchSandboxUnavailable(host)
    if (unavailable) {
      throw new Error(`[SixbBranchWorker] A branch's sandbox needs ${unavailable.message}.`)
    }
    const sandboxes = host.sandboxes as SandboxFactory

    await this.authorizeSource()
    await this.write({ state: this.attachedTo ? "stopped" : "starting", error: null })

    // The worker's own environment never reaches the sandbox. Its network is open, as on a
    // developer's computer: branch mode turns off the framework's own effects, and the project's
    // code runs with production's values, which whoever may push to the repository is trusted with.
    const session = {
      network: { mode: "all" as const },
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
            `[SixbBranchWorker] The last session of branch '${this.branch.name}''s sandbox still runs after ${RESUME_WAIT_MS / 60_000} minutes. Stop it from the provider's dashboard, then start the branch again.`,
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
      branch: this.branch.name,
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
   * False while there is no place for it: the next tick asks again. A copy that fails says why on
   * the row, and nothing takes another until someone asks for one.
   */
  private async copy(): Promise<boolean> {
    // Until the copy ends, the branch has none, rather than half of one, and the runtime that
    // served the old copy is gone: its preview says it starts again rather than proxy to nothing.
    // Its sandbox stays, at the same address.
    await this.read()
    await this.write({
      data: null,
      ...(this.branch.state === "ready" ? { state: "starting" } : {}),
    })

    try {
      const copied = await copyBranchData(this.host, this.branch, () => this.fence())
      if (!copied) return false

      // A copy that took long counts as use: the branch stops idle only from here.
      await this.write({ lastSeenAt: new Date(), data: { takenAt: copied.takenAt } })
    } catch (error) {
      if (error instanceof LostBranchError || this.signal.aborted) throw error

      reportBranchFailure(this.host, error, {
        projectId: this.host.id,
        branch: this.branch.name,
        failure: captureSixbFailure(error, {
          allowedCodes: ["internal.unexpected"],
          defaultCode: "internal.unexpected",
        }),
      })
      await this.write({ data: null, copyError: errorMessage(error) })
    }
    return true
  }

  /**
   * Starts the runtime with production's values, in branch mode: it opens production's providers
   * on the branch before anything uses them. Never while a machine holds the branch.
   */
  private async startRuntime(): Promise<void> {
    const { sandbox } = this
    if (!sandbox?.start || this.attachedTo) return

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
  private async pull(remoteCommit: string): Promise<void> {
    const { branch } = this
    const sandbox = this.requireSandbox()
    const inCheckout = (script: string, timeout = 120_000) =>
      sandbox.runCommand("sh", ["-c", script], {
        cwd: this.checkoutDirectory(),
        env: { BRANCH_REF: branch.name },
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
    this.checkedOut = (await this.headCommit()) ?? remoteCommit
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
        askedSince(decidedOn, this.branch) ? withoutAsked(changes) : changes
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

/**
 * Whether someone asked something of the branch since `before`: a create, a start, a stop, a
 * refresh, a delete.
 */
function askedSince(before: HostedBranchRecord, now: HostedBranchRecord): boolean {
  return (
    now.wanted !== before.wanted ||
    now.openedAt.getTime() !== before.openedAt.getTime() ||
    now.copyRequestedAt.getTime() !== before.copyRequestedAt.getTime()
  )
}

/** What the worker writes once asked since: never what was asked of the branch. */
function withoutAsked(changes: HostedBranchChanges): HostedBranchChanges {
  const { wanted: _wanted, copyError: _copyError, ...rest } = changes
  return rest
}

/** The end of a command's output: where git and installers say what went wrong. */
function lastLines(output: string, count = 20): string {
  return output.trim().split("\n").slice(-count).join("\n")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
