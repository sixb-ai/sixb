import { describe, expect, test } from "bun:test"
import type { BranchAttachment, BranchAttachResult } from "@sixb/core"
import { BRANCH_ATTACHMENT_LEASE_MS } from "@sixb/core/internal/branches"
import { BRANCH_IDLE_MS, BRANCH_LEASE_MS, BRANCH_TICK_MS } from "../src/held-branch"
import { BranchWorker } from "../src/worker"
import {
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

// One runtime per branch: while a machine runs the branch (`sixb dev --branch`), its sandbox's
// runtime stops, and starts again on the last push once the machine's lease ends. The machine's
// own side is core's (`branch-attachments.test.ts`); the real instance is `attachment.e2e.ts`'s.

useLab()

function attached(result: BranchAttachResult): BranchAttachment {
  if (result.status !== "attached") throw new Error(`Not attached: ${JSON.stringify(result)}`)
  return result.attachment
}

/** A branch running in its sandbox, and Bo's machine attached to it. */
async function attachedBranch(options: Parameters<typeof setup>[0] = {}) {
  const lab = await setup(options)
  const held = await hold(lab.host)
  await ready(lab.host)

  const lease = attached(await lab.bo.branches.attach(NAME, { machine: "bo-laptop" }))
  return { ...lab, held, lease }
}

/** Bo's machine renewing its lease every 20 s while the clock moves `ms` on. */
async function renewing(
  lab: Awaited<ReturnType<typeof attachedBranch>>,
  ms: number
): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 21_000) {
    await pass(21_000)
    await lab.bo.branches.renewAttachment(NAME, lab.lease)
  }
}

