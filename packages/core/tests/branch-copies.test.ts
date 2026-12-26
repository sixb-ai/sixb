import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  type AuthorizationContext,
  type BranchCopyOpened,
  type BranchCopyOpenResult,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
  type SixbHostOptions,
} from "../src"
import { InMemoryBlobStorage } from "../src/blob-storage"
import { branchRow } from "../src/branches/rows"
import { bindDurableAgentExecution } from "../src/execution/agent"
import { InMemoryLakeStorage } from "../src/lake-storage"
import { type HostedBranchStorage, InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { createTestAgentExecution } from "../src/testing/agent-execution"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop's production: Bo and Ada manage the project's code, and each runs the branch on their own
// copy of production (`sixb dev --branch`), as their agents do on their conversation's. A branch
// worker makes and drops the copies (`@sixb/branch-worker`): what it writes is written by hand here.

const projectId = "branch-copies"
const NAME = "feature/invoices"
const NOW = new Date("2026-11-30T09:00:00.000Z")
const MINUTE = 60_000

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const roles = [
  defineRole("staff", {
    grantedTo: [defineGroup("staff")],
    grants: [can.view(Order), can.manage(project.source)],
  }),
  defineRole("sales", { grantedTo: [defineGroup("sales")], grants: [can.view(Order)] }),
]

afterEach(() => {
  setSystemTime()
})

async function deploy(overrides: Partial<SixbHostOptions> = {}) {
  setSystemTime(NOW)
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: groupsOf(roles),
    roles,
    ...createTestRuntimeDeps(),
    storage,
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    ...overrides,
  })

  for (const name of ["bo", "ada"]) {
    const userId = `usr_${name}`
    await storage.auth.users.create({
      projectId,
      id: userId,
      email: `${name}@example.com`,
      displayName: name,
    })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId,
      groupId: "staff",
      source: "manual",
    })
  }
  return { host, storage }
}

function authorizationOf(
  host: SixbHost,
  userId: string,
  groupIds: readonly string[],
  sessionId?: string
): AuthorizationContext {
  return resolveAuthorizationContext({
    principal: { type: "user", id: userId },
    ...(sessionId === undefined ? {} : { sessionId }),
    groupIds,
    roles: host.definitions.security.listResolvedRoles(),
  })
}

/** `sixb.branches`, as this person. */
function as(host: SixbHost, userId = "usr_bo", groupIds: readonly string[] = ["staff"]) {
  const authorization = authorizationOf(host, userId, groupIds)
  return createTestSixb(host, { authorization }).branches
}

/** `sixb.branches`, as the agent of this run, which works for `userId`. */
async function asAgent(host: SixbHost, runId: string, userId = "usr_bo") {
  const executionId = `test_agent_execution:${runId}`
  const execution = await host.storage.executions.getById({ projectId, id: executionId })
  if (!execution) throw new Error(`No execution for run '${runId}'.`)

  const context = authorizationOf(host, userId, ["staff"], `test_session:${userId}`)
  return bindDurableAgentExecution(host, {
    execution,
    runId,
    authorization: { type: "principal", context },
  }).branches
}

/** A turn of a conversation, asked for by `userId`: its run has the conversation's name. */
async function converse(storage: InMemoryStorage, threadId: string, userId = "usr_bo") {
  const runId = `run_${threadId}`
  const user = { type: "user", id: userId } as const

  await storage.agents.threads.create({ id: threadId, projectId, ownerPrincipal: user })
  const executionId = await createTestAgentExecution(storage, {
    projectId,
    runId,
    requestedBy: user,
  })
  await storage.agents.runs.create({
    id: runId,
    projectId,
    executionId,
    threadId,
    triggerMessageId: `message_${threadId}`,
    spec: { model: { provider: "test", modelId: "large" } },
  })
  return runId
}

/** Writes over a copy what a branch worker, or the time that passes, would. */
const copyWrites = (
  storage: InMemoryStorage,
  name: string,
  changes: Parameters<HostedBranchStorage["updateCopy"]>[1]
) => storage.hostedBranches.updateCopy({ projectId, name, at: new Date() }, changes)

