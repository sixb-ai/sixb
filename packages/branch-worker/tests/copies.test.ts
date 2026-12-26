import { describe, expect, jest, test } from "bun:test"
import {
  type BranchCopyOpened,
  type BranchCopyOpenResult,
  resolveAuthorizationContext,
} from "@sixb/core"
import { BRANCH_RUNTIME_GONE_MS } from "@sixb/core/internal/branches"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
import type { HostedBranchCopyHolder } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { BranchCopyWorker, COPY_DROP_RETRY_MS, COPY_WAIT_MS } from "../src/copies"
import { BranchWorker, COPY_UNUSED_MS } from "../src/worker"
import {
  AGENT,
  askForAgentCopy,
  copied,
  copyOf,
  flush,
  gate,
  makeCopies,
  NAME,
  pass,
  projectId,
  replaceStore,
  settings,
  settled,
  setup,
  storeWith,
  until,
  useLab,
} from "./helpers/lab"

// One copy of production per runtime: the branch's preview has its own, and so does each person
// and each conversation that works on it. How a runtime opens and leaves its copy is core's
// (`hosted-branches.test.ts`); here, how the worker makes, replaces and drops them.

useLab()

const BO: HostedBranchCopyHolder = { kind: "person", userId: "usr_bo" }
const ADA: HostedBranchCopyHolder = { kind: "person", userId: "usr_ada" }

const HOUR_MS = 60 * 60_000

/** What making a copy asks of production's providers: whatever it held goes first. */
const DROPPED = ["drop files", "drop lake", "drop storage"]
const MADE = [...DROPPED, "create storage", "create lake", "create files"]

function opened(result: BranchCopyOpenResult): BranchCopyOpened {
  if (result.status !== "open") throw new Error(`Not open: ${JSON.stringify(result)}`)
  return result.opened
}

/** A branch whose preview's copy is made, and whose sandbox does not run. */
async function branchWithCopy(options: Parameters<typeof setup>[0] = {}) {
  const lab = await setup({ started: false, ...options })
  await makeCopies(lab.host)
  await copied(lab.host)
  return lab
}

/** The same, with Bo's own copy, which a run on Bo's computer has open. */
async function branchBoRuns() {
  const lab = await branchWithCopy()
  await lab.bo.branches.copies.create(NAME)
  await copied(lab.host, BO)

  const runtime = opened(await lab.bo.branches.copies.open(NAME, { machine: "bo-laptop" }))
  return { ...lab, runtime }
}