describe("a branch a machine runs", () => {
  // Guard check: drop the `attachment` branch of `tick` (`held-branch.ts`): the sandbox's
  // runtime keeps running beside the machine's.
  test("stops its sandbox's runtime, keeps its sandbox, and never starts it meanwhile", async () => {
    const lab = await attachedBranch()
    const startsBefore = lab.lab.started.length

    const branch = await until(row(lab.host), (current) => current?.state === "stopped")

    expect(lab.lab.kills).toEqual([startsBefore])
    expect(lab.lab.stopped).toEqual([])
    expect(lab.lab.destroyed).toEqual([])
    expect(branch).toMatchObject({ wanted: "running", generation: null })

    // A runtime that exits meanwhile stays down: the machine runs the branch.
    lab.lab.exits.at(-1)?.(1)
    await renewing(lab, 60_000)
    expect(lab.lab.started).toHaveLength(startsBefore)
    await lab.held.stop()
  })

  // Guard check: return early from `pull` while attached: the sandbox would start on an old
  // checkout once the lease ends.
  test("follows pushes in its checkout, and starts on the last one once the lease ends", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const starts = lab.lab.started.length

    const pushed = await lab.repository.commit(NAME, "credit-notes.ts")
    lab.lab.remoteHead = pushed
    await lab.storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { remoteCommit: pushed }
    )
    await renewing(lab, 21_000)

    expect(lab.lab.pulls).toEqual([pushed])
    expect(lab.lab.started).toHaveLength(starts)

    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    const back = await until(row(lab.host), (current) => current?.state === "ready")

    expect(lab.lab.started).toHaveLength(starts + 1)
    expect(back?.commit).toBe(pushed)
    await lab.held.stop()
  })

  // Guard check: return early from `handBack` (`held-branch.ts`): the sandbox never runs the
  // branch again.
  test("starts the sandbox again once the machine's lease lapses", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const starts = lab.lab.started.length

    // The machine stops renewing: its lease lapses a minute later.
    await pass(BRANCH_ATTACHMENT_LEASE_MS + BRANCH_TICK_MS)
    const back = await until(row(lab.host), (current) => current?.state === "ready")

    expect(lab.lab.started).toHaveLength(starts + 1)
    expect(back?.lastSeenAt.getTime()).toBeGreaterThanOrEqual(lab.lease.expiresAt.getTime())

    // The lapsed lease is written away: a renewal that comes late is refused, rather than run the
    // branch on the machine beside its sandbox. Guard check: leave the lease on the row in
    // `handBack`.
    expect(back?.attachment).toBeNull()
    const late = await lab.bo.branches
      .renewAttachment(NAME, lab.lease)
      .catch((error: unknown) => error)
    expect(late).toMatchObject({ code: "branch.attachment_ended" })
    await lab.held.stop()
  })

  // A machine renewed for longer than the branch's idle time, then went to sleep: the branch once
  // stopped, never back in its sandbox. Guard check: drop `lastSeenAt` from `renewAttachment`.
  test("starts its sandbox again when a lease lapses past the branch's idle time", async () => {
    const lab = await attachedBranch()
    await renewing(lab, BRANCH_IDLE_MS + 60_000)
    const starts = lab.lab.started.length

    await pass(BRANCH_ATTACHMENT_LEASE_MS + BRANCH_TICK_MS)
    await until(row(lab.host), (current) => current?.state === "ready")

    expect(await row(lab.host)()).toMatchObject({ wanted: "running" })
    expect(lab.lab.started).toHaveLength(starts + 1)
    await lab.held.stop()
  })

  // A machine that runs the branch needs no sandbox: its provider ending it mid-lease stops the
  // branch only once the lease ends. Guard check: drop `!attachment &&` from the sandbox check.
  test("keeps a machine's lease when the sandbox ends, and stops once the lease ends", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")

    lab.lab.sandboxStatus = "stopped"
    await renewing(lab, 60_000)
    expect((await row(lab.host)())?.wanted).toBe("running")

    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    const stopped = await until(row(lab.host), (current) => current?.wanted === "stopped")
    expect(stopped?.notices.map((notice) => notice.code)).toContain("machine-ended")
    await lab.held.stop()
  })

  // Guard check: drop `!attachment &&` from the idle check in `tick`.
  test("counts the machine's lease as use: it never stops idle while attached", async () => {
    const lab = await attachedBranch()

    await renewing(lab, BRANCH_IDLE_MS + 60_000)

    expect(await row(lab.host)()).toMatchObject({ wanted: "running", state: "stopped" })
    expect(lab.lab.stopped).toEqual([])
    await lab.held.stop()
  })

  test("hands the branch from one machine to another without starting its sandbox", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const starts = lab.lab.started.length

    const ada = attached(
      await lab.bo.branches.attach(NAME, { machine: "bo-desktop", takeOver: true })
    )
    await pass(30_000)
    await lab.bo.branches.renewAttachment(NAME, ada)
    await pass(30_000)

    expect(lab.lab.started).toHaveLength(starts)
    expect((await row(lab.host)())?.attachment?.machine).toBe("bo-desktop")
    await lab.held.stop()
  })

  // A refresh revokes the machine's lease, and the machine learns at its next renewal, up to 20 s
  // on: until then it runs on the branch's data, so a new copy waits for the lease to expire or the
  // machine to give the branch back. Guard check: drop `?? revokedAttachment(branch, now)` from
  // `tick` (`held-branch.ts`): the worker drops the data at its next tick, under the machine.
  test("keeps a refreshed branch's data until the revoked lease expires, then copies it", async () => {
    const lab = await attachedBranch()
    const before = await until(row(lab.host), (current) => current?.state === "stopped")
    const copied = lab.lab.data.length

    await lab.bo.branches.refresh(NAME)
    await pass(BRANCH_ATTACHMENT_LEASE_MS - 10_000)

    expect(lab.lab.data).toHaveLength(copied)
    expect(await row(lab.host)()).toMatchObject({ data: before?.data, state: "stopped" })

    // Unrenewed, the lease expires: the branch is copied again, and runs in its sandbox.
    await pass(10_000 + BRANCH_TICK_MS)
    const back = await until(row(lab.host), (current) => current?.state === "ready")

    expect(lab.lab.data.slice(copied, copied + 3)).toEqual([
      "drop files",
      "drop lake",
      "drop storage",
    ])
    expect(back?.data?.takenAt.getTime()).toBeGreaterThan(before?.data?.takenAt.getTime() ?? 0)
    expect(back?.attachment).toBeNull()
    await lab.held.stop()
  })

  // The release ends the wait: the new copy does not wait for the lease to expire.
  test("copies a refreshed branch as soon as the machine, refused its renewal, releases it", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const copied = lab.lab.data.length

    await lab.bo.branches.refresh(NAME)
    await pass(15_000)
    expect(lab.lab.data).toHaveLength(copied)

    // Its next renewal is refused: `sixb dev` stops, then gives the branch back.
    const renewal = await lab.bo.branches
      .renewAttachment(NAME, lab.lease)
      .catch((error: unknown) => error)
    expect(renewal).toMatchObject({ code: "branch.attachment_ended" })
    await lab.bo.branches.releaseAttachment(NAME, lab.lease)

    await until(row(lab.host), (current) => current?.state === "ready")
    expect(lab.lab.data.slice(copied, copied + 3)).toEqual([
      "drop files",
      "drop lake",
      "drop storage",
    ])
    await lab.held.stop()
  })

  // A deploy between the refresh and the machine's release. Guard check: drop
  // `?? revokedAttachment(branch, now)` from `tick` (`held-branch.ts`): the next worker copies as
  // it takes the branch.
  test("is opened by the next worker without a new copy while a revoked lease holds", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    await lab.bo.branches.refresh(NAME)
    await pass(BRANCH_TICK_MS)
    await lab.held.stop()
    const copied = lab.lab.data.length

    const next = await hold(lab.host)
    await pass(15_000)
    expect(lab.lab.data).toHaveLength(copied)

    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    await until(row(lab.host), (current) => current?.state === "ready")
    expect(lab.lab.data.slice(copied, copied + 3)).toEqual([
      "drop files",
      "drop lake",
      "drop storage",
    ])
    await next.stop()
  })

  // Guard check: drop `untilMachineDone` from `teardown` (`held-branch.ts`): the branch's data is
  // dropped at the worker's next tick, under the machine.
  test("deletes a branch's data only once the machine is done with it", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const copied = lab.lab.data.length

    await lab.bo.branches.delete(NAME)
    await pass(BRANCH_ATTACHMENT_LEASE_MS - 10_000)

    expect(lab.lab.data).toHaveLength(copied)
    expect(await row(lab.host)()).toMatchObject({ wanted: "deleted" })

    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    await until(row(lab.host), (current) => current === null)
    expect(lab.lab.data.slice(copied)).toEqual(["drop files", "drop lake", "drop storage"])
    await settled(lab.held.stop())
  })

  // A stop is the sandbox's: the machine runs on, on the branch's data. Guard check: have `stop`
  // revoke the lease (`execution.ts` in core), as it once did: the machine's renewal is refused.
  test("keeps the machine's lease when the branch is stopped, and starts nothing once it ends", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const copied = lab.lab.data.length
    const starts = lab.lab.started.length

    await lab.bo.branches.stop(NAME)
    await settled(lab.held.life)
    const stopped = await row(lab.host)()

    expect(stopped).toMatchObject({ wanted: "stopped", owner: null })
    expect(stopped?.attachment).toMatchObject({ id: lab.lease.id, revokedAt: null })
    await pass(21_000)
    expect(await lab.bo.branches.renewAttachment(NAME, lab.lease)).toMatchObject({
      sandboxRuns: false,
    })
    expect(lab.lab.data).toHaveLength(copied)

    // Once it ends, the branch stays stopped: a worker leaves it until someone starts it.
    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    const worker = new BranchWorker(lab.host, { productionEnv: settings.productionEnv })
    await worker.start()
    await pass(BRANCH_TICK_MS * 5)
    expect(lab.lab.started).toHaveLength(starts)

    await lab.bo.branches.start(NAME)
    await until(row(lab.host), (current) => current?.state === "ready")
    await settled(worker.stop())
    expect(lab.lab.started).toHaveLength(starts + 1)
  })

  // A machine that gives the branch back as it is stopped: its sandbox's runtime starts only
  // when it is wanted running. Guard check: start the runtime in `handBack` (`held-branch.ts`),
  // as it once did.
  test("starts no runtime for a branch stopped as its machine lets go", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    const starts = lab.lab.started.length

    await lab.bo.branches.stop(NAME)
    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    await settled(lab.held.life)

    expect(await row(lab.host)()).toMatchObject({
      wanted: "stopped",
      state: "stopped",
      attachment: null,
      owner: null,
    })
    expect(lab.lab.started).toHaveLength(starts)
  })

  // A deploy drains the worker: the next worker takes the branch, and the machine runs on.
  test("keeps the machine's lease when its worker lets the branch go", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")

    await lab.held.stop()

    expect((await row(lab.host)())?.attachment?.id).toBe(lab.lease.id)
  })

  test("is opened by a worker without starting its sandbox's runtime", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    await lab.held.stop()
    const starts = lab.lab.started.length

    const next = await hold(lab.host)
    await renewing(lab, 21_000)

    expect(lab.lab.started).toHaveLength(starts)
    expect((await row(lab.host)())?.state).toBe("stopped")

    await lab.bo.branches.releaseAttachment(NAME, lab.lease)
    await until(row(lab.host), (current) => current?.state === "ready")
    expect(lab.lab.started).toHaveLength(starts + 1)
    await next.stop()
  })

  // A branch a machine runs costs a worker no runtime: a full worker takes it all the same, so its
  // sandbox runs it again once the machine hands it back. Guard check: skip it like any other
  // branch when the worker is full in `claim` (`worker.ts`).
  test("is taken by a full worker", async () => {
    const lab = await attachedBranch()
    await until(row(lab.host), (current) => current?.state === "stopped")
    await lab.held.stop()

    // Another branch fills the worker while a worker that died still holds this one's row.
    await lab.storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { owner: "branch-worker-gone", leaseExpiresAt: new Date(Date.now() + BRANCH_LEASE_MS) }
    )
    const other = "feature/credit-notes"
    await lab.repository.branch(other)
    await lab.bo.branches.create(other)
    await lab.bo.branches.start(other)
    await lab.storage.hostedBranches.update(
      { projectId, name: other, at: new Date() },
      { remoteCommit: await lab.repository.commit(other, "credit-notes.ts") }
    )

    const worker = new BranchWorker(lab.host, {
      productionEnv: settings.productionEnv,
      concurrency: 1,
    })
    await worker.start()
    await until(
      () => lab.storage.hostedBranches.get({ projectId, name: other }),
      (current) => current?.owner?.startsWith("branch-worker-") === true
    )

    // The dead worker's claim lapses, the machine renewing its lease meanwhile.
    await renewing(lab, BRANCH_LEASE_MS + 30_000)

    expect((await row(lab.host)())?.owner).toStartWith("branch-worker-")
    expect((await row(lab.host)())?.owner).not.toBe("branch-worker-gone")
    await settled(worker.stop())
  })
})