const copyRow = (storage: InMemoryStorage, name: string) =>
  storage.hostedBranches.getCopy({ projectId, name })

const copyJob = (storage: InMemoryStorage, name: string) =>
  storage.jobs.get({ projectId, kind: "branch.copy", key: name })

/** Takes the oldest job out of the way, as the worker that did it. */
async function workerDoesJob(storage: InMemoryStorage) {
  const claimed = await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })
  if (!claimed) throw new Error("No worker was asked for a copy.")

  const { kind, key, execution } = claimed
  await storage.jobs.complete({ projectId, kind, key, executionToken: execution.token })
}

/** What the database gives a copy, as its worker writes it. */
const LOGIN = { user: "sixb_branch_ab12", password: "drawn-for-it" }

/** The person's copy, made: production's data as of now. */
async function madeCopy(host: SixbHost, storage: InMemoryStorage, userId = "usr_bo") {
  const { name } = await as(host, userId).copies.create(NAME)
  await workerDoesJob(storage)
  await copyWrites(storage, name, { takenAt: new Date(), login: LOGIN })
  return name
}

function opened(result: BranchCopyOpenResult): BranchCopyOpened {
  if (result.status !== "open") throw new Error(`Not open: ${JSON.stringify(result)}`)
  return result.opened
}

const refusalOf = (asked: Promise<unknown>): Promise<unknown> =>
  asked.then(
    () => new Error("It was not refused."),
    (error: unknown) => error
  )

/** Fails each transaction once all of it ran, as a database that goes away at its commit. */
async function withoutCommit(storage: InMemoryStorage, run: () => Promise<unknown>) {
  const transaction = storage.transaction.bind(storage)
  storage.transaction = (body, options) =>
    transaction(async (tx) => {
      await body(tx)
      throw new Error("The database went away.")
    }, options)

  try {
    expect(String(await refusalOf(run()))).toContain("The database went away.")
  } finally {
    storage.transaction = transaction
  }
}

