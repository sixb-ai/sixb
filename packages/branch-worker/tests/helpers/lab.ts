import { afterEach, beforeEach, jest, spyOn } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  project,
  prop,
  resolveAuthorizationContext,
  type Sandbox,
  type SandboxFactory,
  type SandboxStatus,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import {
  BRANCH_CHECKOUT_MARK,
  BRANCH_INSTALL_COMMAND,
  BRANCH_KEY_HEADER,
  BRANCH_STATUS_PATH,
  requestBranchCopyWork,
} from "@sixb/core/internal/branches"
import type { CreateSandboxOptions, SandboxSourceAuth } from "@sixb/core/sandboxes"
import type { Branches, HostedBranchCopyHolder, HostedBranchCopyRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { BranchCopyWorker } from "../../src/copies"
import {
  BRANCH_LEASE_MS,
  BRANCH_TICK_MS,
  HeldBranch,
  type HeldBranchSettings,
} from "../../src/held-branch"
import { gitRepository } from "./git"

// A shop's production, a fake sandbox provider and a fake runtime front: what the worker does
// with a branch, decision by decision, on a fake clock. The e2e test runs the real thing.

export const projectId = "branch-worker"
export const NAME = "feature/invoices"

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const staff = defineRole("staff", {
  grantedTo: [defineGroup("staff")],
  grants: [can.view(Order), can.manage(project.source)],
})

const cleanups: (() => Promise<unknown> | unknown)[] = []
const gates: (() => void)[] = []

// The clock is fake, the worker's I/O is not: it reads its runtime's front over HTTP. A read still
// running when the clock moves on sees time jump under it on a busy runner: the branch never
// answers, nobody ever used it. `flush` waits for those reads.
// To see it fail without: have the front answer 50 ms late (`await Bun.spawn(["sleep", "0.05"])
// .exited` in its `fetch`), and most of the worker's tests fail.

// Each test's own: a read a test left behind is no later test's to wait for.
let pending = new Set<Promise<unknown>>()

function track<T>(promise: Promise<T>): Promise<T> {
  const reads = pending
  reads.add(promise)
  void promise.catch(() => {}).finally(() => reads.delete(promise))
  return promise
}

/** Holds the work that awaits it until `open`, or until its test ends, however it ends. */
export function gate(): { readonly held: Promise<void>; readonly open: () => void } {
  let open: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    open = resolve
  })
  gates.push(open)
  return { held, open }
}

/** Runs each test of the file on a fake clock, and cleans up after it. */
export function useLab(): void {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-11-24T12:00:00.000Z") })
    pending = new Set()

    const realFetch = globalThis.fetch
    const fetchWhole = async (...args: Parameters<typeof fetch>) => {
      const response = await realFetch(...args)
      return new Response(await response.arrayBuffer(), response)
    }
    const reads = spyOn(globalThis, "fetch").mockImplementation(((
      ...args: Parameters<typeof fetch>
    ) => {
      const url = args[0] instanceof Request ? args[0].url : String(args[0])
      if (new URL(url).pathname !== BRANCH_STATUS_PATH) return realFetch(...args)
      return track(fetchWhole(...args))
    }) as typeof fetch)

    onCleanup(() => reads.mockRestore())
  })
  afterEach(async () => {
    jest.useRealTimers()
    // First: a worker waits, as it stops, for the work a gate holds.
    for (const open of gates.splice(0)) open()
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })
}

export function onCleanup(cleanup: () => Promise<unknown> | unknown): void {
  cleanups.push(cleanup)
}

