import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  type AuthorizationContext,
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
  resolveAuthorizationContext,
  type SandboxFactory,
  SixbHost,
} from "../src"
import { InMemoryBlobStorage } from "../src/blob-storage"
import { BRANCH_ATTACHMENT_LEASE_MS } from "../src/branches"
import type { BranchAttachment, BranchAttachResult } from "../src/branches/execution"
import { InMemoryLakeStorage } from "../src/lake-storage"
import { InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { branchable } from "./helpers/branchable"
import { groupsOf } from "./helpers/view-conditions"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// A shop's production: Bo and Ada manage the project's code. A machine attaches to a branch
// (`sixb dev --branch`): it takes a lease, and nothing else of production's. The branch worker's
// side is `@sixb/branch-worker`'s lab and e2e.

const projectId = "branch-attachments"
const NAME = "feature/invoices"
const NOW = new Date("2026-11-30T09:00:00.000Z")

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

/** A provider that runs branches, for the branch's sandbox: nothing here creates one. */
const sandboxes: SandboxFactory = {
  runsBranches: true,
  supportsRequestCredentials: true,
  create: () => Promise.reject(new Error("Attaching runs no sandbox.")),
}

afterEach(() => {
  setSystemTime()
})

async function deploy() {
  setSystemTime(NOW)
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    groups: groupsOf(roles),
    roles,
    source: { repository: "acme/shop" },
    ...createTestRuntimeDeps(),
    storage,
    lakeStorage: branchable(new InMemoryLakeStorage(), new InMemoryLakeStorage()),
    blobStorage: branchable(new InMemoryBlobStorage(), new InMemoryBlobStorage()),
    sandboxes,
  })

  for (const [id, email] of [
    ["usr_bo", "bo@example.com"],
    ["usr_ada", "ada@example.com"],
  ] as const) {
    await storage.auth.users.create({ projectId, id, email, displayName: email.split("@")[0] })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: id,
      groupId: "staff",
      source: "manual",
    })
  }
  return { host, storage }
}

function as(host: SixbHost, userId = "usr_bo", groupIds: readonly string[] = ["staff"]) {
  const authorization: AuthorizationContext = resolveAuthorizationContext({
    principal: { type: "user", id: userId },
    groupIds,
    roles: host.definitions.security.listResolvedRoles(),
  })
  return createTestSixb(host, { authorization }).branches
}

/**
 * The branch's copy, made by production: what the worker writes once its providers branched. The
 * clock stands still here, so it is taken as it was asked for.
 */
async function loaded(storage: InMemoryStorage) {
  await storage.hostedBranches.update(
    { projectId, name: NAME, at: new Date() },
    { data: { takenAt: new Date() } }
  )
}

function attachment(result: BranchAttachResult): BranchAttachment {
  if (result.status !== "attached") throw new Error(`Not attached: ${JSON.stringify(result)}`)
  return result.attachment
}

const row = (storage: InMemoryStorage) => storage.hostedBranches.get({ projectId, name: NAME })