describe("whose copy it is", () => {
  // Guard check: give every person's copy the holder `{ kind: "preview" }` in `callingHolder`
  // (`branches/people.ts`): the three share one, and each writes over the others' data.
  test("a branch's preview, and each person on it, have one each", async () => {
    const { host, storage } = await deploy()
    const preview = await as(host).previews.create(NAME)

    const bo = await as(host).copies.create(NAME)
    const ada = await as(host, "usr_ada").copies.create(NAME)
    const boAgain = await as(host).copies.create(NAME)

    expect(preview.holder).toEqual({ kind: "preview" })
    expect(bo).toEqual({
      name: expect.stringMatching(/^feature\/invoices@[0-9a-f]{8}$/),
      branch: NAME,
      holder: { kind: "person", userId: "usr_bo" },
      requestedBy: { type: "user", id: "usr_bo" },
      data: { state: "copying", startedAt: null },
      sizeBytes: null,
      runtime: null,
      createdAt: NOW,
      lastUsedAt: NOW,
    })
    expect(ada.holder).toEqual({ kind: "person", userId: "usr_ada" })
    expect(boAgain.name).toBe(bo.name)

    const names = (await storage.hostedBranches.listCopies({ projectId })).map(({ name }) => name)
    expect(names).toEqual([preview.name, bo.name, ada.name].sort())
  })

  // A copy that is being made or dropped has its tables locked, and no size worth saying. Guard check:
  // ask `sizes` for every copy in `sizesOf` (`branches/execution.ts`).
  test("is listed with what each ready copy adds to production's database", async () => {
    const { host, storage } = await deploy()
    const bo = await as(host).copies.create(NAME)
    const ada = await as(host, "usr_ada").copies.create(NAME)
    await storage.hostedBranches.updateCopy(
      { projectId, name: bo.name, at: NOW },
      { takenAt: NOW, attempt: null }
    )

    const measured: (readonly string[])[] = []
    Object.assign(storage.branches!, {
      sizes: async (names: readonly string[]) => {
        measured.push(names)
        return new Map(names.map((name) => [name, 8_000_000]))
      },
    })

    const [branch] = await as(host).list()
    const sizes = branch?.copies.map((copy) => [copy.name, copy.sizeBytes])
    expect(sizes?.sort()).toEqual(
      [
        [bo.name, 8_000_000],
        [ada.name, null],
      ].sort()
    )
    expect(measured).toEqual([[bo.name]])
  })

  // The person and their agent work side by side: neither meets what the other writes. Guard check:
  // return the person's holder whatever the executor in `callingHolder` (`branches/people.ts`).
  test("a conversation's agent has its own, apart from its person's", async () => {
    const { host, storage } = await deploy()
    const bo = await as(host).copies.create(NAME)

    const invoices = await asAgent(host, await converse(storage, "thr_invoices"))
    const first = await invoices.copies.create(NAME)
    const again = await invoices.copies.create(NAME)
    const payroll = await asAgent(host, await converse(storage, "thr_payroll"))
    const second = await payroll.copies.create(NAME)

    expect(first).toMatchObject({
      holder: { kind: "agent", threadId: "thr_invoices" },
      requestedBy: { type: "user", id: "usr_bo" },
    })
    expect(second.holder).toEqual({ kind: "agent", threadId: "thr_payroll" })
    expect(again.name).toBe(first.name)
    expect(new Set([bo.name, first.name, second.name]).size).toBe(3)

    // Each opens its own.
    await copyWrites(storage, bo.name, { takenAt: NOW })
    await copyWrites(storage, first.name, { takenAt: NOW })
    const byBo = opened(await as(host).copies.open(NAME, { machine: "bo-laptop" }))
    const byAgent = opened(await invoices.copies.open(NAME, { machine: "sandbox" }))
    expect([byBo.copy, byAgent.copy]).toEqual([bo.name, first.name])
  })

  // Guard check: read `run.threadId` in `callingHolder` (`branches/people.ts`) instead of the
  // conversation it works for: the sub-agent works on a copy its parent never sees.
  test("a sub-agent works on its conversation's", async () => {
    const { host, storage } = await deploy()
    const parentRunId = await converse(storage, "thr_invoices")
    await storage.agents.runs.start({
      id: parentRunId,
      projectId,
      execution: { token: "parent", leaseExpiresAt: new Date(NOW.getTime() + MINUTE) },
    })
    const executionId = await createTestAgentExecution(storage, {
      projectId,
      runId: "run_child",
      sourceExecutionId: `test_agent_execution:${parentRunId}`,
    })
    await storage.agents.runs.createSubagent({
      id: "run_child",
      projectId,
      executionId,
      parentRunId,
      parentExecutionToken: "parent",
      spawnKey: "tests",
      spec: {
        model: { provider: "test", modelId: "small" },
        task: "Write the tests",
        toolNames: [],
      },
      thread: { id: "thr_child", create: true },
      trigger: { id: "message_child", parts: [{ type: "text", text: "Write the tests" }] },
      maxActiveChildren: 4,
    })

    const child = await (await asAgent(host, "run_child")).copies.create(NAME)

    expect(child.holder).toEqual({ kind: "agent", threadId: "thr_invoices" })
  })

  // Guard check: return the person's holder when no run is found, in `callingHolder`.
  test("an agent without a conversation, a workflow's, has none", async () => {
    const { host, storage } = await deploy()
    await createTestAgentExecution(storage, {
      projectId,
      runId: "node_run",
      requestedBy: { type: "user", id: "usr_bo" },
    })

    const refused = await refusalOf((await asAgent(host, "node_run")).copies.create(NAME))

    expect(String(refused)).toContain("from a conversation, not from a workflow")
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })
})