describe("a branch's copies of production", () => {
  // Guard check: give the worker one slot (`COPY_SLOTS` in `copies.ts`): Ada's copy waits for Bo's.
  test("are made side by side for two people, and one's refresh leaves the other's as it is", async () => {
    const { lab, host, bo, member } = await branchWithCopy()
    const ada = await member("ada")
    const asked = lab.data.length

    const large = gate()
    lab.copyGate = large.held
    await bo.branches.copies.create(NAME)
    await ada.branches.copies.create(NAME)
    await until(
      async () => lab.data.slice(asked).filter((call) => call === "create storage").length,
      (copies) => copies === 2
    )
    large.open()
    const boCopy = await copied(host, BO)
    const adaCopy = await copied(host, ADA)

    expect(await host.storage.branches?.list()).toEqual(
      [(await copyOf(host)())!.name, boCopy.name, adaCopy.name].sort()
    )

    // Ada takes a new one: Bo's keeps its data and its revision.
    jest.advanceTimersByTime(1_000)
    await ada.branches.copies.create(NAME, { refresh: true })
    const refreshed = await until(
      copyOf(host, ADA),
      (copy) => (copy?.takenAt?.getTime() ?? 0) > adaCopy.takenAt!.getTime()
    )

    expect(refreshed?.name).toBe(adaCopy.name)
    expect(await copyOf(host, BO)()).toEqual(boCopy)
  })

  // Each copy has production copy all it holds: a person has one taken at a time, their agents'
  // included. Guard check: drop `takeBranchCopySlot` from `settleCopy` (`copies.ts`), or take the
  // slot for the copy's holder.
  test("are made one at a time for a person and their agent, and hold up nobody else's", async () => {
    const { lab, host, bo, member } = await branchWithCopy()
    const ada = await member("ada")
    const large = gate()
    lab.copyGate = large.held

    await bo.branches.copies.create(NAME)
    await until(copyOf(host, BO), (copy) => copy?.attempt != null)
    await askForAgentCopy(host, "usr_bo")
    await ada.branches.copies.create(NAME)
    await until(copyOf(host, ADA), (copy) => copy?.attempt != null)
    await pass(COPY_WAIT_MS * 3)

    expect(await copyOf(host, AGENT)()).toMatchObject({ attempt: null, takenAt: null, error: null })

    large.open()
    await copied(host, AGENT)
  })

  // A runtime production ended learns at its next word, up to 20 s on: until then it runs on the
  // copy's data. Guard check: drop the `runtimeLeftOnCopy` wait from `settleCopy` (`copies.ts`):
  // the data goes at once, under the runtime.
  test("are dropped as soon as their runtime, told so at its next word, leaves", async () => {
    const { lab, host, bo, runtime } = await branchBoRuns()
    const asked = lab.data.length

    await bo.branches.copies.delete(runtime.copy)
    await pass(15_000)
    expect(lab.data).toHaveLength(asked)

    const word = await bo.branches.copies.keepOpen(runtime).catch((error: unknown) => error)
    expect(word).toMatchObject({ code: "branch.copy_closed" })
    await bo.branches.copies.close(runtime)
    await until(copyOf(host, BO), (copy) => copy === null)

    expect(lab.data.slice(asked)).toEqual(DROPPED)
    expect(await host.storage.branches?.list()).toEqual([(await copyOf(host)())!.name])
  })

  // A computer asleep, or a worker that died with its preview up, leaves nothing. Guard check: as
  // above, or wait for a runtime however long it was silent.
  test("are made again only once a runtime that left without a word is silent for a minute", async () => {
    const { lab, host, bo, storage } = await branchWithCopy()
    const before = (await copyOf(host)())!
    const now = new Date()
    await storage.hostedBranches.updateCopy(
      { projectId, name: before.name, at: now },
      {
        runtime: {
          id: "run_gone",
          userId: "usr_bo",
          machine: "preview",
          openedAt: now,
          lastSeenAt: now,
          endedAt: null,
        },
      }
    )
    const asked = lab.data.length

    await bo.branches.refresh(NAME)
    await pass(BRANCH_RUNTIME_GONE_MS - 10_000)
    expect(lab.data).toHaveLength(asked)

    const copy = await copied(host)
    expect(copy.takenAt!.getTime()).toBeGreaterThanOrEqual(now.getTime() + BRANCH_RUNTIME_GONE_MS)
    expect(lab.data.slice(asked)).toEqual(MADE)
  })

  // Asked again while a copy is under way: what that one made of its first provider is dropped by
  // the next, never handed to it half made. Guard check: drop the attempt's check from `current`
  // (`copies.ts`): the first copy goes on, and settles over the second ask.
  test("are taken anew when asked for again while one is under way", async () => {
    const { lab, host, bo } = await branchWithCopy()
    const asked = lab.data.length
    const large = gate()
    lab.copyGate = large.held

    await bo.branches.copies.create(NAME)
    await until(
      async () => lab.data.slice(asked),
      (calls) => calls.includes("create storage")
    )
    jest.advanceTimersByTime(1_000)
    const again = new Date()
    await bo.branches.copies.create(NAME, { refresh: true })
    large.open()
    const copy = await copied(host, BO)

    // The first stopped before its next step, and left what it had made to the second.
    expect(lab.data.slice(asked)).toEqual([...DROPPED, "create storage", ...MADE])
    expect(copy.takenAt!.getTime()).toBeGreaterThanOrEqual(again.getTime())
  })

  // A create, then a start, a few milliseconds apart: the second writes on the copy, and asks for no
  // job, as the worker is about to begin the first one's. Its job once ended there, done, and
  // nothing made the copy. Guard check: return when `attempt` finds the copy moved on
  // (`copies.ts`), rather than look at it again.
  test("are made though somebody writes on them just as the worker begins", async () => {
    const { host, storage } = await setup({ started: false })
    let written = false
    replaceStore(storage, "hostedBranches", (rows) =>
      storeWith(rows, {
        updateCopy: async (input, changes) => {
          if (changes.attempt && !written) {
            written = true
            const at = new Date()
            await rows.updateCopy({ projectId, name: input.name, at }, { lastUsedAt: at })
          }
          return rows.updateCopy(input, changes)
        },
      })
    )

    await makeCopies(host)
    await copied(host)
    expect(written).toBe(true)
  })

  // A worker asleep mid-copy woke past its lease, and dropped the copy another worker had made
  // meanwhile. Guard check: drop the `fence` before each step of `dropBranchData` (`data.ts` in
  // core), or have `current` (`copies.ts`) accept any attempt.
  test("are left alone by a worker that wakes once another one made them", async () => {
    const { lab, host, storage } = await branchWithCopy()
    const asked = lab.data.length

    // Asleep right after its copy began, as it checks who it copies for.
    const asleep = gate()
    let checking = false
    replaceStore(storage, "auth", (auth) =>
      storeWith(auth, {
        users: storeWith(auth.users, {
          getById: async (input) => {
            checking = true
            await asleep.held
            return auth.users.getById(input)
          },
        }),
      })
    )
    await askForAgentCopy(host, "usr_bo")
    await until(
      async () => checking,
      (began) => began
    )

    const { name } = (await copyOf(host, AGENT)())!
    const takenAt = new Date()
    const others = await storage.hostedBranches.updateCopy(
      { projectId, name, at: takenAt },
      { attempt: null, takenAt }
    )
    asleep.open()
    await pass(COPY_WAIT_MS * 3)

    expect(lab.data).toHaveLength(asked)
    expect(await copyOf(host, AGENT)()).toEqual(others)
  })

  // Each attempt reads all of production: one that failed waits for someone to ask. Guard check:
  // rethrow from the `catch` of `makeCopy` (`copies.ts`): its job tries again on its own.
  test("say why they could not be made, and are tried again only once asked", async () => {
    const reported: { type: string; message: string }[] = []
    const { lab, host, bo } = await branchWithCopy({
      host: {
        onError: (error, context) => {
          reported.push({ type: context.type, message: error.message })
        },
      },
    })

    lab.dropFailure = new Error("lock timeout")
    await bo.branches.copies.create(NAME)
    const failed = await until(copyOf(host, BO), (copy) => copy?.error != null)
    const drops = lab.drops
    await pass(3 * 60_000)
    await flushSixbErrors(host)

    expect(failed).toMatchObject({ error: "lock timeout", takenAt: null, attempt: null })
    expect(await copyOf(host, BO)()).toEqual(failed)
    expect(lab.drops).toBe(drops)
    expect(reported).toEqual([{ type: "branch.failed", message: "lock timeout" }])

    // Its failure is its own: the preview's copy stays as it was.
    expect((await copyOf(host)())?.error).toBeNull()

    await bo.branches.copies.create(NAME)
    expect((await copied(host, BO)).error).toBeNull()
  })

  // What a failed copy made of production is as large as production: it goes at once, whichever
  // step failed. Guard check: drop `dropData` from the `catch` of `makeCopy` (`copies.ts`): its
  // objects and its lake stay for a week.
  test("leave nothing in production's storage once they failed", async () => {
    const { lab, host, bo } = await branchWithCopy()
    const asked = lab.data.length

    lab.createFailure = new Error("No space left on device")
    await bo.branches.copies.create(NAME)
    const failed = await until(copyOf(host, BO), (copy) => copy?.error != null)

    expect(failed).toMatchObject({ error: "No space left on device", attempt: null })
    expect(lab.data.slice(asked)).toEqual([...MADE, ...DROPPED])
    expect(await host.storage.branches?.list()).toEqual([(await copyOf(host)())!.name])
  })

  // Guard check: settle the copy whether `dropData` dropped it or not (`makeCopy`, `copies.ts`), or
  // leave `attempt` out of `copyNeedsWork` (`copies.ts` in core): nothing drops it again.
  test("say so at once when they failed, and go once production can drop them", async () => {
    const { lab, host, bo } = await branchWithCopy()
    await bo.branches.copies.create(NAME)
    const { name } = await copied(host, BO)

    lab.dropsFail = true
    jest.advanceTimersByTime(1_000)
    await bo.branches.copies.create(NAME, { refresh: true })
    const failed = await until(copyOf(host, BO), (copy) => copy?.error != null)
    expect(failed?.error).toBe("lock timeout")
    expect(await host.storage.branches?.list()).toContain(name)

    lab.dropsFail = false
    const cleared = await until(copyOf(host, BO), (copy) => copy?.attempt === null)
    expect(cleared).toMatchObject({ wanted: "kept", takenAt: null, error: "lock timeout" })
    expect(await host.storage.branches?.list()).not.toContain(name)
  })

  // A copy is taken with the right of who asked, as production knows them when it is made. Guard
  // check: drop `copyRefusal` from `makeCopy` (`copies.ts`).
  test.each([
    ["left the project", "is no longer an active member"],
    ["may no longer manage its code", "may no longer manage the project's code"],
  ] as const)("are refused to someone who %s since they asked", async (change, reason) => {
    const { lab, host, bo, storage } = await branchWithCopy()
    const asked = lab.data.length
    if (change === "left the project") {
      await storage.auth.users.updateStatus({
        projectId,
        id: "usr_bo",
        status: "suspended",
      })
    } else {
      await storage.auth.groupMemberships.remove({
        projectId,
        userId: "usr_bo",
        groupId: "staff",
      })
    }

    await bo.branches.copies.create(NAME)
    const refused = await until(copyOf(host, BO), (copy) => copy?.error != null)

    expect(refused?.error).toContain(reason)
    expect(lab.data.slice(asked)).toEqual(DROPPED)
  })

  // The project's CI asks with its service account's token. Guard check: look every requester up as
  // a user in `activeGroupIds` (`copies.ts`).
  test("are made for a service account that manages the project's code, while it is active", async () => {
    const { host, storage } = await branchWithCopy()
    const id = "svc_ci"
    const at = new Date()
    await storage.auth.serviceAccounts.create({
      id,
      projectId,
      name: "CI",
      createdByPrincipal: { type: "user", id: "usr_bo" },
      createdAt: at,
      updatedAt: at,
    })
    await storage.auth.serviceAccountGroupMemberships.upsert({
      projectId,
      serviceAccountId: id,
      groupId: "staff",
      source: "manual",
    })
    const ci = createTestSixb(host, {
      authorization: resolveAuthorizationContext({
        principal: { type: "serviceAccount", id },
        groupIds: ["staff"],
        roles: host.definitions.security.listResolvedRoles(),
      }),
    })

    const preview = async (name: string) =>
      (await storage.hostedBranches.listCopies({ projectId, branch: name })).at(0) ?? null

    await ci.branches.create("feature/ci")
    const made = await until(
      () => preview("feature/ci"),
      (copy) => copy?.takenAt != null
    )
    expect(made?.error).toBeNull()

    await storage.auth.serviceAccounts.update({ projectId, id, status: "suspended" })
    await ci.branches.create("feature/late")
    const refused = await until(
      () => preview("feature/late"),
      (copy) => copy?.error != null
    )
    expect(refused?.error).toContain("is no longer an active service account")
  })

  // Its row names what production still holds: it stays until every provider let go, and says why.
  // Guard check: return rather than throw `RetryLater` from `dropCopy` (`copies.ts`).
  test("keep their row while production cannot drop them, and are tried again minutes later", async () => {
    const { lab, host, bo } = await branchWithCopy()
    await bo.branches.copies.create(NAME)
    const { name } = await copied(host, BO)

    lab.dropsFail = true
    await bo.branches.copies.delete(name)
    const kept = await until(copyOf(host, BO), (copy) => copy?.error != null)
    expect(kept).toMatchObject({ wanted: "deleted", error: "lock timeout" })

    // Not at every look: a provider in trouble is left a while.
    const drops = lab.drops
    lab.dropsFail = false
    await pass(COPY_DROP_RETRY_MS / 2)
    expect(lab.drops).toBe(drops)

    await until(copyOf(host, BO), (copy) => copy === null)
    expect(lab.drops).toBe(drops + 1)
  })

  // A deploy stops a worker mid-copy: nothing failed, and the next one takes the copy at once.
  // Guard check: drop the `fence` that opens the `catch` of `makeCopy` (`copies.ts`): the project
  // hears of a failure that is none.
  test("are made by the next worker when theirs stops under them", async () => {
    const reported: string[] = []
    const { lab, host } = await setup({
      started: false,
      host: { onError: (error) => void reported.push(error.message) },
    })
    const large = gate()
    lab.copyGate = large.held
    const first = new BranchCopyWorker(host)
    await first.start()
    await until(
      async () => lab.data,
      (calls) => calls.includes("create storage")
    )

    const stopped = first.stop()
    large.open()
    await settled(stopped)
    expect(await copyOf(host)()).toMatchObject({ takenAt: null, error: null })

    await makeCopies(host)
    await copied(host)
    await flushSixbErrors(host)
    expect(lab.data).toEqual([...DROPPED, "create storage", ...MADE])
    expect(reported).toEqual([])
  })

  // A copy large enough to kill its worker every time once read as on its way for good. Guard
  // check: drop `giveUp` from the job's handler (`copies.ts`).
  test("say so once they lost every worker that made them", async () => {
    const { lab, host, storage } = await setup({ started: false })
    for (let lost = 0; lost < 5; lost += 1) {
      expect(await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })).not.toBeNull()
      jest.setSystemTime(Date.now() + HOUR_MS)
    }

    await makeCopies(host)
    const given = await until(copyOf(host), (copy) => copy?.error != null)

    expect(given).toMatchObject({
      takenAt: null,
      error: "Its worker stopped 5 times before it could finish.",
    })
    expect(lab.data).toEqual([])
  })
})