/** What the fake runtime's front answers, and what the fake providers saw. */
export interface Lab {
  /** Resumes a stopped sandbox, as a provider that persists one does. */
  resumable: boolean
  /** Holds every create until it settles: a clone that takes its time. */
  createGate: Promise<void> | null
  /** Holds every copy of production's objects until it settles: a large copy. */
  copyGate: Promise<void> | null
  requests: number
  /** False for a front that does not answer, as a runtime that never came up. */
  answering: boolean
  /** Where a front sends its status read instead of answering: branch code that redirects. */
  redirect: string | null
  state: "starting" | "ready" | "failed"
  /** What the provider says of every sandbox. */
  sandboxStatus: SandboxStatus
  /** The sandboxes stopped, in order. */
  stopped: string[]
  /** Holds every sandbox stop until it settles: a provider saving a snapshot. */
  stopGate: Promise<void> | null
  /** The commit the sandbox's checkout is at. */
  head: string
  /** What a pull in the sandbox brings, and the files it changes. */
  remoteHead: string
  changedFiles: string[]
  /** What production's providers were asked of the branch's copies, in order: `create storage`, … */
  readonly data: string[]
  /** What the next copy of production's files throws, once: its objects and its lake are made. */
  createFailure: Error | null
  /** What the next drop of a copy's objects throws, once. */
  dropFailure: Error | null
  /** Every drop of a copy's objects fails while set. */
  dropsFail: boolean
  /** How many times production's storage was asked to drop a copy's objects. */
  drops: number
  /** Thrown by the next sandbox destroy, once. */
  destroyFailure: Error | null
  /** Thrown by the next resumes, one each, before a resume succeeds again. */
  resumeFailures: Error[]
  /** The names the provider keeps a saved sandbox under. */
  readonly saved: Set<string>
  /** The names resumed, in order. */
  readonly resumed: string[]
  /** The names stopped by name, in order: sessions a dead worker left running. */
  readonly stoppedByName: string[]
  /** Fails the first checkout step whose script holds `step`, as that command would. */
  checkoutFailure: {
    readonly step: string
    readonly stderr: string
    readonly timedOut?: boolean
  } | null
  /** The scripts of every checkout step run, in order. */
  readonly checkout: string[]
  /** The sandboxes whose checkout finished, by name or id. */
  readonly marked: Set<string>
  readonly created: CreateSandboxOptions[]
  readonly destroyed: string[]
  readonly started: Record<string, string>[]
  readonly kills: number[]
  readonly installs: string[]
  readonly pulls: string[]
  /** The remote branch each pull fetched. */
  readonly fetched: string[]
  readonly files: Map<string, string | Uint8Array>
  /** Each started runtime's exit, to end it as a crash would. */
  readonly exits: ((code: number) => void)[]
}

function fakeSandboxes(
  lab: Lab,
  front: string,
  recipe: { readonly env?: Readonly<Record<string, string>>; readonly auth?: SandboxSourceAuth }
): SandboxFactory {
  const recipeEnv = recipe.env
  const sandbox = (id: string, name?: string): Sandbox => ({
    id,
    provider: "fake",
    get status() {
      return lab.sandboxStatus
    },
    workingDirectory: "/work",
    async runCommand(command, args = [], options) {
      options?.signal?.throwIfAborted()
      const script = args[1] ?? ""
      const result = (stdout = "", exitCode = 0) => ({
        exitCode,
        stdout,
        stderr: "",
        timedOut: false,
        durationMs: 1,
      })

      // A new sandbox's checkout, step by step, until its last step marks it done.
      const key = name ?? id
      if (command === "test" && args[1] === BRANCH_CHECKOUT_MARK) {
        return result("", lab.marked.has(key) ? 0 : 1)
      }
      if (command === "sh" && !lab.marked.has(key)) {
        lab.checkout.push(script)
        const failure = lab.checkoutFailure
        if (failure && script.includes(failure.step)) {
          lab.checkoutFailure = null
          return { ...result("", 1), stderr: failure.stderr, timedOut: failure.timedOut ?? false }
        }
        if (script === `touch ${BRANCH_CHECKOUT_MARK}`) lab.marked.add(key)
        return result()
      }

      if (command === "git" && args[0] === "rev-parse") return result(`${lab.head}\n`)
      if (command === "sh" && script.includes("git fetch")) {
        lab.fetched.push(options?.env?.BRANCH_REF ?? "")
        return result(lab.changedFiles.map((file) => `${file}\n`).join(""))
      }
      if (command === "sh" && script.includes("git reset")) {
        lab.pulls.push(lab.remoteHead)
        lab.head = lab.remoteHead
        return result()
      }
      if (command === "sh" && script === BRANCH_INSTALL_COMMAND) {
        lab.installs.push(lab.head)
        return result()
      }
      return result()
    },
    async writeFiles(files) {
      for (const file of files) lab.files.set(file.path, file.contents)
    },
    start: async (_command, _args, options) => {
      // A provider gives its recipe's env to everything it runs, as every provider does.
      lab.started.push({ ...recipeEnv, ...options?.env })
      const index = lab.started.length
      let exit: (code: number) => void = () => {}
      const exited = new Promise<number>((resolve) => {
        exit = resolve
      })
      lab.exits.push(exit)
      return {
        exited,
        kill: async () => {
          lab.kills.push(index)
          exit(137)
        },
      }
    },
    url: () => front,
    keepAlive: async () => {},
    async stop() {
      await lab.stopGate
      lab.stopped.push(id)
    },
    async destroy() {
      const failure = lab.destroyFailure
      lab.destroyFailure = null
      if (failure) throw failure
      lab.destroyed.push(id)
      if (name) lab.saved.delete(name)
    },
  })

  // A provider that saves sandboxes, as Vercel does: by name, deleted by name.
  const saving: Pick<SandboxFactory, "resume" | "destroy" | "stop"> = {
    async stop(name) {
      lab.stoppedByName.push(name)
    },
    async resume(name) {
      const failure = lab.resumeFailures.shift()
      if (failure) throw failure
      lab.resumed.push(name)
      return sandbox(name, name)
    },
    async destroy(name) {
      const failure = lab.destroyFailure
      lab.destroyFailure = null
      if (failure) throw failure
      if (lab.saved.delete(name)) lab.destroyed.push(name)
    },
  }

  return {
    supportsRequestCredentials: true,
    runsBranches: true,
    ...(recipe.env || recipe.auth ? { configuration: recipe } : {}),
    async create(options) {
      await lab.createGate
      const name = options?.persistence?.name
      if (name && lab.saved.has(name)) throw new Error(`A sandbox named '${name}' already exists.`)

      lab.created.push(options ?? {})
      if (name) lab.saved.add(name)
      return sandbox(`sandbox-${lab.created.length}`, name)
    },
    ...(lab.resumable ? saving : {}),
  }
}