describe("asking for a copy", () => {
  // The branch, the copy and its job are one write: a copy without its job is never made, and a job
  // without its copy finds nothing. Guard checks: drop `requestBranchCopyWork` from
  // `askForBranchCopy` (`branches/rows.ts`): no job waits; call `run` on `runtime.storage` itself in
  // `inBranchTransaction`: the create that failed leaves its rows and its job.
  test("makes the branch, the copy and the worker's job together", async () => {
    const { host, storage } = await deploy()

    await withoutCommit(storage, () => as(host).copies.create(NAME))
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
    expect(await storage.hostedBranches.listCopies({ projectId })).toEqual([])
    expect(await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })).toBeNull()

    const { name } = await as(host).copies.create(NAME)
    expect((await as(host).get(NAME))?.copies).toMatchObject([{ name }])
    expect(await copyJob(storage, name)).toMatchObject({
      state: "waiting",
      payload: { copy: name },
    })
  })

  // `sixb dev --branch` creates at every run, then opens until the copy is there, or reads failed.
  // Guard checks: ask for a failed copy again in `open` (`branches/copy-execution.ts`): every poll
  // takes a new copy; drop `copy.error !== null` from `askForBranchCopy` (`branches/rows.ts`): a
  // copy that failed once stays failed.
  test("waits while production makes it; one that failed is asked for again by create only", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    const { name } = await copies.create(NAME)
    const asked = await copyRow(storage, name)

    expect(await copies.open(NAME, { machine: "bo-laptop" })).toMatchObject({
      status: "waiting",
      retryAfterMs: 3_000,
      copy: { name, data: { state: "copying", startedAt: null }, runtime: null },
    })

    await workerDoesJob(storage)
    const failed = await copyWrites(storage, name, { error: "The lake ran out of disk." })
    expect(await copies.open(NAME, { machine: "bo-laptop" })).toMatchObject({
      status: "waiting",
      copy: { data: { state: "failed", error: "The lake ran out of disk." } },
    })

    // Waiting wrote nothing, and asked no worker for anything.
    expect(failed?.revision).toBe(asked!.revision + 1)
    expect((await copyRow(storage, name))?.revision).toBe(failed!.revision)
    expect((await copyJob(storage, name))?.state).toBe("done")

    expect((await copies.create(NAME)).data).toEqual({ state: "copying", startedAt: null })
    expect((await copyJob(storage, name))?.state).toBe("waiting")

    // Made: a run that creates it again keeps what the branch wrote there.
    await workerDoesJob(storage)
    await copyWrites(storage, name, { takenAt: NOW })
    expect(await copies.create(NAME)).toMatchObject({ name, data: { state: "ready" } })
    expect((await copyJob(storage, name))?.state).toBe("done")
  })

  // The worker drops a copy nobody used for a while, as it read it. Guard check: return `copy` as it
  // is from `askForBranchCopy` when nothing is asked of a worker (`branches/rows.ts`): the copy goes
  // between a run's `create` and its `open`.
  test("counts as using it: one about to be dropped, unused, stays", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const later = new Date(NOW.getTime() + 8 * 24 * 60 * MINUTE)
    setSystemTime(later)
    const unused = await copyRow(storage, name)

    await as(host).copies.create(NAME)

    const dropped = await storage.hostedBranches.updateCopy(
      { projectId, name, revision: unused!.revision, at: later },
      { wanted: "deleted" }
    )
    expect(dropped).toBeNull()
    expect((await copyRow(storage, name))?.lastUsedAt).toEqual(later)
  })

  // A copy from before a branch had several goes by the branch's own name, which may leave no room
  // for another's id. Guard check: name a new copy before looking for the holder's.
  test("finds the holder's by any name, one no new copy could have included", async () => {
    const { host, storage } = await deploy()
    const branch = "x".repeat(250)
    await branchRow(storage.hostedBranches, {
      projectId,
      name: branch,
      createdBy: { type: "user", id: "usr_bo" },
    })
    const holder = { kind: "person", userId: "usr_bo" } as const
    await storage.hostedBranches.createCopy({
      projectId,
      name: branch,
      branch,
      holder,
      requestedBy: { type: "user", id: "usr_bo" },
      wanted: "kept",
      login: null,
      takenAt: NOW,
      attempt: null,
      error: null,
      runtime: null,
      createdAt: NOW,
      lastUsedAt: NOW,
    })

    expect(await as(host).copies.create(branch)).toMatchObject({ name: branch })
    expect(await as(host).copies.create(branch, { refresh: true })).toMatchObject({ name: branch })
  })

  test("needs production's providers to branch what they hold", async () => {
    const { host, storage } = await deploy({ lakeStorage: new InMemoryLakeStorage() })

    const refused = await refusalOf(as(host).copies.create(NAME))

    expect(String(refused)).toContain(
      "[Sixb] Branches need production's lake storage to branch its datasets: @sixb/ducklake."
    )
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })

  test("is refused for a name git refuses, and one too long to copy", async () => {
    const { host, storage } = await deploy()

    for (const [branch, why] of [
      ["my branch", 'Invalid branch name "my branch"'],
      // A branch name of its own, and not once its copy's id follows.
      ["x".repeat(250), "is too long to copy production for: shorten it."],
    ] as const) {
      expect(String(await refusalOf(as(host).copies.create(branch)))).toContain(why)
    }
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })
})

