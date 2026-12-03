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
  SixbHost,
} from "../src"
import { BRANCH_ATTACHMENT_LEASE_MS } from "../src/branches"
import type { BranchAttachment, BranchAttachResult } from "../src/branches/execution"
import { InMemoryStorage } from "../src/storage"
import { createTestSixb } from "../src/testing"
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

/** The branch's copy, made by production: what the worker writes once its providers branched. */
async function loaded(storage: InMemoryStorage) {
  await storage.hostedBranches.update(
    { projectId, name: NAME, at: new Date() },
    {
      data: {
        takenAt: new Date(NOW.getTime() - 60_000),
      },
    }
  )
}

function attachment(result: BranchAttachResult): BranchAttachment {
  if (result.status !== "attached") throw new Error(`Not attached: ${JSON.stringify(result)}`)
  return result.attachment
}

const row = (storage: InMemoryStorage) => storage.hostedBranches.get({ projectId, name: NAME })

describe("attaching a machine to a branch", () => {
  // `sixb dev --branch` may come before the branch's copy, and before any push: it opens it, and
  // waits.
  test("opens the branch, and says how far it got while production copies it", async () => {
    const { host, storage } = await deploy()

    const first = await as(host).attach(NAME, { machine: "bo-laptop" })

    expect(first).toMatchObject({
      status: "waiting",
      retryAfterMs: 3_000,
      branch: { name: NAME, wanted: "running", state: "stopped", attachment: null },
    })
    expect(await row(storage)).toMatchObject({
      followsDefaultBranch: true,
      attachment: null,
      createdBy: "usr_bo",
    })

    // A refresh asked for after the copy: production makes the new one first.
    await loaded(storage)
    await as(host).refresh(NAME)
    expect((await as(host).attach(NAME, { machine: "bo-laptop" })).status).toBe("waiting")
  })

  // `sixb dev --branch` once took a new copy at every poll after a failed one: each attach opened
  // the failed branch again. Guard check: drop the `failed` return from `waitForCopy`.
  test("leaves a failed branch failed for a machine waiting on it, unless it starts over", async () => {
    const { host, storage } = await deploy()
    await as(host).attach(NAME, { machine: "bo-laptop", retryFailed: true })

    // Its copy fails in production.
    const failed = await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { wanted: "stopped", state: "failed", error: { message: "The copy ran out of disk." } }
    )
    const poll = await as(host).attach(NAME, { machine: "bo-laptop" })

    expect(poll).toMatchObject({
      status: "waiting",
      branch: {
        wanted: "stopped",
        state: "failed",
        error: { message: "The copy ran out of disk." },
      },
    })
    expect((await row(storage))?.revision).toBe(failed?.revision)

    // Running `sixb dev --branch` again tries once more.
    await as(host).attach(NAME, { machine: "bo-laptop", retryFailed: true })
    expect(await row(storage)).toMatchObject({ wanted: "running", state: "stopped", error: null })
  })

  // An open from the Console runs only what was pushed: a typo there would run the default
  // branch under a wrong name. A machine attaching to it later may come before the push.
  // Guard check: drop `followsDefaultBranch: true` from `waitForCopy`.
  test("leaves a branch opened from the Console failing until pushed, unless a machine attaches", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
    expect((await row(storage))?.followsDefaultBranch).toBe(false)

    await as(host).attach(NAME, { machine: "bo-laptop" })
    expect((await row(storage))?.followsDefaultBranch).toBe(true)
  })

  // Guard check: give the attachment `branch.createdBy` as its `userId` in `attach`
  // (`branches/execution.ts`): Ada's machine holds Bo's branch as Bo.
  test("gives the machine its lease and when the copy was taken, nothing of production's", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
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
      copy: { takenAt: new Date(NOW.getTime() - 60_000) },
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
    await as(host).start(NAME)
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
    await as(host).start(NAME)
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
    await as(host).start(NAME)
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
    await as(host).start(NAME)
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

  // A push while the machine holds the branch reaches the sandbox's checkout only: the renewal is
  // how the machine hears of it.
  test("says where the branch's remote stands at each renewal", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))
    const pushed = "c0ffee1".padEnd(40, "0")

    const before = await as(host).renewAttachment(NAME, lease)
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { remoteBranch: NAME, remoteCommit: pushed }
    )
    const after = await as(host).renewAttachment(NAME, lease)

    expect(before).toMatchObject({ remoteBranch: null, remoteCommit: null })
    expect(after).toMatchObject({ remoteBranch: NAME, remoteCommit: pushed })
    expect((await as(host).get(NAME))?.remoteCommit).toBe(pushed)
  })

  // `sixb dev --branch` asks whenever its dev process reports an error. Guard check: drop the
  // early return in `renewAttachment`: each ask writes the row, and the remote's mirror, writing
  // over the revision it read, loses its turn.
  test("only checks a lease renewed within the last 10 s, writing nothing", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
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
    await as(host).start(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    const refused = await as(host, "usr_bo", ["sales"])
      .renewAttachment(NAME, lease)
      .catch((error: unknown) => error)

    expect(String(refused)).toContain("not allowed")
  })

  test("refuses a renewal with another secret, or by another person", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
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

  // The sandbox runs on a refresh's copy, and a stopped or deleted branch runs nowhere. The lease
  // is revoked, not removed: the machine may run on the branch's data until its next renewal, so
  // the branch's worker leaves that data alone until the lease expires or the machine releases it
  // (`attachment.test.ts` in `@sixb/branch-worker`). Guard checks: write `attachment: null` in
  // `refresh` (`branches/execution.ts`): the revoked lease is gone from the row; return null for
  // `revokedAttachment` in `toBranchView`: the Console no longer says whose machine it waits for.
  test("revokes the lease when the branch is refreshed, stopped or deleted", async () => {
    for (const [ask, reason] of [
      ["refresh", "refreshed from production"],
      ["stop", "it was stopped"],
      ["delete", "it was deleted"],
    ] as const) {
      const { host, storage } = await deploy()
      await as(host).start(NAME)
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

  // Guard check: return `{ branch, attachment }` for a revoked lease in `leaseOf`
  // (`branches/execution.ts`): a stopped branch opened again would renew the lease it revoked.
  test("refuses to renew a lease revoked by a stop, once the branch is opened again", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
    await loaded(storage)
    const lease = attachment(await as(host).attach(NAME, { machine: "bo-laptop" }))

    await as(host).stop(NAME)
    await as(host).start(NAME)

    expect(
      await as(host)
        .renewAttachment(NAME, lease)
        .catch((e: unknown) => e)
    ).toMatchObject({
      code: "branch.attachment_ended",
      message: expect.stringContaining("stopped"),
    })
  })

  test("releases the lease with its secret, and starts the branch's idle time then", async () => {
    const { host, storage } = await deploy()
    await as(host).start(NAME)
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
    await as(host).start(NAME)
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