export async function setup(
  options: {
    readonly resumable?: boolean
    readonly recipeEnv?: Readonly<Record<string, string>>
    /** The project's source authentication, as a private repository needs. */
    readonly auth?: SandboxSourceAuth
    readonly host?: Partial<SixbHostOptions>
    /** False for a branch only created: its data is wanted, its sandbox is not. */
    readonly started?: boolean
  } = {}
) {
  const repository = await gitRepository()
  onCleanup(() => repository.remove())
  await repository.branch(NAME)
  await repository.commit(NAME, "invoices.ts")

  const lab: Lab = {
    resumable: options.resumable ?? false,
    createGate: null,
    copyGate: null,
    requests: 0,
    answering: true,
    redirect: null,
    state: "ready",
    sandboxStatus: "running",
    stopped: [],
    stopGate: null,
    head: await repository.head(NAME),
    remoteHead: await repository.head(NAME),
    changedFiles: [],
    data: [],
    createFailure: null,
    dropFailure: null,
    dropsFail: false,
    drops: 0,
    destroyFailure: null,
    resumeFailures: [],
    saved: new Set(),
    resumed: [],
    stoppedByName: [],
    checkoutFailure: null,
    checkout: [],
    marked: new Set(),
    created: [],
    destroyed: [],
    started: [],
    kills: [],
    installs: [],
    pulls: [],
    fetched: [],
    files: new Map(),
    exits: [],
  }

  // On the address the worker reads, not every address: a port the kernel hands out on every
  // address can still be held on loopback by another process, which then answers the read.
  const front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get(BRANCH_KEY_HEADER) === null) {
        return new Response(null, { status: 401 })
      }
      if (lab.redirect) return Response.redirect(lab.redirect, 307)
      if (new URL(request.url).pathname !== BRANCH_STATUS_PATH || !lab.answering) {
        return new Response(null, { status: 404 })
      }
      return Response.json({
        branch: NAME,
        generation: lab.started.length,
        state: lab.state,
        commit: lab.head,
        error: null,
        requests: lab.requests,
      })
    },
  })
  onCleanup(() => front.stop(true))

  // Production's providers, each branching what it holds: the providers' own suites prove what a
  // branch holds; here, what the worker asks of them, and when.
  const { lakeStorage, ...hostOptions } = options.host ?? {}
  const storage = new InMemoryStorage()
  const providers = {
    storage: branched(storage, "storage", lab),
    lakeStorage: branched(lakeStorage ?? new InMemoryLakeStorage(), "lake", lab),
    blobStorage: branched(new InMemoryBlobStorage(), "files", lab),
    broker: new InMemoryBroker(),
  }

  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: [defineGroup("staff")],
    roles: [staff],
    source: { repository: repository.path },
    sandboxes: fakeSandboxes(lab, `http://127.0.0.1:${front.port}`, {
      ...(options.recipeEnv ? { env: options.recipeEnv } : {}),
      ...(options.auth ? { auth: options.auth } : {}),
    }),
    ...providers,
    ...hostOptions,
  })

  await createTestSixb(host)
    .objects(Order)
    .upsert({ properties: { id: "ord-1" } })

  /** A new member of the staff, who may manage the project's code, signed in to production. */
  const member = async (name: string) => {
    const id = `usr_${name}`
    await storage.auth.users.create({ projectId, id, email: `${name}@example.com` })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: id,
      groupId: "staff",
      source: "manual",
    })

    return createTestSixb(host, {
      authorization: resolveAuthorizationContext({
        principal: { type: "user", id },
        groupIds: ["staff"],
        roles: host.definitions.security.listResolvedRoles(),
      }),
    })
  }

  const bo = await member("bo")
  await bo.branches.create(NAME)
  if (options.started ?? true) await bo.branches.start(NAME)
  // The remote has it: the worker's read of the remote would say so.
  await storage.hostedBranches.update(
    { projectId, name: NAME, at: new Date() },
    { remoteCommit: await repository.head(NAME) }
  )

  return { lab, host, storage, bo, member, repository }
}