describe("opening a copy", () => {
  test("gives the runtime its copy, how to keep it, and who it lets in", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const at = new Date(NOW.getTime() + 5 * MINUTE)
    setSystemTime(at)

    const result = opened(await as(host).copies.open(NAME, { machine: " bo-laptop " }))

    expect(result).toEqual({
      copy: name,
      branch: NAME,
      takenAt: NOW,
      login: LOGIN,
      runtime: expect.stringMatching(/^run_/),
      keepOpenEveryMs: 20_000,
      person: { id: "usr_bo", email: "bo@example.com", displayName: "bo", groupIds: ["staff"] },
    })

    const [copy] = (await as(host).get(NAME))!.copies
    expect(copy?.runtime).toEqual({ userId: "usr_bo", machine: "bo-laptop", openedAt: at })
    expect(copy?.lastUsedAt).toEqual(at)
  })

  // Guard check: create the copy in `open` (`branches/copy-execution.ts`): a branch mistyped is one.
  test("is refused before it was created, and without a machine's name", async () => {
    const { host, storage } = await deploy()
    // Ada has one: it is not Bo's.
    await madeCopy(host, storage, "usr_ada")

    const missing = await refusalOf(as(host).copies.open(NAME, { machine: "bo-laptop" }))
    expect(String(missing)).toContain(`You have no copy of production for '${NAME}': create it`)

    for (const machine of ["  ", "x".repeat(201)]) {
      const refused = await refusalOf(as(host, "usr_ada").copies.open(NAME, { machine }))
      expect(String(refused)).toContain("Name the machine that runs the branch")
    }
  })

  // Guard checks: open without the `open && (...)` refusal (`branches/copy-execution.ts`): the
  // second machine ends the first; refuse the same machine too: a `sixb dev --branch` that crashed
  // waits a minute to start again.
  test("lets one machine in at a time, and the same one again", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    const name = await madeCopy(host, storage)
    const first = opened(await copies.open(NAME, { machine: "bo-laptop" }))

    const refused = await refusalOf(copies.open(NAME, { machine: "bo-desktop" }))
    expect(refused).toMatchObject({
      code: "branch.copy_open",
      message:
        `[Sixb] bo runs '${NAME}' on bo-laptop since ${NOW.toISOString()}. ` +
        "Stop it there first. One that crashed lets go within a minute.",
      details: { copy: name, userId: "usr_bo", machine: "bo-laptop" },
    })
    // Ada's machine opens hers meanwhile.
    await madeCopy(host, storage, "usr_ada")
    opened(await as(host, "usr_ada").copies.open(NAME, { machine: "ada-laptop" }))

    const again = opened(await copies.open(NAME, { machine: "bo-laptop" }))
    expect(again.runtime).not.toBe(first.runtime)
    await copies.keepOpen(again)
    expect(await refusalOf(copies.keepOpen(first))).toMatchObject({
      code: "branch.copy_closed",
      message:
        "[Sixb] This runtime no longer runs on its copy of production: bo-laptop opened it since.",
    })
  })

  // Both read the copy free, and both write a runtime over the same revision. Guard check: drop
  // `revision` from the update in `writeCopy` (`branches/rows.ts`): both machines get in.
  test("lets one of two machines in when both open it at once", async () => {
    const { host, storage } = await deploy()
    await madeCopy(host, storage)

    const results = await Promise.allSettled([
      as(host).copies.open(NAME, { machine: "bo-laptop" }),
      as(host).copies.open(NAME, { machine: "bo-desktop" }),
    ])

    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"])
    const refused = results.find((result) => result.status === "rejected")
    expect(refused?.reason).toMatchObject({ code: "branch.copy_open" })
  })

  // The runtime signs its person in with all their groups, as a preview does. Guard check: build
  // the person in `open` without `signingInPerson` (`branches/copy-execution.ts`).
  test("is refused to a token that acts in fewer groups than its person's", async () => {
    const { host, storage } = await deploy()
    await madeCopy(host, storage)
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: "usr_bo",
      groupId: "sales",
      source: "manual",
    })

    const refused = await refusalOf(as(host).copies.open(NAME, { machine: "bo-laptop" }))

    expect(String(refused)).toContain("needs a token that acts with all your groups")
    expect((await as(host).get(NAME))?.copies).toMatchObject([{ runtime: null }])
  })
})