describe("attaching a machine to a branch", () => {
  // `sixb dev --branch` creates its branch first, then attaches: an attach of its own once opened a
  // branch under any name typed. Guard check: create the branch in `attach` again
  // (`branches/execution.ts`): the typo is a branch, waiting for its copy.
  test("refuses a branch nobody created", async () => {
    const { host, storage } = await deploy()

    const refused = await as(host)
      .attach(NAME, { machine: "bo-laptop" })
      .catch((error: unknown) => error)

    expect(String(refused)).toContain(`There is no branch '${NAME}'. Create it first.`)
    expect(await storage.hostedBranches.list({ projectId })).toEqual([])
  })

  // `sixb dev --branch` asks every few seconds while production copies, and stops once the copy
  // reads failed: asking again is the next run's, by creating the branch. Guard checks: ask for a
  // failed copy again in `attach`, as `askedAgain` does (`branches/execution.ts`): every poll
  // takes a new copy; write `wanted: "running"` with the lease there: a machine starts the
  // branch's sandbox behind it.
  test("waits while production copies, and on a copy that failed, writing nothing", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    const created = await row(storage)

    expect(await as(host).attach(NAME, { machine: "bo-laptop" })).toMatchObject({
      status: "waiting",
      retryAfterMs: 3_000,
      branch: { name: NAME, wanted: "stopped", data: { state: "copying" }, attachment: null },
    })
    expect((await row(storage))?.revision).toBe(created?.revision)

    // A refresh asked for after the copy: production makes the new one first.
    await loaded(storage)
    setSystemTime(new Date(NOW.getTime() + 60_000))
    await as(host).refresh(NAME)
    expect((await as(host).attach(NAME, { machine: "bo-laptop" })).status).toBe("waiting")

    // The new copy fails in production.
    const failed = await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { data: null, copyError: "The lake ran out of disk." }
    )
    expect(await as(host).attach(NAME, { machine: "bo-laptop" })).toMatchObject({
      status: "waiting",
      branch: { data: { state: "failed", error: "The lake ran out of disk." } },
    })
    expect((await row(storage))?.revision).toBe(failed?.revision)

    // Copied again: the machine runs the branch, and its sandbox stays as it was.
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { data: { takenAt: new Date(NOW.getTime() + 90_000) }, copyError: null }
    )
    expect((await as(host).attach(NAME, { machine: "bo-laptop" })).status).toBe("attached")
    expect((await row(storage))?.wanted).toBe("stopped")
  })

  // Guard check: give the attachment `branch.createdBy` as its `userId` in `attach`
  // (`branches/execution.ts`): Ada's machine holds Bo's branch as Bo.
  test("gives the machine its lease and when the copy was taken, nothing of production's", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)

    const attached = attachment(await as(host, "usr_ada").attach(NAME, { machine: "ada-laptop" }))
    const { secret } = attached

    expect(attached).toEqual({
      id: expect.stringMatching(/^att_/),
      secret: expect.stringMatching(/^sixb_attach_/),
      branch: NAME,
      // Bo opened the branch, Ada attached it: her machine signs her in, in her groups.
      userId: "usr_ada",
      person: { id: "usr_ada", email: "ada@example.com", displayName: "ada", groupIds: ["staff"] },
      expiresAt: new Date(NOW.getTime() + BRANCH_ATTACHMENT_LEASE_MS),
      renewEveryMs: 20_000,
      copy: { takenAt: NOW },
    })

    // Production keeps the secret's hash only, and shows who runs the branch.
    const stored = await row(storage)
    expect(JSON.stringify(stored)).not.toContain(secret)
    expect((await as(host).get(NAME))?.attachment).toEqual({
      userId: "usr_ada",
      machine: "ada-laptop",
      attachedAt: NOW,
      expiresAt: attached.expiresAt,
    })
  })

  // Guard check: attach without the `holder && !sameMachine && !options.takeOver` refusal.
  test("refuses a second machine, naming who runs the branch, unless it takes over", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const bo = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    const refused = await as(host, "usr_ada")
      .attach(NAME, { machine: "ada-laptop" })
      .catch((error: unknown) => error)
    expect(refused).toMatchObject({
      code: "branch.attached",
      message: `[Sixb] Branch '${NAME}' runs on bo's machine (bo-laptop) since ${NOW.toISOString()}. Wait until they stop, or take it over to end theirs.`,
    })

    const ada = attachment(
      await as(host, "usr_ada").attach(NAME, { machine: "ada-laptop", takeOver: true })
    )
    expect((await row(storage))?.attachment?.id).toBe(ada.id)

    // Bo's machine hears it is over, and why.
    const ended = await as(host)
      .renewAttachment(NAME, bo)
      .catch((error: unknown) => error)
    expect(ended).toMatchObject({
      code: "branch.attachment_ended",
      message: `[Sixb] This machine no longer runs branch '${NAME}': ada took it over on ada-laptop. Attach again.`,
    })
  })

  // A `sixb dev --branch` that crashed comes back within the minute its lease still lasts.
  test("lets the same person's same machine attach again without taking over", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const before = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    const again = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    expect(again.id).not.toBe(before.id)
    expect(
      String(
        await as(host)
          .renewAttachment(NAME, before)
          .catch((e: unknown) => e)
      )
    ).toContain("took it over on bo-laptop")
  })

  // Both read the branch free, and both write a lease over the same revision. Guard check:
  // drop `revision` from the lease's update in `attach`: both machines get a lease.
  test("gives one lease to two machines attaching at once", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)

    const results = await Promise.all([
      as(host)
        .attach(NAME, { machine: "bo-laptop" })
        .catch((error: unknown) => error),
      as(host, "usr_ada")
        .attach(NAME, { machine: "ada-laptop" })
        .catch((error: unknown) => error),
    ])

    const attached = results.filter(
      (result) => (result as BranchAttachResult).status === "attached"
    )
    const refused = results.filter(
      (result) => (result as { code?: string }).code === "branch.attached"
    )
    expect(attached).toHaveLength(1)
    expect(refused).toHaveLength(1)
  })

  test("renews the lease, and lets it lapse a minute after the last renewal", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    setSystemTime(new Date(NOW.getTime() + 50_000))
    const renewed = await as(host).renewAttachment(NAME, lease)
    expect(renewed.expiresAt).toEqual(new Date(NOW.getTime() + 110_000))

    // Guard check: drop the expiry check from `attachmentEnded`.
    setSystemTime(new Date(NOW.getTime() + 111_000))
    expect((await as(host).get(NAME))?.attachment).toBeNull()
    expect(
      await as(host)
        .renewAttachment(NAME, lease)
        .catch((e: unknown) => e)
    ).toMatchObject({
      code: "branch.attachment_ended",
      message: expect.stringContaining("its lease lapsed"),
    })
  })

  // A push while the machine holds the branch reaches the sandbox's checkout only, and the sandbox
  // runs it once the machine lets go only if it was started: the renewal is how the machine hears
  // of both. Guard check: answer `sandboxRuns: true` whatever is wanted, in `afterLease`
  // (`branches/execution.ts`): the machine says its sandbox takes over the branch nobody started.
  test("says where the branch's remote stands, and whether its sandbox runs it, at each renewal", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
    const pushed = "c0ffee1".padEnd(40, "0")

    const before = await as(host).renewAttachment(NAME, lease)
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { remoteCommit: pushed }
    )
    await as(host).start(NAME)
    const after = await as(host).renewAttachment(NAME, lease)

    expect(before).toMatchObject({ remoteCommit: null, sandboxRuns: false })
    expect(after).toMatchObject({ remoteCommit: pushed, sandboxRuns: true })
    expect((await as(host).get(NAME))?.remoteCommit).toBe(pushed)
  })

  // `sixb dev --branch` asks whenever its dev process reports an error. Guard check: drop the
  // early return in `renewAttachment`: each ask writes the row, and the remote's mirror, writing
  // over the revision it read, loses its turn.
  test("only checks a lease renewed within the last 10 s, writing nothing", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
    const revision = (await row(storage))?.revision

    setSystemTime(new Date(NOW.getTime() + 9_000))
    expect((await as(host).renewAttachment(NAME, lease)).expiresAt).toEqual(
      new Date(NOW.getTime() + BRANCH_ATTACHMENT_LEASE_MS)
    )
    expect((await row(storage))?.revision).toBe(revision)

    setSystemTime(new Date(NOW.getTime() + 11_000))
    await as(host).renewAttachment(NAME, lease)
    expect((await row(storage))?.revision).not.toBe(revision)
  })

  // Guard check: renew through `hostedStorage()` instead of `store()`.
  test("refuses to renew once the person may manage branches no more", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    const refused = await as(host, "usr_bo", ["sales"])
      .renewAttachment(NAME, lease)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("not allowed")
  })

  test("refuses a renewal with another secret, or by another person", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    for (const attempt of [
      as(host).renewAttachment(NAME, { id: lease.id, secret: `${lease.secret}x` }),
      as(host, "usr_ada").renewAttachment(NAME, lease),
    ]) {
      expect(await attempt.catch((e: unknown) => e)).toMatchObject({
        code: "branch.attachment_ended",
      })
    }
  })

  // The machine ran on the copy a refresh replaces, and on the data a delete drops. The lease is
  // revoked, not removed: the machine may run on the branch's data until its next renewal, so the
  // branch's worker leaves that data alone until the lease expires or the machine releases it
  // (`attachment.test.ts` in `@sixb/branch-worker`). Guard checks: write `attachment: null` in
  // `refresh` (`branches/execution.ts`): the revoked lease is gone from the row; return null for
  // `revokedAttachment` in `toBranchView`: the Console no longer says whose machine it waits for.
  test("revokes the lease when the branch is refreshed or deleted", async () => {
    for (const [ask, reason] of [
      ["refresh", "refreshed from production"],
      ["delete", "it was deleted"],
    ] as const) {
      const { host, storage } = await deploy()
      await as(host).create(NAME)
      await loaded(storage)
      const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
      setSystemTime(new Date(NOW.getTime() + 5_000))

      await as(host)[ask](NAME)

      expect((await row(storage))?.attachment).toMatchObject({
        id: lease.id,
        expiresAt: lease.expiresAt,
        revokedAt: new Date(NOW.getTime() + 5_000),
      })
      // Nobody holds the branch any more, but the Console says whose machine it still waits for.
      expect(await as(host).get(NAME)).toMatchObject({
        attachment: null,
        revokedAttachment: { userId: "usr_bo", machine: "bo-laptop", expiresAt: lease.expiresAt },
      })
      expect(
        await as(host)
          .renewAttachment(NAME, lease)
          .catch((e: unknown) => e)
      ).toMatchObject({ code: "branch.attachment_ended", message: expect.stringContaining(reason) })

      // The machine, told, stops and gives the branch back: nothing holds it from then on.
      await as(host).releaseAttachment(NAME, lease)
      expect((await row(storage))?.attachment).toBeNull()
      if (ask !== "delete") expect((await as(host).get(NAME))?.revokedAttachment).toBeNull()
    }
  })

  // A stop is its sandbox's: the machine runs the branch on the same data, and goes on. Guard
  // check: revoke the lease in `stop` (`branches/execution.ts`), as it once did: Bo's
  // `sixb dev --branch` ends when someone stops the preview.
  test("leaves a machine running the branch when its sandbox is stopped", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    await as(host).start(NAME)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
    setSystemTime(new Date(NOW.getTime() + 15_000))

    await as(host).stop(NAME)

    expect((await row(storage))?.attachment).toMatchObject({ id: lease.id, revokedAt: null })
    expect(await as(host).get(NAME)).toMatchObject({
      wanted: "stopped",
      attachment: { userId: "usr_bo", machine: "bo-laptop" },
      revokedAttachment: null,
    })
    expect(await as(host).renewAttachment(NAME, lease)).toMatchObject({ sandboxRuns: false })
  })

  test("releases the lease with its secret, and starts the branch's idle time then", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
    setSystemTime(new Date(NOW.getTime() + 30 * 60_000))

    // Another secret releases nothing.
    await as(host).releaseAttachment(NAME, { id: lease.id, secret: "sixb_attach_nope" })
    expect((await row(storage))?.attachment?.id).toBe(lease.id)

    // Its person may manage branches no more: the machine still gives the branch back.
    await as(host, "usr_bo", ["sales"]).releaseAttachment(NAME, lease)

    expect(await row(storage)).toMatchObject({
      attachment: null,
      lastSeenAt: new Date(NOW.getTime() + 30 * 60_000),
    })
    // Released twice is released.
    await as(host).releaseAttachment(NAME, lease)
  })

  test("refuses a branch being deleted", async () => {
    const { host, storage } = await deploy()
    await as(host).create(NAME)
    await loaded(storage)

    await as(host).delete(NAME)
    expect(
      String(
        await as(host)
          .attach(NAME, { machine: "bo" })
          .catch((e: unknown) => e)
      )
    ).toContain("is being deleted")
  })
})