// The branch worker looks at the project's copies every minute.
describe("the copies a branch worker looks after", () => {
  const work = async (host: ConstructorParameters<typeof BranchWorker>[0]) => {
    const worker = new BranchWorker(host, { productionEnv: settings.productionEnv })
    await worker.start()
    return worker
  }

  // Guard check: return false from `isUnused` (`worker.ts`), or give both kinds one bound.
  test("go once unused, an agent's after 2 days and a person's after 7, never the preview's", async () => {
    const { host, bo } = await branchWithCopy()
    await bo.branches.copies.create(NAME)
    await copied(host, BO)
    await askForAgentCopy(host, "usr_bo")
    await copied(host, AGENT)
    const holders = async () =>
      (await host.storage.hostedBranches!.listCopies({ projectId })).map(
        ({ holder }) => holder.kind
      )

    const worker = await work(host)
    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.agent - HOUR_MS)
    await pass(2 * 60_000)
    expect((await holders()).sort()).toEqual(["agent", "person", "preview"])

    jest.setSystemTime(Date.now() + 2 * HOUR_MS)
    await until(copyOf(host, AGENT), (copy) => copy === null)
    expect((await holders()).sort()).toEqual(["person", "preview"])

    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.person - COPY_UNUSED_MS.agent)
    await until(copyOf(host, BO), (copy) => copy === null)
    await pass(2 * 60_000)
    expect(await holders()).toEqual(["preview"])
    await settled(worker.stop())
  })

  // Guard check: drop `runtimeOnCopy` from `isUnused` (`worker.ts`).
  test("stay while a runtime is on them, however long ago it was opened", async () => {
    const { host, bo, runtime, storage } = await branchBoRuns()
    const used = new Date()
    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.person + HOUR_MS)
    await bo.branches.copies.keepOpen(runtime)
    // As if its use went unwritten: the runtime alone keeps it.
    await storage.hostedBranches.updateCopy(
      { projectId, name: runtime.copy, at: new Date() },
      { lastUsedAt: used }
    )

    const worker = await work(host)
    await flush()
    await pass(30_000)
    await settled(worker.stop())

    expect(await copyOf(host, BO)()).toMatchObject({ wanted: "kept", runtime: { endedAt: null } })
  })

  // A copy holds all of production: whoever may no longer have one keeps none, their agents'
  // included. Guard check: drop `copyRefusal` from `lookAfterCopies` (`worker.ts`).
  test("go once their person may no longer manage the project's code, and nobody else's", async () => {
    const { host, bo, member, storage } = await branchWithCopy()
    const ada = await member("ada")
    await bo.branches.copies.create(NAME)
    await ada.branches.copies.create(NAME)
    await copied(host, BO)
    const kept = await copied(host, ADA)
    await askForAgentCopy(host, "usr_bo")
    await copied(host, AGENT)
    await storage.auth.groupMemberships.remove({ projectId, userId: "usr_bo", groupId: "staff" })

    const worker = await work(host)
    await until(copyOf(host, BO), (copy) => copy === null)
    await until(copyOf(host, AGENT), (copy) => copy === null)
    await settled(worker.stop())

    // The preview's is the branch's, whoever created it.
    expect(await copyOf(host)()).toMatchObject({ wanted: "kept", takenAt: expect.any(Date) })
    expect(await copyOf(host, ADA)()).toEqual(kept)
  })

  // Guard check: drop the `copyNeedsWork` case from `lookAfterCopies` (`worker.ts`).
  test("are made though the job that would make them was lost", async () => {
    const { host } = await branchWithCopy()
    const { name } = await askForAgentCopy(host, "usr_bo", { job: false })
    await pass(COPY_WAIT_MS * 3)
    expect((await copyOf(host, AGENT)())?.takenAt).toBeNull()

    const worker = await work(host)
    expect((await copied(host, AGENT)).name).toBe(name)
    await settled(worker.stop())
  })

  // Five failed drops fail the job for good, while production still holds the data. Guard check:
  // ask with `replace: false` in `lookAfterCopies` (`worker.ts`).
  test("are dropped at last though their job was given up", async () => {
    const { lab, host, bo, storage } = await branchWithCopy()
    await bo.branches.copies.create(NAME)
    const { name } = await copied(host, BO)
    lab.dropsFail = true
    await bo.branches.copies.delete(name)
    const job = () => storage.jobs.get({ projectId, kind: "branch.copy", key: name })
    await until(job, (current) => current?.state === "failed", { stepMs: 60_000 })

    lab.dropsFail = false
    const worker = await work(host)
    await until(copyOf(host, BO), (copy) => copy === null)
    await settled(worker.stop())
  })

  // Its workers never came back to say it, nor to drop what they had made. Guard check: end the
  // attempt in `keepError` (`copies.ts`): what they made stays, and nothing knows of it.
  test("leave nothing in production's storage once they lost every worker that made them", async () => {
    const { host, bo, storage } = await setup({ started: false })
    const { name } = (await copyOf(host)())!
    await storage.hostedBranches.updateCopy(
      { projectId, name, at: new Date() },
      { attempt: { id: "lost", startedAt: new Date() } }
    )
    await host.storage.branches?.create(name)
    for (let lost = 0; lost < 5; lost += 1) {
      await storage.jobs.claimNext({ projectId, kinds: ["branch.copy"] })
      jest.setSystemTime(Date.now() + HOUR_MS)
    }

    const worker = await work(host)
    const cleared = await until(copyOf(host), (copy) => copy?.error != null && !copy.attempt)
    await settled(worker.stop())

    expect(cleared?.error).toContain("Its worker stopped 5 times")
    expect(await host.storage.branches?.list()).toEqual([])

    // Asked for again, it is made as any other.
    await bo.branches.create(NAME)
    await makeCopies(host)
    expect((await copied(host)).error).toBeNull()
  })

  // A branch nobody previews is its people's copies: it goes with the last one. Guard check: drop
  // the case of a branch without copies from `settleStopped` (`worker.ts`).
  test("take their branch with them when the last one goes", async () => {
    const other = "feature/credit-notes"
    const { host, bo, storage } = await branchWithCopy()
    await bo.branches.copies.create(other)
    const { name } = await copied(host, BO, other)
    const worker = await work(host)
    await pass(COPY_WAIT_MS * 3)
    expect(await storage.hostedBranches.get({ projectId, name: other })).not.toBeNull()

    await bo.branches.copies.delete(name)
    await until(
      () => storage.hostedBranches.get({ projectId, name: other }),
      (branch) => branch === null
    )
    await settled(worker.stop())

    expect((await bo.branches.list()).map((branch) => branch.name)).toEqual([NAME])
  })

  // The worker reads a branch's copies, then deletes it: a copy asked for in between keeps it.
  // Guard check: have the storage's `delete` remove a branch whatever copies it has.
  test("keep their branch when one is asked for as the worker deletes it", async () => {
    const other = "feature/credit-notes"
    const { host, bo, member, storage } = await branchWithCopy()
    const ada = await member("ada")
    await bo.branches.copies.create(other)
    const { name } = await copied(host, BO, other)
    await bo.branches.copies.delete(name)
    await until(copyOf(host, BO, other), (copy) => copy === null)

    let asked = false
    replaceStore(storage, "hostedBranches", (rows) =>
      storeWith(rows, {
        listCopies: async (input) => {
          const read = await rows.listCopies(input)
          if (!asked) {
            asked = true
            await ada.branches.copies.create(other)
          }
          return read
        },
      })
    )
    const worker = await work(host)
    await copied(host, ADA, other)
    await settled(worker.stop())

    expect(asked).toBe(true)
    expect(await storage.hostedBranches.get({ projectId, name: other })).toMatchObject({
      wanted: "stopped",
    })
  })
})