describe("keeping a copy open", () => {
  // Guard checks: drop the time from `runtimeLeftOnCopy` (`branches/copies.ts`): a computer that
  // crashed holds the copy for good; refuse a runtime `runtimeOnCopy` no longer finds, in
  // `findRuntime` (`branches/copy-execution.ts`): a computer that slept a minute loses its run.
  test("frees it a minute after the last word, and still takes a late one nobody ran over", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    await madeCopy(host, storage)
    const laptop = opened(await copies.open(NAME, { machine: "bo-laptop" }))
    const runtimeNow = async () => (await as(host).get(NAME))?.copies[0]?.runtime

    setSystemTime(new Date(NOW.getTime() + 50_000))
    await copies.keepOpen(laptop)
    setSystemTime(new Date(NOW.getTime() + 109_000))
    expect(await runtimeNow()).toMatchObject({ machine: "bo-laptop" })

    // Silent for a minute: nobody is on it, until its late word, which counts.
    setSystemTime(new Date(NOW.getTime() + 111_000))
    expect(await runtimeNow()).toBeNull()
    await copies.keepOpen(laptop)
    expect(await runtimeNow()).toEqual({ userId: "usr_bo", machine: "bo-laptop", openedAt: NOW })

    // Silent again, and another machine opened it: the late word comes too late.
    setSystemTime(new Date(NOW.getTime() + 172_000))
    const desktop = opened(await copies.open(NAME, { machine: "bo-desktop" }))
    expect(await refusalOf(copies.keepOpen(laptop))).toMatchObject({
      code: "branch.copy_closed",
      message: expect.stringContaining("bo-desktop opened it since."),
    })
    await copies.keepOpen(desktop)
  })

  // Each way a copy is no longer the runtime's: it stops, and says why. Guard check: drop the
  // `endedAt` refusal from `findRuntime` (`branches/copy-execution.ts`): a runtime whose computer
  // slept through a refresh goes on, and the worker never takes the copy.
  test("is refused once the copy was refreshed, deleted or closed, saying which", async () => {
    for (const [what, reason] of [
      ["refresh", "it was refreshed from production."],
      ["delete", "it was deleted."],
      ["forget", "it was deleted."],
      ["close", "it was closed."],
    ] as const) {
      const { host, storage } = await deploy()
      const copies = as(host).copies
      const name = await madeCopy(host, storage)
      const runtime = opened(await copies.open(NAME, { machine: "bo-laptop" }))

      if (what === "refresh") {
        setSystemTime(new Date(NOW.getTime() + 61_000))
        await copies.create(NAME, { refresh: true })
      }
      if (what === "delete") await copies.delete(name)
      if (what === "forget") {
        // Dropped by a worker, row included.
        const { revision } = (await copyRow(storage, name))!
        await storage.hostedBranches.deleteCopy({ projectId, name, revision })
      }
      if (what === "close") await copies.close(runtime)

      expect(await refusalOf(copies.keepOpen(runtime))).toMatchObject({
        code: "branch.copy_closed",
        message: `[Sixb] This runtime no longer runs on its copy of production: ${reason}`,
        details: { copy: name },
      })
    }
  })

  // Guard check: drop `runtime.userId !== person` from `findRuntime`
  // (`branches/copy-execution.ts`).
  test("is refused to anyone but who opened it", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const runtime = opened(await as(host).copies.open(NAME, { machine: "bo-laptop" }))
    const before = await copyRow(storage, name)

    expect(await refusalOf(as(host, "usr_ada").copies.keepOpen(runtime))).toMatchObject({
      code: "branch.copy_closed",
    })
    await as(host, "usr_ada").copies.close(runtime)
    expect(await copyRow(storage, name)).toEqual(before)
  })
})

