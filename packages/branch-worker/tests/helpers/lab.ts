import { afterEach, beforeEach, jest } from "bun:test"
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
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import { requestBranchCopyWork } from "@sixb/core/internal/branches"
import type { Branches, HostedBranchCopyHolder, HostedBranchCopyRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { BranchCopyWorker } from "../../src/copies"

// A shop's production, whose providers say what they were asked of its branches' copies: what the
// worker does with a copy, decision by decision, on a fake clock.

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

/** What production's providers saw, and how they answer. */
export interface Lab {
  /** Holds every copy of production's objects until it settles: a large copy. */
  copyGate: Promise<void> | null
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
}

/** A shop's production, and Bo, who manages its code. Nobody asked for a copy yet. */
export async function setup(options: { readonly host?: Partial<SixbHostOptions> } = {}) {
  const lab: Lab = {
    copyGate: null,
    data: [],
    createFailure: null,
    dropFailure: null,
    dropsFail: false,
    drops: 0,
  }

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

  return { lab, host, storage, bo: await member("bo"), member }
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

/** Makes and drops the host's copies until the test ends, without a look at the unused ones. */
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

/** One turn of the worker's clocks here: its jobs are looked for, and waits end, at this grain. */
const TICK_MS = 3_000

/** Lets callbacks run, the clock still. */
export async function flush(turns = 2_000): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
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
    jest.advanceTimersByTime(options.stepMs ?? TICK_MS)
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
    if (!done) jest.advanceTimersByTime(TICK_MS)
  }
  await work
}

/** Moves the clock `ms` on, a tick at a time, letting each tick's work run. */
export async function pass(ms: number, turns = 500): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += TICK_MS) {
    jest.advanceTimersByTime(TICK_MS)
    await flush(turns)
  }
}

/** Reads the branch's row. */
export const row =
  (host: SixbHost, name = NAME) =>
  () =>
    host.storage.hostedBranches!.get({ projectId, name })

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
