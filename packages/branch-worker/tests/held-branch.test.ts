import { describe, expect, jest, test } from "bun:test"
import { BRANCH_KEY_HEADER, BRANCH_RUNTIME_GONE_MS } from "@sixb/core/internal/branches"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
import {
  SandboxError,
  type SandboxSourceAuthInput,
  SandboxStateUnavailableError,
  SandboxStillRunningError,
} from "@sixb/core/sandboxes"
import { BRANCH_IDLE_MS, BRANCH_TICK_MS } from "../src/held-branch"
import { BRANCH_RUNTIME_PORTS } from "../src/ports"
import {
  copied,
  copyOf,
  flush,
  gate,
  hold,
  NAME,
  onCleanup,
  PRODUCTION_ENV,
  pass,
  projectId,
  ready,
  row,
  settled,
  setup,
  until,
  useLab,
} from "./helpers/lab"

useLab()

const stillRunning = () =>
  new SandboxStillRunningError("[Sandbox] Vercel sandbox must be stopped before resume.")

describe("a held branch", () => {
  // Guard check: leave the branch mode's variables out of `runtimeEnv` (`held-branch.ts`): the
  // runtime would run as production, on production's own data.
  test("starts the runtime in branch mode on the preview's copy, and reports what it serves", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)

    const branch = await ready(host)
    const copy = await copyOf(host)()
    await held.stop()

    expect(branch).toMatchObject({ generation: 1, commit: lab.head, notices: [] })
    expect(branch?.url).toContain("127.0.0.1")
    // What the copy held goes first, whatever it held: then production's data, objects first.
    expect(lab.data).toEqual([
      "drop files",
      "drop lake",
      "drop storage",
      "create storage",
      "create lake",
      "create files",
    ])
    expect(lab.started[0]).toMatchObject({
      ...PRODUCTION_ENV,
      SIXB_BRANCH: NAME,
      SIXB_BRANCH_COPY: copy?.name,
      NODE_ENV: "production",
      SIXB_BRANCH_PORT: String(branch?.port),
      SIXB_BRANCH_PUBLIC_ORIGIN: branch?.url,
      // Where its bar links back to.
      SIXB_BRANCH_PRODUCTION_ORIGIN: "https://app.shop.test",
      SIXB_BRANCH_COPIED_AT: copy?.takenAt?.toISOString(),
    })
    expect(lab.started[0]?.SIXB_BRANCH_KEY).toHaveLength(43)
  })

  // Whoever runs the branch on their computer has a copy of their own: the preview once stopped for
  // them, and came back once they left. Guard check: open any copy of the branch in `previewCopy`
  // (`held-branch.ts`).
  test("runs on, on its own copy, while somebody runs the branch on their computer", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    const served = await ready(host)
    const own = await copyOf(host)()

    await bo.branches.copies.create(NAME)
    const copy = await copied(host, { kind: "person", userId: "usr_bo" })
    const answer = await bo.branches.copies.open(NAME, { machine: "bo-laptop" })
    if (answer.status !== "open") throw new Error("Bo's copy is made")
    await pass(30_000)

    expect(await row(host)()).toMatchObject({ state: "ready", url: served!.url, generation: 1 })
    expect(await copyOf(host)()).toMatchObject({
      name: own!.name,
      takenAt: own!.takenAt,
      runtime: { id: own!.runtime!.id, machine: "preview" },
    })
    expect(copy.name).not.toBe(own!.name)

    // Bo leaves, and drops it: the preview hears of neither.
    await bo.branches.copies.close(answer.opened)
    await bo.branches.copies.delete(copy.name)
    await pass(30_000)
    await held.stop()

    expect(lab.kills).toEqual([1])
    expect(lab.started).toHaveLength(1)
  })

  // A copy whose runtime went silent for a minute is free, and a refresh drops its data. Guard
  // check: drop `keepCopyOpen` from the heartbeat in `life` (`held-branch.ts`).
  test("says it is on its copy for as long as it runs, and leaves it as it stops", async () => {
    const { host } = await setup()
    const held = await hold(host)
    await ready(host)
    const opened = (await copyOf(host)())!.runtime!

    await pass(BRANCH_RUNTIME_GONE_MS * 3)
    const running = (await copyOf(host)())!.runtime!
    expect(running).toMatchObject({ id: opened.id, userId: "usr_bo", endedAt: null })
    expect(Date.now() - running.lastSeenAt.getTime()).toBeLessThan(BRANCH_RUNTIME_GONE_MS / 2)

    await held.stop()
    expect(await copyOf(host)()).toMatchObject({ takenAt: expect.any(Date), runtime: null })
  })

  // Its worker died with its preview up, and said nothing: the next one owns the branch, and does
  // not wait for that runtime. Guard check: refuse a copy a runtime is on in `openCopy`
  // (`held-branch.ts`).
  test("opens its copy in place of the runtime a dead worker left on it", async () => {
    const { lab, host, storage } = await setup()
    const first = await hold(host)
    await ready(host)
    const { name, runtime } = (await copyOf(host)())!
    await first.stop()
    await storage.hostedBranches.updateCopy({ projectId, name, at: new Date() }, { runtime })

    const second = await hold(host)
    await until(
      async () => lab.started.length,
      (count) => count === 2
    )
    const reopened = (await copyOf(host)())!.runtime!
    await second.stop()

    expect(reopened.id).not.toBe(runtime!.id)
  })

  // A refresh whose copy failed leaves its sandbox nothing to run. It stays wanted running, so the
  // copy someone asks for again brings the preview back. Guard check: drop the `copy.error` case
  // from `tick` (`held-branch.ts`): it holds its sandbox for good.
  test("lets its sandbox go when its new copy fails, still wanted running", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    lab.dropFailure = new Error("lock timeout")
    await bo.branches.refresh(NAME)
    await settled(held.life)

    expect(await copyOf(host)()).toMatchObject({ error: "lock timeout", takenAt: null })
    expect(await row(host)()).toMatchObject({ wanted: "running", state: "stopped", owner: null })
    expect(lab.stopped).toEqual(["sandbox-1"])
  })

  // A failed branch is a failure the project hears of, as any other: through `onError`.
  // Guard check: drop `reportBranchFailure` from `failed` (`held-branch.ts`).
  test("reports its failure to the project's onError", async () => {
    const reported: { type: string; branch?: string; message: string }[] = []
    const { lab, host } = await setup({
      host: {
        onError: (error, context) => {
          reported.push({
            type: context.type,
            ...("branch" in context ? { branch: context.branch } : {}),
            message: error.message,
          })
        },
      },
    })
    lab.answering = false
    const held = await hold(host)
    await until(row(host), (branch) => branch?.state === "failed", { stepMs: 60_000 })
    await settled(held.life)
    await flushSixbErrors(host)

    expect(reported).toEqual([
      { type: "branch.failed", branch: NAME, message: expect.stringContaining("never answered") },
    ])
  })

  // The branch's code answers the worker's status read: a redirect once had production's worker
  // carry the branch's key to any address on its network. Guard check: drop `redirect: "error"`
  // from `report` (`held-branch.ts`).
  test("follows no redirect of its runtime's front", async () => {
    const reached: string[] = []
    const inside = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        reached.push(request.headers.get(BRANCH_KEY_HEADER) ?? "")
        return Response.json({ branch: NAME, generation: 1, state: "ready", requests: 0 })
      },
    })
    onCleanup(() => inside.stop(true))
    const { lab, host } = await setup()
    lab.redirect = `http://127.0.0.1:${inside.port}/admin`

    const held = await hold(host)
    await until(
      async () => lab.started.length,
      (count) => count === 1
    )
    await pass(BRANCH_TICK_MS * 3)
    await held.stop()

    expect(reached).toEqual([])
    expect((await row(host)())?.state).not.toBe("ready")
  })

  // A branch of a private repository clones as its creator: an OAuth source (`githubOAuth`) once
  // got no connection to read with, and every branch failed. Guard check: drop `connectionToken`
  // from `authorizeSourceRead` (`source-auth.ts`).
  test("reads its repository as its creator, through the connections an OAuth source names", async () => {
    const inputs: SandboxSourceAuthInput[] = []
    const { host } = await setup({
      auth: {
        authorize: async (input) => {
          inputs.push(input)
          return {
            requests: [],
            expiresAt: new Date(Date.now() + 60 * 60_000),
            revoke: async () => {},
          }
        },
      },
    })
    const held = await hold(host)
    await ready(host)
    await held.stop()

    expect(inputs[0]?.requestedBy).toEqual({ type: "user", id: "usr_bo" })
    expect(typeof inputs[0]?.connectionToken).toBe("function")
  })

  // A branch runs the project's code as production does. Guard check: spread `process.env` into
  // `runtimeEnv`, or spread `productionValues` over branch mode's variables (`held-branch.ts`).
  test("runs with the values production started with, under branch mode's own", async () => {
    const { lab, host } = await setup()
    process.env.SIXB_WORKER_ONLY = "worker-secret"
    onCleanup(() => delete process.env.SIXB_WORKER_ONLY)
    const held = await hold(host, {
      productionEnv: async () => ({ ...PRODUCTION_ENV, SIXB_BRANCH: "", NODE_ENV: "development" }),
    })
    await ready(host)
    await held.stop()

    expect(lab.started[0]).toMatchObject({
      ...PRODUCTION_ENV,
      SIXB_BRANCH: NAME,
      NODE_ENV: "production",
    })
    expect(Object.values(lab.started[0] ?? {})).not.toContain("worker-secret")
  })

  // Guard check: drop the `isOpen` check from `tick` (`held-branch.ts`): the runtime runs on, and
  // its copy waits for it.
  test("takes a new copy on refresh, and restarts the runtime on it", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    jest.advanceTimersByTime(1_000)
    await bo.branches.refresh(NAME)
    await until(
      async () => lab.started.length,
      (count) => count === 2
    )
    await held.stop()

    // It never drops the data under the runtime: that one stopped first.
    expect(lab.kills[0]).toBe(1)
    expect(lab.data.filter((call) => call === "create storage")).toHaveLength(2)
    expect(lab.started[1]?.SIXB_BRANCH_COPY).toBe(lab.started[0]?.SIXB_BRANCH_COPY)
    expect(lab.started[1]?.SIXB_BRANCH_COPIED_AT).not.toBe(lab.started[0]?.SIXB_BRANCH_COPIED_AT)
  })

  // A refresh once left the row ready while the runtime it had stopped was gone: its preview sent
  // people to nothing while the copy ran. Guard check: open the copy before the row says
  // `starting` in `tick` (`held-branch.ts`). Clearing the address too left it lost once the copy
  // ended.
  test("says its runtime starts again while a refresh copies, at the same address", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    const served = await ready(host)

    const large = gate()
    lab.copyGate = large.held
    jest.advanceTimersByTime(1_000)
    await bo.branches.refresh(NAME)
    await until(
      async () => lab.data.filter((call) => call === "create storage").length,
      (copies) => copies === 2
    )
    await pass(BRANCH_TICK_MS * 3)
    const copying = await row(host)()
    expect(lab.started).toHaveLength(1)
    large.open()
    const back = await ready(host)
    await held.stop()

    expect(copying).toMatchObject({ wanted: "running", state: "starting", url: served!.url })
    expect(back).toMatchObject({ state: "ready", url: served!.url })
  })

  // A copy that took 25 minutes once left the branch stopped as idle the moment it was ready.
  // Guard check: compare `lastSeenAt` alone to the idle bound in `tick` (`held-branch.ts`).
  test("counts a long copy as use, and stops only once unused after it", async () => {
    const { lab, host } = await setup()
    const large = gate()
    lab.copyGate = large.held
    const held = await hold(host)
    await until(
      async () => lab.data,
      (data) => data.includes("create storage")
    )
    await pass(25 * 60_000)
    large.open()
    await ready(host)

    await pass(5 * 60_000)
    expect((await row(host)())?.state).toBe("ready")
    await held.stop()
  })

  // What it holds of production is the worker's to drop, once no runtime is on it. Guard check:
  // drop `leaveCopy` from `teardown` (`held-branch.ts`): the copy waits a minute for nobody.
  test("destroys its sandbox and leaves its copy when deleted, and lets the branch go", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    await bo.branches.delete(NAME)
    await settled(held.life)

    expect(lab.kills[0]).toBe(1)
    expect(lab.destroyed).toEqual(["sandbox-1"])
    expect(await row(host)()).toMatchObject({ wanted: "deleted", sandbox: null, owner: null })
    expect(await copyOf(host)()).toMatchObject({ runtime: null })
  })

  // Guard check: drop the pull from `tick`.
  test("pulls the commit the remote has", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    await ready(host)

    lab.remoteHead = "c".repeat(40)
    await host.storage.hostedBranches!.update(
      { projectId, name: NAME, at: new Date() },
      { remoteCommit: lab.remoteHead }
    )
    await until(
      async () => lab.pulls,
      (pulls) => pulls.length === 1
    )
    await pass(BRANCH_TICK_MS * 5)
    await held.stop()

    expect(lab.pulls).toEqual([lab.remoteHead])
    expect(lab.installs).toEqual([])
  })

  // A push that added a package restarted the runtime on the old dependencies, which failed to
  // import it. Guard check: never reinstall in `pull`.
  test("installs again before it restarts when a push changes the dependencies", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    await ready(host)

    lab.remoteHead = "d".repeat(40)
    lab.changedFiles = ["src/invoices.ts", "bun.lock"]
    await host.storage.hostedBranches!.update(
      { projectId, name: NAME, at: new Date() },
      { remoteCommit: lab.remoteHead }
    )
    await until(
      async () => lab.started.length,
      (count) => count === 2
    )
    await held.stop()

    expect(lab.installs).toEqual([lab.remoteHead])
    expect(lab.kills[0]).toBe(1)
  })

  // Guard check: drop the `used` write in `report`: lastSeenAt stays at the open, and the branch
  // stops while someone works on it.
  test("stays up while someone uses it, and stops once nobody has for 20 minutes", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    await ready(host)

    for (let minute = 0; minute < 30; minute += 1) {
      lab.requests += 1
      jest.advanceTimersByTime(60_000)
      await flush()
    }
    expect((await row(host)())?.state).toBe("ready")

    jest.advanceTimersByTime(BRANCH_IDLE_MS + 60_000)
    await settled(held.life)
    const stopped = await row(host)()

    expect(stopped).toMatchObject({ wanted: "stopped", state: "stopped", owner: null, url: null })
    expect(await copyOf(host)()).toMatchObject({ takenAt: expect.any(Date), runtime: null })
  })

  // A delete asked while the worker stopped an idle branch was written over by the worker's
  // retry: the branch came back stopped, its copy kept. Guard check: write `changes` whatever
  // `askedSince` says in `write` (`held-branch.ts`).
  // Guard check for the heartbeat case: let `renewLease` move `decidedOn` too.
  test.each([
    ["delete", "deleted", false],
    ["start", "running", false],
    ["delete", "deleted", true],
    ["start", "running", true],
  ] as const)("keeps the %s asked while it stops the branch, wanted %s, heartbeat between: %p", async (asked, wanted, heartbeat) => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    const snapshot = gate()
    lab.stopGate = snapshot.held
    jest.advanceTimersByTime(BRANCH_IDLE_MS + 60_000)
    await until(
      async () => lab.kills.length,
      (kills) => kills === 1
    )
    await bo.branches[asked](NAME)
    if (heartbeat) {
      // The lease's renewal reads the row the request moved on, before the stop writes.
      jest.advanceTimersByTime(20_000)
      await flush()
    }
    snapshot.open()
    await settled(held.life)

    expect(await row(host)()).toMatchObject({ wanted, state: "stopped", owner: null })
  })

  // A Vercel session at its plan's maximum once failed the branch, as if its code were broken.
  // Guard check: treat `SandboxNotRunningError` as any other failure in `failed`.
  test("stops, and says so, when its provider ends its machine", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    await ready(host)

    lab.sandboxStatus = "stopped"
    await settled(held.life)

    expect(await row(host)()).toMatchObject({ wanted: "stopped", state: "stopped", error: null })
    expect((await row(host)())?.notices.map((notice) => notice.code)).toEqual(["machine-ended"])
  })

  // Production's providers hold the branch's copy, not its machine: a sandbox made anew loses
  // nothing of it.
  test("keeps its copy when its machine was lost", async () => {
    const { lab, host, bo } = await setup()
    const first = await hold(host)
    await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    await bo.branches.start(NAME)
    const second = await hold(host)
    const reopened = await ready(host)
    await second.stop()

    expect(lab.created).toHaveLength(2)
    expect(lab.data.filter((call) => call === "create storage")).toHaveLength(1)
    expect(reopened?.notices).toEqual([])
  })

  test("keeps its copy when its provider resumes the machine", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    await bo.branches.start(NAME)
    const second = await hold(host)
    const reopened = await ready(host)
    await second.stop()

    expect(lab.created).toHaveLength(1)
    expect(lab.data.filter((call) => call === "create storage")).toHaveLength(1)
    expect(reopened?.notices).toEqual([])
  })

  // A worker killed with its branches up left their Vercel sessions running: the next one made a
  // sandbox under the same name (409), then served on a port Vercel did not route.
  // Guard check: treat `SandboxStillRunningError` as any other failure in `resumeSaved`.
  test("waits for its saved sandbox's last session to stop, then resumes it", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    const opened = await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    lab.resumeFailures = [stillRunning(), stillRunning()]
    await bo.branches.start(NAME)
    const second = await hold(host)
    const reopened = await ready(host)
    await second.stop()

    expect(lab.created).toHaveLength(1)
    // Guard check: wait without stopping it in `resumeSaved`: Vercel extends a session its
    // keep-alive pushed out, past any wait.
    expect(lab.stoppedByName).toEqual([opened!.sandbox!])
    expect(lab.resumed).toEqual([opened!.sandbox!])
    expect(reopened).toMatchObject({ sandbox: opened!.sandbox, port: opened!.port, notices: [] })
  })

  // Guard check: drop the row's re-read from the wait in `resumeSaved`: the branch waits on.
  test("stops waiting for its saved sandbox once it is deleted", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    lab.resumeFailures = Array.from({ length: 100 }, stillRunning)
    await bo.branches.start(NAME)
    const second = await hold(host)
    await until(
      async () => lab.stoppedByName.length,
      (stops) => stops === 1
    )
    await bo.branches.delete(NAME)
    await settled(second.life)

    expect(lab.created).toHaveLength(1)
    expect(await row(host)()).toMatchObject({ wanted: "deleted", sandbox: null, owner: null })
  })

  test("fails in its own words when its saved sandbox's session never stops", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    lab.resumeFailures = Array.from({ length: 100 }, stillRunning)
    await bo.branches.start(NAME)
    const second = await hold(host)
    await until(row(host), (branch) => branch?.state === "failed", { stepMs: 60_000, steps: 20 })
    await settled(second.life)

    expect((await row(host)())?.error?.message).toStartWith(
      "[SixbBranchWorker] The last session of branch 'feature/invoices''s sandbox still runs after 12 minutes."
    )
  })

  // Guard check: drop the `destroySaved` before `create` in `createSandbox`, or draw a new port.
  test("makes its sandbox anew under its name and port once its saved state is gone", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    const opened = await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    lab.resumeFailures = [new SandboxStateUnavailableError("[Sandbox] Its snapshot expired.")]
    await bo.branches.start(NAME)
    const second = await hold(host)
    const reopened = await ready(host)
    await second.stop()

    expect(lab.destroyed).toEqual([opened!.sandbox!])
    expect(lab.created.map((options) => options.ports)).toEqual([[opened!.port!], [opened!.port!]])
    expect(reopened?.notices).toEqual([])
  })

  // Only a provider that says the state is gone lets the name go. Guard check: catch every
  // failure of `resume` in `resumeSaved` and make the sandbox anew.
  test("fails and keeps its sandbox's name when it cannot resume it for another reason", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    const first = await hold(host)
    const opened = await ready(host)
    await bo.branches.stop(NAME)
    await settled(first.life)

    lab.resumeFailures = [new SandboxError("[Sandbox] Vercel persistent sandbox resume failed.")]
    await bo.branches.start(NAME)
    const second = await hold(host)
    await settled(second.life)

    expect(await row(host)()).toMatchObject({
      state: "failed",
      error: { message: expect.stringContaining("resume failed") },
      sandbox: opened!.sandbox,
      port: opened!.port,
    })
    expect(lab.created).toHaveLength(1)
    expect([...lab.saved]).toEqual([opened!.sandbox!])
  })

  // The provider ran the checkout as its setup, bound to 2 minutes, failing with "Sandbox
  // environment initialization failed" alone. Guard check: pass `branchCheckout` to `create` as
  // its `environment`, or drop the stderr from the error in `checkOut`.
  test("checks out with its own commands, and fails in the words of the step that failed", async () => {
    const { lab, host } = await setup()
    lab.checkoutFailure = {
      step: "--frozen-lockfile",
      stderr: "error: lockfile had changes, but lockfile is frozen",
    }
    const held = await hold(host)
    await settled(held.life)

    expect(lab.created[0]?.environment).toEqual({})
    expect(lab.checkout).toHaveLength(3)
    expect((await row(host)())?.error?.message).toBe(
      "[SixbBranchWorker] Could not install the branch's dependencies: error: lockfile had changes, but lockfile is frozen"
    )
    expect(lab.destroyed).toEqual(["sandbox-1"])
  })

  // A sandbox that cannot open fails its runtime only: its copy stays, for the next start.
  // Guard check: have `failed` (`held-branch.ts`) write its error on the copy.
  test("fails its runtime, not its copy, when its sandbox cannot open", async () => {
    const { lab, host } = await setup()
    lab.checkoutFailure = { step: "git clone", stderr: "fatal: unable to access the repository" }
    const held = await hold(host)
    await settled(held.life)

    expect(await row(host)()).toMatchObject({
      wanted: "stopped",
      state: "failed",
      error: { message: expect.stringContaining("Could not clone the branch") },
    })
    expect(await copied(host)).toMatchObject({ error: null, runtime: null })
  })

  test("says which step ran out of time", async () => {
    const { lab, host } = await setup()
    lab.checkoutFailure = { step: "git clone", stderr: "", timedOut: true }
    const held = await hold(host)
    await settled(held.life)

    expect((await row(host)())?.error?.message).toBe(
      "[SixbBranchWorker] Could not clone the branch: it took longer than 10 minutes."
    )
  })

  // A first checkout that failed left a saved sandbox with no checkout, which every open then
  // resumed. Guard check: return the resumed sandbox whatever `finishedCheckout` says.
  test("makes its saved sandbox anew when its first checkout never finished", async () => {
    const { lab, host, bo } = await setup({ resumable: true })
    lab.checkoutFailure = { step: "git clone", stderr: "fatal: unable to access the repository" }
    const first = await hold(host)
    await settled(first.life)
    const failed = await row(host)()
    expect(failed).toMatchObject({ state: "failed", sandbox: expect.any(String) })

    await bo.branches.start(NAME)
    const second = await hold(host)
    await ready(host)
    await second.stop()

    expect(lab.destroyed).toEqual([failed!.sandbox!])
    expect(lab.created).toHaveLength(2)
    expect(lab.created[1]?.ports).toEqual([failed!.port!])
  })

  // A port drawn from the kernel's ephemeral range collided with an outgoing connection's.
  // Guard check: draw from 41000 as before, or check only `port` in `freeRuntimePort`.
  test("serves on free ports below the ephemeral range: its front, its API and its app", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)
    const branch = await ready(host)
    await held.stop()

    const port = branch!.port!
    expect(lab.created[0]?.ports).toEqual([port])
    expect(port % 4).toBe(0)
    expect(port).toBeGreaterThanOrEqual(BRANCH_RUNTIME_PORTS.from)
    expect(port + 2).toBeLessThan(32_768)
  })

  // Guard check: start the runtime again at once in `restartExited`.
  test("starts a runtime that keeps exiting again, later each time", async () => {
    const { lab, host } = await setup()
    lab.state = "starting"
    const held = await hold(host)
    await until(
      async () => lab.started.length,
      (count) => count === 1
    )

    // How long the worker waits after the runtime exits before it starts it again.
    const restartDelay = async () => {
      const count = lab.started.length
      const exitedAt = Date.now()
      lab.exits.at(-1)?.(1)
      await until(
        async () => lab.started.length,
        (started) => started > count,
        { stepMs: 1_000, steps: 200 }
      )
      return Date.now() - exitedAt
    }

    expect(await restartDelay()).toBeGreaterThanOrEqual(5_000)
    expect(await restartDelay()).toBeGreaterThanOrEqual(10_000)
    await held.stop()
  })
})