describe("refreshing a copy", () => {
  // Guard check: drop `onRunning` from `create` (`branches/copy-execution.ts`): the data goes from
  // under a run of the branch.
  test("is refused while a runtime is on it, then takes production again under its name", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    const name = await madeCopy(host, storage)
    const runtime = opened(await copies.open(NAME, { machine: "bo-laptop" }))
    const running = await copyRow(storage, name)

    // From its own machine as well: its run would lose what it stands on.
    const refused = await refusalOf(copies.create(NAME, { refresh: true }))
    expect(refused).toMatchObject({
      code: "branch.copy_open",
      message: expect.stringContaining(`bo runs '${NAME}' on bo-laptop`),
    })
    expect(await copyRow(storage, name)).toEqual(running)
    expect((await copyJob(storage, name))?.state).toBe("done")

    await copies.close(runtime)
    expect(await copies.create(NAME, { refresh: true })).toMatchObject({
      name,
      data: { state: "copying" },
    })
    expect((await copyJob(storage, name))?.state).toBe("waiting")
    expect((await copies.open(NAME, { machine: "bo-laptop" })).status).toBe("waiting")
  })
})

describe("closing a copy", () => {
  // Whoever lost the grant still leaves the copy they run on: a worker waits for it to drop it.
  // Guard checks: read the branches through `managed()` in `close` (`branches/copy-execution.ts`);
  // drop `lastUsedAt` from `leaveBranchCopy` (`branches/rows.ts`): a long run ends as a copy unused
  // since it began.
  test("takes no grant, keeps the data, and starts its unused time then", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const runtime = opened(await as(host).copies.open(NAME, { machine: "bo-laptop" }))
    const running = await copyRow(storage, name)
    const at = new Date(NOW.getTime() + 30 * MINUTE)
    setSystemTime(at)

    await as(host, "usr_bo", ["sales"]).copies.close(runtime)

    expect(await copyRow(storage, name)).toEqual({
      ...running!,
      runtime: null,
      lastUsedAt: at,
      updatedAt: at,
      revision: running!.revision + 1,
    })
    // Nothing is left to do for it.
    expect((await copyJob(storage, name))?.state).toBe("done")
  })

  // Guard check: leave whatever runtime is on the copy in `close` (`branches/copy-execution.ts`): a
  // run that crashed and came back is ended by the first one's late close.
  test("does nothing for a runtime that is not on it, or a copy that is gone", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    const name = await madeCopy(host, storage)
    const crashed = opened(await copies.open(NAME, { machine: "bo-laptop" }))
    opened(await copies.open(NAME, { machine: "bo-laptop" }))
    const before = await copyRow(storage, name)

    await copies.close(crashed)
    await copies.close({ copy: name, runtime: "run_unknown" })
    await copies.close({ copy: "feature/gone@1a2b3c4d", runtime: crashed.runtime })

    expect(await copyRow(storage, name)).toEqual(before)
  })
})

