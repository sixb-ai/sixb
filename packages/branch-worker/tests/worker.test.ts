import { describe, expect, jest, test } from "bun:test"
import { InMemoryStorage, type SixbHostView } from "@sixb/core"
import { branchesUnavailable, branchSandboxUnavailable } from "@sixb/core/internal/branches"
import type { HostedBranchAttachmentRecord } from "@sixb/core/storage"
import { BRANCH_TICK_MS } from "../src/held-branch"
import { BRANCH_UNUSED_MS, BranchWorker } from "../src/worker"
import {
  flush,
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

const options = { productionEnv: settings.productionEnv }

const DAY_MS = 24 * 60 * 60_000

/** The host, but for `overrides`. */
function hostWith(host: SixbHostView, overrides: Partial<SixbHostView>): SixbHostView {
  return Object.assign(Object.create(Object.getPrototypeOf(host)), host, overrides)
}

describe("the branch worker", () => {
  // One the orchestrator started holds room until it exits. Reproduce: return `undefined` rather
  // than "finished" from `BranchWorker.run`, and it outlives the last branch.
  test("is done once the project has had no branch for its idle time", async () => {
    const { host, bo } = await setup({ started: false })
    const worker = new BranchWorker(host, { ...options, idleExitMs: 30_000 })
    let done = false
    await worker.start()
    void worker.wait().then(() => {
      done = true
    })

    await bo.branches.delete(NAME)
    await until(row(host), (branch) => branch === null)
    await pass(21_000)
    expect(done).toBe(false)

    // Its last read of the remote is a real `git ls-remote`, which it lets finish.
    await settled(worker.wait())
    expect(done).toBe(true)
  })

  // A branch is its data and its sandbox: one nobody used for 14 days goes whole, as a delete
  // does. Guard check: drop the `unused` case from `settleStopped` (`worker.ts`).
  test("deletes a branch nobody used for 14 days: its sandbox, its data and its row", async () => {
    const { host, bo, lab } = await setup({ resumable: true })
    const held = await hold(host)
    const opened = await ready(host)
    await bo.branches.stop(NAME)
    await settled(held.life)

    jest.setSystemTime(Date.now() + BRANCH_UNUSED_MS + 60_000)

    const worker = new BranchWorker(host, options)
    await worker.start()
    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())

    expect(lab.destroyed).toEqual([opened!.sandbox!])
    expect(lab.data.slice(-3)).toEqual(["drop files", "drop lake", "drop storage"])
    expect(await host.storage.branches?.list()).toEqual([])
  })

  // A machine on the branch's data uses it, whatever the row says of its last use: its lease, or
  // one a refresh revoked that it runs on until its next renewal. Guard check: drop
  // `!onItsData(branch, now)` from `settleStopped` (`worker.ts`); for the 13 days, compare
  // `lastSeenAt` to a shorter bound.
  test.each([
    ["used 13 days ago", BRANCH_UNUSED_MS - DAY_MS, null],
    ["unused for 14 days while a machine holds its lease", BRANCH_UNUSED_MS, "live"],
    ["unused for 14 days while a machine runs on a revoked lease", BRANCH_UNUSED_MS, "revoked"],
  ] as const)("keeps a branch %s", async (_, unusedMs, lease) => {
    const { host, bo, storage } = await setup()
    const held = await hold(host)
    await ready(host)
    await bo.branches.stop(NAME)
    await settled(held.life)

    jest.setSystemTime(Date.now() + unusedMs + 60_000)
    const now = new Date()
    const attachment: HostedBranchAttachmentRecord = {
      id: "att_bo",
      secretHash: "0".repeat(64),
      userId: "usr_bo",
      machine: "bo-laptop",
      attachedAt: now,
      expiresAt: new Date(now.getTime() + 60_000),
      revokedAt: lease === "revoked" ? now : null,
    }
    // Left saying it runs by a worker that died holding it: the word the worker writes on its row
    // shows it looked at the branch.
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: now },
      {
        state: "ready",
        owner: "branch-worker-gone",
        leaseExpiresAt: new Date(now.getTime() - 1),
        ...(lease ? { attachment } : {}),
      }
    )

    const worker = new BranchWorker(host, options)
    await worker.start()
    const looked = await until(
      row(host),
      (branch) => branch === null || branch.wanted === "deleted" || branch.owner === null
    )
    await settled(worker.stop())

    expect(looked).toMatchObject({ wanted: "stopped", state: "stopped", owner: null })
  })

  // A branch is its data first: once created, a worker that could run no sandbox copies it, then
  // lets it go. Guard check: drop the `copyWanted` case from `workOf` (`worker.ts`), and nothing
  // copies it; or drop the let-go of a branch not wanted running from `tick` (`held-branch.ts`),
  // and the hold opens a sandbox it has no repository for.
  test("copies a created branch's data without a repository or a sandbox, then lets it go", async () => {
    const { host, lab } = await setup({
      started: false,
      host: { source: undefined, sandboxes: undefined },
    })

    const worker = new BranchWorker(host, options)
    await worker.start()
    const copied = await until(
      row(host),
      (branch) => branch?.data !== null && branch?.owner === null
    )
    await settled(worker.stop())

    expect(copied).toMatchObject({
      wanted: "stopped",
      state: "stopped",
      error: null,
      copyError: null,
      sandbox: null,
      attachment: null,
      leaseExpiresAt: null,
    })
    expect(copied?.data?.takenAt).toBeInstanceOf(Date)
    expect(lab.data.slice(-3)).toEqual(["create storage", "create lake", "create files"])
  })

  // A started branch whose copy failed was once stopped, so the copy asked again brought no
  // preview back; then claimed again at every poll. Guard check: close with
  // `{ wanted: "stopped" }` on a `copyError` in `tick` (`held-branch.ts`), or drop the `copyError`
  // case from `workOf` (`worker.ts`).
  test("keeps a started branch whose copy failed wanted running, unclaimed, until asked again", async () => {
    const { host, lab, bo } = await setup()
    const rows = host.storage.hostedBranches!
    const update = rows.update.bind(rows)
    let claims = 0
    rows.update = async (input, changes) => {
      if (typeof changes.owner === "string") claims += 1
      return update(input, changes)
    }
    lab.dropFailure = new Error("lock timeout")

    const worker = new BranchWorker(host, options)
    await worker.start()
    const failed = await until(
      row(host),
      (branch) => branch?.copyError !== null && branch?.owner === null
    )
    const claimed = claims
    await pass(BRANCH_TICK_MS * 5)

    expect(failed).toMatchObject({ wanted: "running", copyError: "lock timeout", data: null })
    expect(claimed).toBe(1)
    expect(claims).toBe(claimed)
    expect(lab.created).toEqual([])

    // Asked again, it is copied, then runs in its sandbox: nobody starts it again.
    await bo.branches.create(NAME)
    await ready(host)
    await settled(worker.stop())

    expect(lab.started).toHaveLength(1)
  })

  // A copy that fails is the data's failure, not its runtime's, and waits to be asked for again.
  // Guard check: rethrow from the `catch` of `copy` (`held-branch.ts`), and the runtime fails in
  // its stead; or drop `copyError === null` from `copyWanted`, and the copy is taken again at once.
  test("says why its copy failed apart from its runtime, and copies again only once asked", async () => {
    const { host, lab, bo } = await setup()
    lab.checkoutFailure = { step: "git clone", stderr: "fatal: unable to access the repository" }
    const held = await hold(host)
    await settled(held.life)
    const failed = await row(host)()
    expect(failed).toMatchObject({ wanted: "stopped", state: "failed", copyError: null })

    lab.dropFailure = new Error("lock timeout")
    jest.advanceTimersByTime(1_000)
    await bo.branches.refresh(NAME)
    const worker = new BranchWorker(host, options)
    await worker.start()
    const refused = await until(row(host), (branch) => branch?.copyError !== null)
    const drops = lab.drops
    await pass(BRANCH_TICK_MS * 5)

    expect(refused).toMatchObject({
      copyError: "lock timeout",
      data: null,
      state: "failed",
      error: failed?.error,
    })
    expect(lab.drops).toBe(drops)

    await bo.branches.refresh(NAME)
    const copied = await until(row(host), (branch) => branch?.data !== null)
    await settled(worker.stop())

    expect(copied).toMatchObject({ copyError: null, state: "failed", error: failed?.error })
  })

  // A worker that died holding a branch left it saying it runs. Guard check: drop the write of
  // `STOPPED` from `settleStopped` (`worker.ts`).
  test("says a stopped branch whose worker died holding it stopped", async () => {
    const { host, storage } = await setup()
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      {
        wanted: "stopped",
        state: "ready",
        url: "http://127.0.0.1:20000",
        data: { takenAt: new Date() },
        owner: "branch-worker-gone",
        leaseExpiresAt: new Date(Date.now() - 1),
      }
    )

    const worker = new BranchWorker(host, options)
    await worker.start()
    await until(row(host), (branch) => branch?.owner === null)
    await settled(worker.stop())

    expect(await row(host)()).toMatchObject({ state: "stopped", url: null, owner: null })
  })

  // A failed branch once read `stopped` a tick later, and nobody learned why it stopped.
  // Guard check: rewrite any lapsed stopped row to `STOPPED` in `settleStopped` (`worker.ts`).
  test("leaves a failed branch failed, with why", async () => {
    const { host, lab } = await setup()
    lab.answering = false
    const held = await hold(host)
    await until(row(host), (branch) => branch?.state === "failed", { stepMs: 60_000 })
    await settled(held.life)

    const worker = new BranchWorker(host, options)
    await worker.start()
    await pass(BRANCH_TICK_MS * 3)
    await settled(worker.stop())

    expect(await row(host)()).toMatchObject({
      wanted: "stopped",
      state: "failed",
      error: { message: expect.stringContaining("never answered") },
      owner: null,
    })
  })

  // A delete once swallowed a failed destroy and dropped the row: the sandbox ran on, unknown.
  // Guard check: catch the error of `this.sandbox?.destroy()` in `teardown` (`held-branch.ts`).
  test("keeps a branch whose sandbox it could not destroy, and destroys it on the next claim", async () => {
    const { host, lab, bo } = await setup({ resumable: true })
    const held = await hold(host)
    await ready(host)

    lab.destroyFailure = new Error("sandbox API unavailable")
    await bo.branches.delete(NAME)
    const failed = await until(row(host), (branch) => branch?.error !== null)
    await settled(held.life)
    expect(failed).toMatchObject({ wanted: "deleted", owner: expect.any(String) })
    expect(lab.destroyed).toEqual([])

    const worker = new BranchWorker(host, options)
    await worker.start()
    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
    expect(lab.destroyed).toEqual([failed?.sandbox as string])
  })

  // Vercel refuses to resume a private repository's sandbox without its credentials: the delete
  // once swallowed that, and dropped the row while the sandbox kept the copy and its name.
  // Guard check: resume the saved sandbox to destroy it in `teardown`, or catch the failure of
  // `destroySaved`.
  test("deletes a stopped branch's saved sandbox by name, and keeps the branch until it is gone", async () => {
    const { host, lab, bo } = await setup({ resumable: true })
    const held = await hold(host)
    const opened = await ready(host)
    await bo.branches.stop(NAME)
    await settled(held.life)

    lab.resumeFailures = [new Error("[Sandbox] Authenticated sandbox needs its credentials.")]
    lab.destroyFailure = new Error("sandbox API unavailable")
    await bo.branches.delete(NAME)
    const worker = new BranchWorker(host, options)
    await worker.start()
    const kept = await until(row(host), (branch) => branch?.error !== null)
    expect(kept).toMatchObject({ wanted: "deleted", sandbox: opened!.sandbox })

    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
    expect(lab.destroyed).toEqual([opened!.sandbox!])
    expect(lab.resumed).toEqual([])
  })

  // A delete whose drop failed once read `stopped`: the schema and role stayed, and nobody tried
  // again. Guard check: let a failed teardown fall through to the failure write in `failed`.
  test("tries a failed delete again until the branch is gone", async () => {
    const { host, lab, bo } = await setup()
    lab.dropFailure = new Error("lock timeout")
    await bo.branches.delete(NAME)

    const worker = new BranchWorker(host, options)
    await worker.start()
    const failed = await until(row(host), (branch) => branch?.error !== null)
    expect(failed).toMatchObject({ wanted: "deleted", owner: expect.any(String) })

    await until(row(host), (branch) => branch === null)
    await settled(worker.stop())
  })

  // On SIGTERM the worker sat out its whole drain with every sandbox up, past the 10-30 s a
  // platform gives it. Guard check: give `HeldBranch` the run's `signal` alone in `claim`: the
  // drain never ends, and the test times out.
  test("puts its branches back at once when it drains", async () => {
    const { host, lab } = await setup()
    const worker = new BranchWorker(host, options)
    await worker.start()
    await ready(host)

    const drained = worker.drain()
    await settled(drained)

    expect(await drained).toBe(true)
    expect(lab.kills).toEqual([1])
    expect(await row(host)()).toMatchObject({ wanted: "running", state: "stopped", owner: null })
  })

  // Guard check: drop the `stopping` case from `failed` (`held-branch.ts`): the branch fails.
  test("puts a branch back, not failed, when it drains during the branch's copy", async () => {
    const { host, lab } = await setup()
    let release: () => void = () => {}
    lab.copyGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const worker = new BranchWorker(host, options)
    await worker.start()
    await until(
      async () => lab.data,
      (data) => data.includes("create storage")
    )

    const drained = worker.drain()
    await flush()
    release()
    await settled(drained)

    expect(await drained).toBe(true)
    expect(await row(host)()).toMatchObject({
      wanted: "running",
      state: "stopped",
      error: null,
      copyError: null,
      owner: null,
    })
  })

  // A delete that kept failing was tried again every 3 s, for good. Guard check: write
  // `owner: null` with the error in `failed` (`held-branch.ts`).
  test("tries a failing delete again minutes later, not at every tick", async () => {
    const { host, lab, bo } = await setup()
    lab.dropsFail = true
    await bo.branches.delete(NAME)

    const worker = new BranchWorker(host, options)
    await worker.start()
    await until(row(host), (branch) => branch?.error !== null)
    const first = lab.drops
    await pass(60_000)
    expect(lab.drops).toBe(first)

    await pass(2 * 60_000)
    expect(lab.drops).toBe(first + 1)
    await settled(worker.stop())
  })

  // A worker stopping mid-pass once claimed the branch its own hold had just let go, and made a
  // sandbox for it on its way out. Guard check: drop the stop check from `claim` (`worker.ts`).
  test("claims nothing once it begins stopping", async () => {
    const { lab, host } = await setup()
    const rows = host.storage.hostedBranches!
    const list = rows.list.bind(rows)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    rows.list = async (input) => {
      await gate
      return list(input)
    }

    const worker = new BranchWorker(host, options)
    await worker.start()
    await flush()
    const stopping = worker.stop()
    release()
    await settled(stopping)

    expect(lab.created).toEqual([])
    expect((await row(host)())?.owner).toBeNull()
  })

  // A branch the remote never had once got a sandbox whose clone failed with git's own words.
  // Guard check: claim a running branch whatever its `remoteCommit` in `claim` (`worker.ts`), and
  // drop the hold's own wait for it from `tick` (`held-branch.ts`).
  test("starts a branch only once the remote has it", async () => {
    const { lab, host, storage } = await setup()
    await storage.hostedBranches.update(
      { projectId, name: NAME, at: new Date() },
      { remoteCommit: null, data: { takenAt: new Date() } }
    )
    const rows = host.storage.hostedBranches!
    const update = rows.update.bind(rows)
    // The read of the remote that would set it never comes.
    rows.update = async (input, changes) =>
      "remoteCommit" in changes && changes.remoteCommit !== null ? null : update(input, changes)

    const worker = new BranchWorker(host, options)
    await worker.start()
    await pass(BRANCH_TICK_MS * 5)
    await settled(worker.stop())

    expect(lab.created).toEqual([])
  })

  // A branch's data needs production's providers alone: a worker with no repository or sandbox
  // factory still copies, and only a start is refused. Guard check: have `unmetRequirement` ask
  // `branchSandboxUnavailable` too (`worker.ts`).
  test("needs production's PostgreSQL and providers that branch, and nothing a sandbox needs", async () => {
    const { host } = await setup()
    const sandboxless = hostWith(host, { source: null, sandboxes: undefined })

    expect(BranchWorker.unmetRequirement(host)).toBeNull()
    expect(BranchWorker.unmetRequirement(sandboxless)).toBeNull()
    expect(() => new BranchWorker(sandboxless, options)).not.toThrow()

    expect(
      BranchWorker.unmetRequirement(
        hostWith(host, {
          storage: Object.assign(new InMemoryStorage(), { hostedBranches: undefined }),
        })
      )
    ).toContain("@sixb/pg")
    // Every provider branches what it holds: a branch never runs on production's own.
    expect(
      branchesUnavailable(hostWith(host, { lakeStorage: {} as SixbHostView["lakeStorage"] }))?.code
    ).toBe("lake-storage")
  })
})

