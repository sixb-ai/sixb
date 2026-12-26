import { describe, expect, jest, test } from "bun:test"
import { InMemoryStorage, type SixbHostView } from "@sixb/core"
import type { HostedBranchCopyHolder } from "@sixb/core/storage"
import { COPY_WAIT_MS } from "../src/copies"
import { BranchWorker, COPY_UNUSED_MS } from "../src/worker"
import {
  AGENT,
  askForAgentCopy,
  copied,
  copyOf,
  gate,
  makeCopies,
  NAME,
  pass,
  projectId,
  replaceStore,
  row,
  settled,
  setup,
  storeWith,
  until,
  useLab,
} from "./helpers/lab"

// The branch worker looks at the project's branches every minute, beside the copies it makes
// (`copies.test.ts`) and the remote it reads (`mirror.test.ts`).

useLab()

const BO: HostedBranchCopyHolder = { kind: "person", userId: "usr_bo" }
const ADA: HostedBranchCopyHolder = { kind: "person", userId: "usr_ada" }

const HOUR_MS = 60 * 60_000

/** The host, but for `overrides`. */
function hostWith(host: SixbHostView, overrides: Partial<SixbHostView>): SixbHostView {
  return Object.assign(Object.create(Object.getPrototypeOf(host)), host, overrides)
}

async function work(host: SixbHostView): Promise<BranchWorker> {
  const worker = new BranchWorker(host)
  await worker.start()
  return worker
}

/** Bo's branch, with a copy for its preview and one for Bo, both made. */
async function branchWithCopies(options: Parameters<typeof setup>[0] = {}) {
  const lab = await setup(options)
  await makeCopies(lab.host)
  await lab.bo.branches.previews.create(NAME)
  await copied(lab.host)
  await lab.bo.branches.copies.create(NAME)
  await copied(lab.host, BO)
  return lab
}

describe("the branch worker", () => {
  // Guard check: return null from `unmetRequirement` (`worker.ts`): it starts, and fails each copy.
  test("needs storage that keeps the branches, and providers that branch what they hold", async () => {
    const { host } = await setup()

    expect(BranchWorker.unmetRequirement(host)).toBeNull()
    const keepsNone = Object.assign(new InMemoryStorage(), { hostedBranches: undefined })
    expect(BranchWorker.unmetRequirement(hostWith(host, { storage: keepsNone }))).toContain(
      "@sixb/pg"
    )

    const lakeStorage = {} as SixbHostView["lakeStorage"]
    expect(() => new BranchWorker(hostWith(host, { lakeStorage }))).toThrow(
      "[SixbBranchWorker] The branch worker needs production's lake storage"
    )
  })

  // A copy is long, and lost if it is cut short: a drain waits for it, as long as it may. Guard
  // check: leave `copies` out of `drain` (`worker.ts`).
  test("waits for the copy under way as it drains", async () => {
    const { host, lab, bo } = await setup()
    await bo.branches.copies.create(NAME)
    const large = gate()
    lab.copyGate = large.held
    const worker = await work(host)
    await until(
      async () => lab.data,
      (data) => data.includes("create storage")
    )

    let ended = false
    const drained = worker.drain().finally(() => {
      ended = true
    })
    await pass(COPY_WAIT_MS * 3)
    expect(ended).toBe(false)

    large.open()
    await settled(drained)

    expect(await drained).toBe(true)
    expect(await copyOf(host, BO)()).toMatchObject({ takenAt: expect.any(Date), error: null })
  })

  // Its row names the copies production still holds: one that cannot be dropped yet keeps it. Guard
  // check: delete the branch before its copies are dropped in `dropCopy` (`copies.ts`), and have the
  // storage's `delete` allow it.
  test("forgets a deleted branch only once production dropped each of its copies", async () => {
    const { host, lab, bo } = await branchWithCopies()
    lab.dropFailure = new Error("lock timeout")

    await bo.branches.delete(NAME)
    const worker = await work(host)
    const left = () => host.storage.hostedBranches!.listCopies({ projectId })
    await until(left, (copies) => copies.length === 1 && copies[0]?.error === "lock timeout")
    expect(await row(host)()).not.toBeNull()

    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
    expect(await left()).toEqual([])
    expect(await host.storage.branches?.list()).toEqual([])
  })

  // The worker that dropped its last copy stopped before it deleted the branch. Guard check: drop
  // the case of a branch without copies from `lookAfterBranches` (`worker.ts`).
  test("forgets a branch left without copies", async () => {
    const { host, storage, bo } = await setup()
    const { name } = await bo.branches.copies.create(NAME)
    const copy = (await storage.hostedBranches.getCopy({ projectId, name }))!
    await storage.hostedBranches.deleteCopy({ projectId, name, revision: copy.revision })

    const worker = await work(host)
    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
  })
})