/** The values production started with, as the deployment gives them to the worker. */
export const PRODUCTION_ENV = {
  DATABASE_URL: "postgres://shop:secret@10.0.0.7:5432/shop",
  STRIPE_KEY: "sk_live_shop",
}

export const settings: HeldBranchSettings = {
  owner: "worker-test",
  appPublicOrigin: "https://app.shop.test",
  productionEnv: async () => PRODUCTION_ENV,
}

/**
 * `provider`, which branches what it holds as a provider does, saying each call in `lab.data`:
 * its own storage stands for each copy. Every other member is the provider's own.
 */
function branched<T extends object>(provider: T, what: string, lab: Lab): T {
  const held = new Map<string, T>()
  const branches: Branches<T> = {
    async create(name) {
      lab.data.push(`create ${what}`)
      if (what === "storage") await lab.copyGate
      if (what === "files" && lab.createFailure) {
        const failure = lab.createFailure
        lab.createFailure = null
        throw failure
      }
      if (held.has(name)) throw new Error(`[Fake] The ${what} holds branch '${name}' already.`)
      held.set(name, provider)
    },
    async open(name) {
      const branch = held.get(name)
      if (!branch) throw new Error(`[Fake] The ${what} holds no branch '${name}'.`)
      return branch
    },
    async list() {
      return [...held.keys()].sort()
    },
    async drop(name) {
      lab.data.push(`drop ${what}`)
      if (what === "storage") {
        lab.drops += 1
        if (lab.dropsFail) throw new Error("lock timeout")
        const failure = lab.dropFailure
        lab.dropFailure = null
        if (failure) throw failure
      }
      held.delete(name)
    },
  }

  return storeWith(provider, { branches } as unknown as Partial<T>)
}

/** The hosts whose copies are made and dropped already. */
const copying = new WeakSet<SixbHost>()

/** Makes and drops the host's copies until the test ends, as a branch worker does beside its holds. */
export async function makeCopies(host: SixbHost): Promise<void> {
  if (copying.has(host)) return
  copying.add(host)

  const worker = new BranchCopyWorker(host)
  await worker.start()
  onCleanup(() => worker.stop())
}

/**
 * Puts `store` in place of the storage's own until the test ends. What it waits for is outside the
 * lock the in-memory storage's own calls take, so the rest of the storage answers meanwhile.
 */
export function replaceStore<K extends "auth" | "hostedBranches">(
  storage: InMemoryStorage,
  key: K,
  replace: (own: InMemoryStorage[K]) => InMemoryStorage[K]
): void {
  const own = storage[key]
  Object.defineProperty(storage, key, { configurable: true, value: replace(own) })
  onCleanup(() => Object.defineProperty(storage, key, { configurable: true, value: own }))
}

