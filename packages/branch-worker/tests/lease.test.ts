import { describe, expect, jest, test } from "bun:test"
import { BRANCH_LEASE_MS, BRANCH_TICK_MS } from "../src/held-branch"
import { BranchWorker } from "../src/worker"
import {
  gate,
  hold,
  NAME,
  pass,
  projectId,
  ready,
  row,
  settings,
  settled,
  setup,
  until,
  useLab,
} from "./helpers/lab"

useLab()

describe("the lease on a branch", () => {
  // A clone took longer than the lease, which only the tick renewed: a second worker took the
  // branch mid-open, and both made it a sandbox.
  // Guard check: remove the heartbeat from `life` (`held-branch.ts`).
  test("never lapses while its owner opens the branch, however long that takes", async () => {
    const { lab, host } = await setup()
    const clone = gate()
    lab.createGate = clone.held

    const first = new BranchWorker(host, { productionEnv: settings.productionEnv })
    const second = new BranchWorker(host, { productionEnv: settings.productionEnv })
    await first.start()
    await until(
      async () => (await row(host)())?.owner,
      (owner) => owner !== null
    )
    const owner = (await row(host)())?.owner
    await second.start()

    await pass(5 * 60_000, 200)
    expect((await row(host)())?.owner).toBe(owner)

    clone.open()
    await ready(host)
    await settled(second.stop())
    await settled(first.stop())
    expect(lab.created).toHaveLength(1)
  })

  // Guard check: let `claim` skip a branch whose lease lapsed with an owner (`worker.ts`).
  test("lapses once its owner is gone, and another worker takes the branch over", async () => {
    const { lab, host, storage } = await setup()
    // The first owner's process died: its lease stays on the row, renewed by nobody.
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      {
        owner: "branch-worker-gone",
        leaseExpiresAt: new Date(Date.now() + BRANCH_LEASE_MS),
        state: "starting",
      }
    )

    const worker = new BranchWorker(host, { productionEnv: settings.productionEnv })
    await worker.start()
    await pass(BRANCH_LEASE_MS / 2)
    expect((await row(host)())?.owner).toBe("branch-worker-gone")

    await pass(BRANCH_LEASE_MS)
    const taken = await ready(host)
    await settled(worker.stop())

    expect(taken?.owner).not.toBe("branch-worker-gone")
    expect(lab.created).toHaveLength(1)
  })

  // A worker cut off from its storage kept the branch's runtime up after its lease ran out, while
  // another worker could take the branch. Guard check: drop the lease check after the heartbeat's
  // attempts in `renewLease`.
  test("lets the branch go once it cannot renew its lease in time", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    await ready(host)

    const rows = host.storage.hostedBranches!
    rows.update = async () => {
      throw new Error("storage unreachable")
    }
    await pass(BRANCH_LEASE_MS + BRANCH_TICK_MS * 3)
    await settled(held.life)

    expect(lab.kills).toEqual([1])
    expect(lab.destroyed).toEqual(["sandbox-1"])
  })

  // A worker paused past its lease came back to a branch another worker had taken: it stops its
  // own session, which its handle is pinned to, and touches nothing of the branch's. A session it
  // left running kept Vercel from resuming the name. Guard check: return before the sandbox's stop
  // in `release` when the hold is lost, or release a lost branch as any other in `failed`.
  test("stops only its own session when it comes back to a branch another worker took", async () => {
    const { lab, host } = await setup({ resumable: true })
    const held = await hold(host)
    await ready(host)

    // Asleep past its lease, while another worker takes the branch and resumes its sandbox.
    jest.setSystemTime(Date.now() + BRANCH_LEASE_MS * 2)
    await host.storage.hostedBranches!.update(
      { projectId, name: NAME, at: new Date() },
      { owner: "worker-b", leaseExpiresAt: new Date(Date.now() + BRANCH_LEASE_MS) }
    )
    const asked = lab.data.length
    await pass(BRANCH_TICK_MS * 2)
    await settled(held.life)

    expect(lab.kills).toEqual([1])
    expect(lab.stopped).toEqual(["sandbox-1"])
    expect(lab.destroyed).toEqual([])
    expect(lab.data.slice(asked)).toEqual([])
    expect(await row(host)()).toMatchObject({ owner: "worker-b" })
  })

  // A worker asleep mid-delete woke to its next step before its heartbeat, and destroyed the
  // sandbox its new owner was opening. Guard check: drop the `fence` from `teardown`
  // (`held-branch.ts`).
  test("destroys no sandbox of a branch another worker took while it was paused mid-delete", async () => {
    const asleep = gate()
    let deleting = false
    const { lab, host, bo, storage } = await setup({
      resumable: true,
      auth: {
        authorize: async () => ({
          requests: [],
          expiresAt: new Date(Date.now() + 60 * 60_000),
          revoke: async () => {
            deleting = true
            await asleep.held
          },
        }),
      },
    })
    const held = await hold(host)
    await ready(host)
    await bo.branches.delete(NAME)
    await until(
      async () => deleting,
      (began) => began
    )

    // Past its lease, while another worker takes the branch over.
    jest.setSystemTime(Date.now() + BRANCH_LEASE_MS * 2)
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { owner: "worker-b", leaseExpiresAt: new Date(Date.now() + BRANCH_LEASE_MS) }
    )
    asleep.open()
    await settled(held.life)

    expect(lab.destroyed).toEqual([])
    expect(await row(host)()).toMatchObject({ owner: "worker-b", sandbox: expect.any(String) })
  })
})
