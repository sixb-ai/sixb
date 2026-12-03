import { describe, expect, jest, test } from "bun:test"
import { InMemoryLakeStorage, type LanguageModel } from "@sixb/core"
import { BRANCH_KEY_HEADER } from "@sixb/core/internal/branches"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
import { registerModelOrigin } from "@sixb/core/internal/model-origins"
import {
  SandboxError,
  type SandboxSourceAuthInput,
  SandboxStateUnavailableError,
  SandboxStillRunningError,
} from "@sixb/core/sandboxes"
import { BRANCH_IDLE_MS, BRANCH_TICK_MS } from "../src/held-branch"
import { BRANCH_RUNTIME_PORTS } from "../src/ports"
import {
  flush,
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
  test("copies production, starts the runtime in branch mode, and reports what it serves", async () => {
    const { lab, host } = await setup()
    const held = await hold(host)

    const branch = await ready(host)
    await held.stop()

    expect(branch).toMatchObject({ generation: 1, commit: lab.head, notices: [] })
    expect(branch?.url).toContain("127.0.0.1")
    expect(branch?.data?.takenAt).toBeInstanceOf(Date)
    // What the branch held goes first, whatever it held: then production's data, objects first.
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
      NODE_ENV: "production",
      SIXB_BRANCH_PORT: String(branch?.port),
      SIXB_BRANCH_PUBLIC_ORIGIN: branch?.url,
      // Where its bar links back to.
      SIXB_BRANCH_PRODUCTION_ORIGIN: "https://app.shop.test",
      SIXB_BRANCH_COPIED_AT: branch?.data?.takenAt.toISOString(),
    })
    expect(lab.started[0]?.SIXB_BRANCH_KEY).toHaveLength(43)
  })

  // A branch runs code nobody reviewed: its sandbox reaches what it needs, and nothing else.
  // Guard check: give `create` `{ mode: "all" }` instead of `branchNetwork` in `open`. A branch
  // also reaches its broker: drop `host.broker` from `providerEndpointsOf` (`endpoints.ts`), and
  // production's Redis goes missing.
  test("reaches only production's providers, the package registries and what it is allowed", async () => {
    const { lab, host } = await setup()
    const held = await hold(host, {
      allow: [
        { name: "search", url: "https://search.shop.test" },
        { name: "nats", url: "10.0.0.9:4222" },
      ],
    })
    await ready(host)
    await held.stop()

    expect(lab.created[0]?.network).toEqual({
      mode: "restricted",
      allow: [
        { name: "npm registry", origin: "https://registry.npmjs.org" },
        { name: "yarn registry", origin: "https://registry.yarnpkg.com" },
        // Where production's providers said they connect: a TCP service by its addresses.
        { name: "production PostgreSQL", origin: "https://10.0.0.7:5432" },
        { name: "production files", origin: "https://files.shop.test" },
        { name: "production Redis", origin: "https://10.0.0.8:6379" },
        // What the deployment adds, an HTTPS origin or a TCP service.
        { name: "search", origin: "https://search.shop.test" },
        { name: "nats", origin: "https://10.0.0.9:4222" },
      ],
    })
  })

  // A managed database's address moves on failover: a runtime restarted on the old one never
  // reaches it again. Guard check: drop `refreshNetwork` from `startRuntime` (`held-branch.ts`).
  test("resolves production's providers again each time it starts the runtime", async () => {
    const { lab, host } = await setup()
    Object.assign(host.queues, {
      endpoints: [{ name: "production queues", url: "queues.shop.internal:6379" }],
    })
    const dns = new Map([["queues.shop.internal", ["10.0.1.1"]]])
    lab.state = "starting"
    const held = await hold(host, { resolve: async (name) => dns.get(name) ?? [] })
    await until(
      async () => lab.started.length,
      (count) => count === 1
    )

    expect(lab.created[0]?.network).toMatchObject({
      allow: expect.arrayContaining([
        { name: "production queues", origin: "https://10.0.1.1:6379" },
      ]),
    })
    expect(lab.networks).toEqual([])

    // The failover: the same name, a new address, and the runtime crashes on the old one.
    dns.set("queues.shop.internal", ["10.0.1.2"])
    lab.exits.at(-1)?.(1)
    await until(
      async () => lab.started.length,
      (count) => count === 2,
      { stepMs: 1_000, steps: 200 }
    )
    await held.stop()

    const origins = JSON.stringify(lab.networks.at(-1))
    expect(origins).toContain("https://10.0.1.2:6379")
    expect(origins).not.toContain("https://10.0.1.1:6379")
  })

  // A DuckLake branch installs DuckDB's extensions on first use, which every lake read once
  // failed on: the sandbox could not reach them. Guard check: drop `duckLake` from
  // `branchNetwork` in `open`.
  test("reaches DuckDB's extensions when the project's lake is DuckLake", async () => {
    const lakeStorage = Object.assign(new InMemoryLakeStorage(), {
      standard: { id: "ducklake", version: "1.0" } as const,
    })
    const { lab, host } = await setup({ host: { lakeStorage } })
    const held = await hold(host)
    await ready(host)
    await held.stop()

    expect(lab.created[0]?.network).toMatchObject({
      allow: expect.arrayContaining([
        { name: "DuckDB extensions", origin: "https://extensions.duckdb.org" },
      ]),
    })
  })

  // Agents, workflow steps and embeddings call the project's models from the branch's sandbox.
  // Guard check: drop `models` from `branchNetwork` in `open`.
  test("reaches the providers of the project's models", async () => {
    registerModelOrigin("acme-llm", "https://llm.acme.test/v1")
    const model: LanguageModel = {
      providerId: "acme-llm",
      modelId: "acme-1",
      definition: { kind: "language", providerId: "acme-llm", modelId: "acme-1", capabilities: {} },
      async stream() {
        throw new Error("The branch's network is all this test reads.")
      },
    }
    const { lab, host } = await setup({ host: { models: { language: [model] } } })
    const held = await hold(host)
    await ready(host)
    await held.stop()

    expect(lab.created[0]?.network).toMatchObject({
      mode: "restricted",
      allow: expect.arrayContaining([{ name: "model provider", origin: "https://llm.acme.test" }]),
    })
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

  // Guard check: return false from `needsCopy` when `refreshRequestedAt` is newer than the copy.
  test("takes a new copy on refresh, and restarts the runtime on it", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    const first = await ready(host)

    jest.advanceTimersByTime(1_000)
    await bo.branches.refresh(NAME)
    await until(
      row(host),
      (branch) => (branch?.data?.takenAt.getTime() ?? 0) > (first?.data?.takenAt.getTime() ?? 0)
    )
    await until(
      async () => lab.started.length,
      (count) => count === 2
    )
    await held.stop()

    expect(lab.data.filter((call) => call === "create storage")).toHaveLength(2)
    expect(lab.started[1]?.SIXB_BRANCH_COPIED_AT).not.toBe(lab.started[0]?.SIXB_BRANCH_COPIED_AT)
  })

  // A copy under way once left the old copy's numbers on the row, over data dropped already.
  // Guard check: drop `data: null` from the write that starts `copy`.
  test("has no copy while it takes one, rather than half of one", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    let release: () => void = () => {}
    lab.copyGate = new Promise<void>((resolve) => {
      release = resolve
    })
    jest.advanceTimersByTime(1_000)
    await bo.branches.refresh(NAME)
    const copying = await until(row(host), (branch) => branch?.state === "copying")
    release()
    await ready(host)
    await held.stop()

    expect(copying?.data).toBeNull()
  })

  // A copy that took 25 minutes once left the branch stopped as idle the moment it was ready.
  // Guard check: drop `lastSeenAt` from the write that ends `copy`.
  test("counts a long copy as use, and stops only once unused after it", async () => {
    const { lab, host } = await setup()
    let release: () => void = () => {}
    lab.copyGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const held = await hold(host)
    await until(row(host), (branch) => branch?.state === "copying")
    await pass(25 * 60_000)
    release()
    await ready(host)

    await pass(5 * 60_000)
    expect((await row(host)())?.state).toBe("ready")
    await held.stop()
  })

  // Guard check: drop `dropBranchData` or the row's delete from `teardown` (`held-branch.ts`).
  test("drops its sandbox, its data and its row when deleted", async () => {
    const { lab, host, bo } = await setup()
    const held = await hold(host)
    await ready(host)

    await bo.branches.delete(NAME)
    await until(row(host), (current) => current === null)
    await settled(held.life)

    expect(lab.destroyed).toEqual(["sandbox-1"])
    expect(lab.data.slice(-3)).toEqual(["drop files", "drop lake", "drop storage"])
    expect(await host.storage.branches?.list()).toEqual([])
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
    expect(stopped?.data).not.toBeNull()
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

    let release: () => void = () => {}
    lab.stopGate = new Promise<void>((resolve) => {
      release = resolve
    })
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
    release()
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

  // Production's providers hold the branch's data, not its machine: a sandbox made anew loses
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
    await until(row(host), (branch) => branch === null, { stepMs: 15_000, steps: 10 })
    await settled(second.life)

    expect(lab.created).toHaveLength(1)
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