describe("deleting a copy", () => {
  // A runtime that production ended may run until its next word is refused, so the row says one is
  // left, and the worker waits for it. Guard checks: write `runtime: null` in `dropBranchCopy`
  // (`branches/rows.ts`): its data goes from under it; drop the job from `leaveBranchCopy`: the
  // worker hears of the copy at its next look only.
  test("ends the runtime on it, and asks the worker once it left", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const runtime = opened(await as(host).copies.open(NAME, { machine: "bo-laptop" }))

    await withoutCommit(storage, () => as(host, "usr_ada").copies.delete(name))
    expect(await copyRow(storage, name)).toMatchObject({
      wanted: "kept",
      runtime: { endedAt: null },
    })
    expect((await copyJob(storage, name))?.state).toBe("done")

    // Ada manages the project's code: she drops Bo's.
    setSystemTime(new Date(NOW.getTime() + 5_000))
    await as(host, "usr_ada").copies.delete(name)
    expect((await as(host).get(NAME))?.copies).toMatchObject([
      { name, data: { state: "deleting", error: null }, runtime: null },
    ])
    expect((await copyRow(storage, name))?.runtime).toEqual({
      id: runtime.runtime,
      userId: "usr_bo",
      machine: "bo-laptop",
      openedAt: NOW,
      lastSeenAt: NOW,
      endedAt: new Date(NOW.getTime() + 5_000),
    })
    expect((await copyJob(storage, name))?.state).toBe("waiting")

    await workerDoesJob(storage)
    await as(host).copies.close(runtime)
    expect((await copyRow(storage, name))?.runtime).toBeNull()
    expect((await copyJob(storage, name))?.state).toBe("waiting")
  })

  // Guard check: ask again only for a failed copy in `askForBranchCopy` (`branches/rows.ts`):
  // `sixb dev --branch` waits for a copy on its way out.
  test("takes it anew for its person who asks for it meanwhile", async () => {
    const { host, storage } = await deploy()
    const copies = as(host).copies
    const name = await madeCopy(host, storage)
    await copies.delete(name)

    expect(await copies.open(NAME, { machine: "bo-laptop" })).toMatchObject({
      status: "waiting",
      copy: { data: { state: "deleting" } },
    })
    expect(await copies.create(NAME)).toMatchObject({ name, data: { state: "copying" } })
    expect(await copyRow(storage, name)).toMatchObject({ wanted: "kept", takenAt: null })
  })

  // Guard check: drop the `holder.kind === "preview"` refusal from `delete`
  // (`branches/copy-execution.ts`): the preview's data goes, and its branch waits for none.
  test("refuses the preview's, and one there is not", async () => {
    const { host } = await deploy()
    const preview = await as(host).previews.create(NAME)

    const refused = await refusalOf(as(host).copies.delete(preview.name))
    expect(String(refused)).toContain(
      `'${preview.name}' is the copy the preview of '${NAME}' runs on: take the preview down with \`sixb deploy --destroy-preview ${NAME}\`, or delete the branch.`
    )
    expect((await as(host).get(NAME))?.copies[0]?.data.state).toBe("copying")

    const missing = await refusalOf(as(host).copies.delete("feature/gone@1a2b3c4d"))
    expect(String(missing)).toContain("There is no copy 'feature/gone@1a2b3c4d'.")
  })
})

describe("who works on copies", () => {
  // Guard check: read the branches with `keptBranches(runtime.storage)` instead of `managed()` in
  // any of the four (`branches/copy-execution.ts`).
  test("whoever may manage the project's code, and nobody else", async () => {
    const { host, storage } = await deploy()
    const name = await madeCopy(host, storage)
    const runtime = opened(await as(host).copies.open(NAME, { machine: "bo-laptop" }))
    const before = await copyRow(storage, name)

    const { copies } = as(host, "usr_bo", ["sales"])
    for (const asked of [
      () => copies.create(NAME),
      () => copies.open(NAME, { machine: "bo-laptop" }),
      () => copies.keepOpen(runtime),
      () => copies.delete(name),
    ]) {
      expect(String(await refusalOf(asked()))).toContain("not allowed")
    }
    expect(await copyRow(storage, name)).toEqual(before)
  })

  test("a person, never a service account", async () => {
    const { host, storage } = await deploy()
    const { copies } = createTestSixb(host).branches

    for (const asked of [
      () => copies.create(NAME),
      () => copies.open(NAME, { machine: "ci" }),
      () => copies.delete(`${NAME}@1a2b3c4d`),
    ]) {
      expect(String(await refusalOf(asked()))).toContain("not a service account: sign in as one.")
    }
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })
})