describe("the copies a branch worker looks after", () => {
  // Guard check: return false from `isUnused` (`worker.ts`), or give each kind one bound.
  test("go once unused, an agent's after 2 days, and a person's or a preview's never deployed after 7", async () => {
    const { host } = await branchWithCopies()
    await askForAgentCopy(host, "usr_bo")
    await copied(host, AGENT)
    const holders = async () =>
      (await host.storage.hostedBranches!.listCopies({ projectId }))
        .map(({ holder }) => holder.kind)
        .sort()

    const worker = await work(host)
    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.agent - HOUR_MS)
    await pass(2 * 60_000)
    expect(await holders()).toEqual(["agent", "person", "preview"])

    jest.setSystemTime(Date.now() + 2 * HOUR_MS)
    await until(copyOf(host, AGENT), (copy) => copy === null)
    expect(await holders()).toEqual(["person", "preview"])

    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.person - COPY_UNUSED_MS.agent)
    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
    expect(await holders()).toEqual([])
  })

  // It runs where the project's previews run, on a copy nothing else keeps: only its deploy says
  // when it ends. Guard check: drop the `branch.deployment` case from `lookAfterCopy` (`worker.ts`).
  test("stay while a preview is deployed on them, however long nobody opens it", async () => {
    const previewDomain = "shop-preview.dev"
    const { host, bo } = await branchWithCopies({ host: { previewDomain } })
    await bo.branches.previews.deployed(NAME, { commit: "9f2c1ab" })

    const worker = await work(host)
    jest.setSystemTime(Date.now() + 10 * COPY_UNUSED_MS.preview)
    await until(copyOf(host, BO), (copy) => copy === null)
    await pass(2 * 60_000)
    await settled(worker.stop())

    expect(await copyOf(host)()).toMatchObject({ wanted: "kept", takenAt: expect.any(Date) })
    expect((await row(host)())?.deployment?.commit).toBe("9f2c1ab")
  })

  // Guard check: drop `runtimeOnCopy` from `isUnused` (`worker.ts`).
  test("stay while a runtime is on them, however long ago it was opened", async () => {
    const { host, bo, storage } = await branchWithCopies()
    const result = await bo.branches.copies.open(NAME, { machine: "bo-laptop" })
    if (result.status !== "open") throw new Error("Bo's copy is not open.")
    const used = new Date()
    jest.setSystemTime(Date.now() + COPY_UNUSED_MS.person + HOUR_MS)
    await bo.branches.copies.keepOpen(result.opened)
    // As if its use went unwritten: the runtime alone keeps it.
    await storage.hostedBranches.updateCopy(
      { projectId, name: result.opened.copy, at: new Date() },
      { lastUsedAt: used }
    )

    // The preview nobody deployed goes meanwhile: the worker looked.
    const worker = await work(host)
    await until(copyOf(host), (copy) => copy === null)
    await settled(worker.stop())

    expect(await copyOf(host, BO)()).toMatchObject({ wanted: "kept", runtime: { endedAt: null } })
  })

  // A copy holds all of production: whoever may no longer have one keeps none, their agents'
  // included. Guard check: drop `copyRefusal` from `lookAfterCopy` (`worker.ts`).
  test("go once their person may no longer manage the project's code, and nobody else's", async () => {
    const { host, member, storage } = await branchWithCopies()
    const ada = await member("ada")
    await ada.branches.copies.create(NAME)
    const kept = await copied(host, ADA)
    await askForAgentCopy(host, "usr_bo")
    await copied(host, AGENT)
    await storage.auth.groupMemberships.remove({ projectId, userId: "usr_bo", groupId: "staff" })

    const worker = await work(host)
    await until(copyOf(host, BO), (copy) => copy === null)
    await until(copyOf(host, AGENT), (copy) => copy === null)
    await settled(worker.stop())

    // The preview's is the project's, whoever asked for it.
    expect(await copyOf(host)()).toMatchObject({ wanted: "kept", takenAt: expect.any(Date) })
    expect(await copyOf(host, ADA)()).toEqual(kept)
  })

  // Guard check: drop the `copyNeedsWork` case from `lookAfterCopy` (`worker.ts`).
  test("are made though the job that would make them was lost", async () => {
    const { host } = await branchWithCopies()
    const { name } = await askForAgentCopy(host, "usr_bo", { job: false })
    await pass(COPY_WAIT_MS * 3)
    expect((await copyOf(host, AGENT)())?.takenAt).toBeNull()

    const worker = await work(host)
    expect((await copied(host, AGENT)).name).toBe(name)
    await settled(worker.stop())
  })

  // Five failed drops fail the job for good, while production still holds the data. Guard check: drop
  // the `copyNeedsWork` case from `lookAfterCopy` (`worker.ts`).
  test("are dropped at last though their job was given up", async () => {
    const { lab, host, bo, storage } = await branchWithCopies()
    const { name } = (await copyOf(host, BO)())!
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
    const { host, bo, storage } = await setup()
    await bo.branches.copies.create(NAME)
    const { name } = (await copyOf(host, BO)())!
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
    const cleared = await until(copyOf(host, BO), (copy) => copy?.error != null && !copy.attempt)

    expect(cleared?.error).toContain("Its worker stopped 5 times")
    expect(await host.storage.branches?.list()).toEqual([])

    // Asked for again, it is made as any other.
    await bo.branches.copies.create(NAME)
    expect((await copied(host, BO)).error).toBeNull()
    await settled(worker.stop())
  })

  // Dropping the last copy deletes its branch: one asked for in between keeps it. Guard check: drop
  // the revision from the storage's `delete` of a branch, and have it delete one that has copies.
  test("keep their branch when one is asked for as the last one goes", async () => {
    const { host, bo, member, storage } = await setup()
    const ada = await member("ada")
    await makeCopies(host)
    await bo.branches.copies.create(NAME)
    const { name } = await copied(host, BO)

    let asked = false
    replaceStore(storage, "hostedBranches", (rows) =>
      storeWith(rows, {
        delete: async (input) => {
          if (!asked) {
            asked = true
            await ada.branches.copies.create(NAME)
          }
          return rows.delete(input)
        },
      })
    )
    await bo.branches.copies.delete(name)
    await copied(host, ADA)

    expect(asked).toBe(true)
    expect((await bo.branches.list()).map((branch) => branch.name)).toEqual([NAME])
  })
})