// What a branch's sandbox needs on top of its data: a start asks it first, and a sandbox opened
// without it fails the branch's runtime, saying so.
describe("a branch's sandbox", () => {
  test("needs the repository and a sandbox factory", async () => {
    const { host } = await setup()

    expect(branchSandboxUnavailable(host, "production")).toBeNull()
    expect(branchSandboxUnavailable(hostWith(host, { source: null }), "production")?.code).toBe(
      "source"
    )
    expect(branchSandboxUnavailable(hostWith(host, { sandboxes: undefined }))?.code).toBe(
      "sandboxes"
    )
  })

  // A recipe's env reaches every sandbox its provider makes: a branch's would hold whatever
  // production gave its agents. Guard check: drop the recipe check from `branchSandboxUnavailable`.
  test("refuses a sandbox recipe that sets env, which its provider gives every sandbox", async () => {
    const { host, bo } = await setup({ recipeEnv: { OPENAI_API_KEY: "sk-live" }, started: false })

    expect(branchSandboxUnavailable(host, "development")?.message).toContain(
      "recipe without env (it sets OPENAI_API_KEY)"
    )
    // A start asks it first: the branch, created, keeps its data and never runs in its sandbox.
    let refused: unknown = null
    try {
      await bo.branches.start(NAME)
    } catch (error) {
      refused = error
    }
    expect(refused).toMatchObject({ message: expect.stringContaining("it sets OPENAI_API_KEY") })
  })

  // Azure and boxd sandboxes run commands, but serve no port a branch's front listens on.
  // Guard check: drop the `runsBranches` check from `branchSandboxUnavailable`.
  test("refuses a sandbox provider that does not say it runs branches, before it clones", async () => {
    const { host } = await setup()
    const commandsOnly = hostWith(host, {
      sandboxes: { ...host.sandboxes!, runsBranches: undefined },
    })

    // The Console says the provider it has can't, rather than ask for one.
    expect(branchSandboxUnavailable(commandsOnly, "development")).toMatchObject({
      code: "sandbox-provider",
      message: expect.stringContaining("a sandbox provider that runs branches"),
    })
  })

  // smolvm hands source credentials to a forwarder in the guest, which `git clone` never uses: a
  // private repository failed every clone. Guard check: drop the `forwardsRequestCredentials`
  // check from `branchSandboxUnavailable`.
  test("refuses a private repository's auth on a provider whose clone gets no credentials", async () => {
    const auth = {
      authorize: async () => ({ requests: [], expiresAt: new Date(), revoke: async () => {} }),
    }
    const { host } = await setup({ auth })
    const forwarding = hostWith(host, {
      sandboxes: { ...host.sandboxes!, forwardsRequestCredentials: true },
    })

    expect(branchSandboxUnavailable(host, "development")).toBeNull()
    expect(branchSandboxUnavailable(forwarding, "development")).toMatchObject({
      code: "sandbox-provider",
      message: expect.stringContaining("carry the source's credentials themselves"),
    })
  })

  // A branch's saved sandbox goes with it, by name. Guard check: drop the `destroy` check from
  // `branchSandboxUnavailable`.
  test.each([
    "destroy",
    "stop",
  ] as const)("refuses a provider that resumes sandboxes but cannot %s one by name", async (missing) => {
    const { host } = await setup({ resumable: true })
    const lacking = hostWith(host, {
      sandboxes: { ...host.sandboxes!, [missing]: undefined },
    })

    expect(branchSandboxUnavailable(host, "development")).toBeNull()
    expect(branchSandboxUnavailable(lacking, "development")).toMatchObject({
      code: "sandbox-provider",
      message: expect.stringContaining("stops and deletes a saved sandbox by name"),
    })
  })

  // Guard check: drop the `sharesHost` check from `branchSandboxUnavailable`.
  test("refuses in production a sandbox that runs branches on this host", async () => {
    const { host } = await setup()
    const local = hostWith(host, { sandboxes: { ...host.sandboxes!, sharesHost: true } })

    expect(branchSandboxUnavailable(local, "production")?.message).toContain(
      "@sixb/sandboxes-vercel or @sixb/sandboxes-smolvm"
    )
    expect(branchSandboxUnavailable(local, "development")).toBeNull()
  })

  // smolvm serves a branch at http://127.0.0.1:<port>: Open would send people to their own
  // machine. Guard check: drop the `servesOnLoopback` check from `branchSandboxUnavailable`.
  test("refuses in production a sandbox on this host's loopback without a preview domain", async () => {
    const { host } = await setup()
    const loopback = hostWith(host, {
      sandboxes: { ...host.sandboxes!, servesOnLoopback: true },
    })

    expect(branchSandboxUnavailable(loopback, "production")?.message).toContain(
      "a preview domain with this sandbox provider"
    )
    expect(branchSandboxUnavailable(loopback, "development")).toBeNull()

    const previewed = hostWith(loopback, {
      source: { ...host.source!, previewDomain: "shop-preview.dev" },
    })
    expect(branchSandboxUnavailable(previewed, "production")).toBeNull()
  })
})