/** `store`, but for `overrides`. */
export function storeWith<T extends object>(store: T, overrides: Partial<T>): T {
  return new Proxy(store, {
    get(target, key) {
      if (key in overrides) return Reflect.get(overrides, key)
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * Claims the branch as the worker does, and holds it until the returned stop. Its copies are made
 * and dropped meanwhile.
 */
export async function hold(host: SixbHost, overrides: Partial<HeldBranchSettings> = {}) {
  await makeCopies(host)

  const branches = host.storage.hostedBranches!
  const row = (await branches.get({ projectId, name: NAME }))!
  const claimed = (await branches.update(
    { projectId, name: NAME, revision: row.revision, at: new Date() },
    { owner: settings.owner, leaseExpiresAt: new Date(Date.now() + BRANCH_LEASE_MS) }
  ))!

  const controller = new AbortController()
  const life = new HeldBranch(
    host,
    { ...settings, ...overrides },
    claimed,
    controller.signal
  ).life()
  return {
    life,
    stop: async () => {
      controller.abort()
      await settled(life)
    },
  }
}

/** Lets callbacks and I/O run, the clock still, until no read is left. */
export async function flush(turns = 2_000): Promise<void> {
  do {
    while (pending.size > 0) await new Promise<void>((resolve) => setImmediate(resolve))
    for (let turn = 0; turn < turns; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  } while (pending.size > 0)
}

/** Ticks the clock until `done`, letting the work of each tick finish first. */
export async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options: { readonly stepMs?: number; readonly steps?: number } = {}
): Promise<T> {
  for (let step = 0; step < (options.steps ?? 100); step += 1) {
    await flush()
    const value = await read()
    if (done(value)) return value
    jest.advanceTimersByTime(options.stepMs ?? BRANCH_TICK_MS)
  }
  throw new Error(`Never came: ${JSON.stringify(await read())}`)
}

/** Ticks the clock until `work` settles. */
export async function settled(work: Promise<unknown>): Promise<void> {
  let done = false
  void work.finally(() => {
    done = true
  })
  for (let step = 0; step < 100 && !done; step += 1) {
    await flush()
    if (!done) jest.advanceTimersByTime(BRANCH_TICK_MS)
  }
  await work
}

/** Moves the clock `ms` on, a tick at a time, letting each tick's work run. */
export async function pass(ms: number, turns = 500): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += BRANCH_TICK_MS) {
    jest.advanceTimersByTime(BRANCH_TICK_MS)
    await flush(turns)
  }
}

export const row = (host: SixbHost) => () =>
  host.storage.hostedBranches!.get({ projectId, name: NAME })
export const ready = (host: SixbHost) => until(row(host), (branch) => branch?.state === "ready")

/** Reads the copy of production `holder` has on the branch: the preview's, unless said otherwise. */
export const copyOf =
  (host: SixbHost, holder: HostedBranchCopyHolder = { kind: "preview" }, branch = NAME) =>
  async (): Promise<HostedBranchCopyRecord | null> => {
    const copies = await host.storage.hostedBranches!.listCopies({ projectId, branch })
    return copies.find((copy) => Bun.deepEquals(copy.holder, holder)) ?? null
  }

/** Waits until production made that copy. */
export async function copied(
  host: SixbHost,
  holder?: HostedBranchCopyHolder,
  branch?: string
): Promise<HostedBranchCopyRecord> {
  const copy = await until(copyOf(host, holder, branch), (found) => Boolean(found?.takenAt))
  return copy!
}

export const AGENT: HostedBranchCopyHolder = { kind: "agent", threadId: "thr_invoices" }

/**
 * A conversation's copy, as its agent asks for it for `requestedBy`. Without `job` nobody asked a
 * worker for it, as when its job was lost.
 */
export async function askForAgentCopy(
  host: SixbHost,
  requestedBy: string,
  options: { readonly job?: boolean } = {}
): Promise<HostedBranchCopyRecord> {
  const now = new Date()
  const { copy } = await host.storage.hostedBranches!.createCopy({
    projectId,
    name: `${NAME}@a9e27`,
    branch: NAME,
    holder: AGENT,
    requestedBy: { type: "user", id: requestedBy },
    wanted: "kept",
    login: null,
    takenAt: null,
    attempt: null,
    error: null,
    runtime: null,
    createdAt: now,
    lastUsedAt: now,
  })
  if (options.job ?? true) await requestBranchCopyWork(host.storage.jobs, copy)
  return copy
}
