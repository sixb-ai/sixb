import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ApiClient } from "../src/api-client"
import { type BranchHere, HERE_SIGN_IN_SECRET_HEADER } from "../src/branch-here"
import {
  type BranchesApi,
  type BranchListing,
  type BranchSummary,
  productionBranches,
} from "../src/branches"
import { runBranches, runPreview } from "../src/commands/branches"
import { currentGitBranch } from "../src/git-branch"
import type { CliError } from "../src/output"

// `sixb branches` against a production that answers as the test says. `sixb dev --branch`, which
// attaches through the same routes, is the project's `sixb`'s to test.

const NOW = new Date("2026-11-30T12:00:00.000Z")
const TAKEN_AT = new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString()
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function summary(overrides: Partial<BranchSummary> = {}): BranchSummary {
  return {
    name: "feature/churn",
    wanted: "running",
    state: "starting",
    createdBy: "usr_ada",
    attachment: null,
    previewUrl: "https://feature-churn.preview.shop.dev",
    data: { state: "copying" },
    error: null,
    ...overrides,
  }
}

/**
 * A production whose branches the test scripts, recording what it was asked, in order. As
 * production does, it starts or stops only a branch it has.
 */
function production(
  branches: BranchSummary[],
  listing: Pick<BranchListing, "unavailable" | "sandboxUnavailable"> = {
    unavailable: null,
    sandboxUnavailable: null,
  }
) {
  const asked = { refresh: 0, delete: 0, calls: [] as string[] }
  /** Moves on a branch production has, as a start or a stop does; refuses one it doesn't. */
  const moved = (name: string, change: Pick<BranchSummary, "wanted" | "state">) => {
    const index = branches.findIndex((branch) => branch.name === name)
    const current = branches[index]
    if (!current) throw new Error(`There is no branch '${name}'. Create it first.`)

    const next = { ...current, ...change }
    branches[index] = next
    return next
  }

  const api: BranchesApi = {
    userId: "usr_ada",
    list: async () => ({ branches, ...listing, now: NOW.toISOString() }),
    create: async (name) => {
      asked.calls.push(`create ${name}`)
      const existing = branches.find((branch) => branch.name === name)
      if (existing) return existing

      const created = summary({ name, wanted: "stopped", state: "stopped", previewUrl: null })
      branches.push(created)
      return created
    },
    start: async (name) => {
      asked.calls.push(`start ${name}`)
      return moved(name, { wanted: "running", state: "starting" })
    },
    stop: async (name) => {
      asked.calls.push(`stop ${name}`)
      return moved(name, { wanted: "stopped", state: "stopped" })
    },
    refresh: async () => {
      asked.refresh += 1
      return summary()
    },
    delete: async () => {
      asked.delete += 1
      return summary({ wanted: "deleted" })
    },
    signIn: async () => ({ url: "https://feature-churn.preview.shop.dev/auth/x?code=1" }),
    signInCli: async () => ({ origin: "https://feature-churn.preview.shop.dev", code: "1" }),
    personName: async () => "Bo",
  }
  return { api, asked }
}

/** What `run` printed, as a person at a terminal reads it. */
async function printed(run: () => Promise<void>): Promise<string> {
  const terminal = process.stdout.isTTY
  const write = process.stdout.write
  let output = ""
  process.stdout.isTTY = true
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += String(chunk)
    return true
  }) as typeof process.stdout.write
  try {
    await run()
  } finally {
    process.stdout.isTTY = terminal
    process.stdout.write = write
  }
  return Bun.stripANSI(output)
}

describe("the branch it acts on", () => {
  test("is the current git branch, and a detached HEAD says it has none", async () => {
    const repository = await mkdtemp(join(tmpdir(), "sixb-git-branch-"))
    cleanups.push(() => rm(repository, { recursive: true, force: true }))
    const git = (...args: string[]) =>
      Bun.$`git -c user.email=t@sixb.test -c user.name=t ${args}`.cwd(repository).quiet()

    await git("init", "--quiet", "--initial-branch=main")
    await git("checkout", "--quiet", "-b", "feature/churn")
    await git("commit", "--quiet", "--allow-empty", "-m", "first")
    expect(await currentGitBranch(repository)).toBe("feature/churn")

    await git("checkout", "--quiet", "--detach")
    const error = await currentGitBranch(repository).catch((caught: unknown) => caught)
    expect(String(error)).toContain("This checkout is on no branch (a detached HEAD).")
  })
})

describe("sixb branches", () => {
  // A branch's data and its sandbox stand apart: data copied with nothing running, or running on
  // a computer with no sandbox. A sandbox that failed stops, and says so until started again.
  // Guard checks: go back to the single State column in `listBranches` (`commands/branches.ts`),
  // from `stateWords` alone: the data column is gone. Or check `wanted === "stopped"` before
  // `state === "failed"` in `stateWords`: a failed start reads "Not running". Or end it on
  // "Starting" whatever the data: a running branch whose copy failed waits for nothing.
  test("lists each branch's data and where it runs, in plain words", async () => {
    const ready = { state: "ready" as const, takenAt: TAKEN_AT }
    const { api } = production([
      summary({
        name: "feature/churn",
        wanted: "stopped",
        state: "stopped",
        attachment: { userId: "usr_bo", machine: "bo-mbp" },
        data: ready,
      }),
      summary({ name: "feature/invoices", state: "ready", data: ready, previewUrl: null }),
      summary({
        name: "feature/mine",
        wanted: "stopped",
        attachment: { userId: "usr_ada", machine: "ada-mbp" },
        data: ready,
      }),
      summary({ name: "feature/quiet", wanted: "stopped", state: "stopped", data: ready }),
      summary({ name: "feature/new", wanted: "stopped", state: "stopped" }),
      summary({ name: "feature/waiting" }),
      summary({
        name: "feature/full",
        wanted: "stopped",
        state: "stopped",
        data: { state: "failed", error: "The copy ran out of room." },
      }),
      summary({
        name: "feature/broken",
        wanted: "stopped",
        state: "failed",
        data: ready,
        error: { message: "There is no branch 'feature/broken' on the remote: push it." },
      }),
      summary({
        name: "feature/stuck",
        state: "stopped",
        data: { state: "failed", error: "The copy ran out of room." },
      }),
    ])

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))
    const row = (name: string) => text.split("\n").find((line) => line.includes(name)) ?? ""

    expect(text).toMatch(/Branch\s+Production's data\s+Runs\s+Preview/)
    expect(row("feature/churn")).toMatch(/from 2 h ago\s+On Bo's computer\s+https:\/\/feature-/)
    expect(row("feature/invoices")).toMatch(/from 2 h ago\s+Running\s+—/)
    expect(row("feature/mine")).toMatch(/from 2 h ago\s+On your computer/)
    expect(row("feature/quiet")).toMatch(/from 2 h ago\s+Not running/)
    expect(row("feature/new")).toMatch(/Copying\s+Not running/)
    expect(row("feature/waiting")).toMatch(/Copying\s+Waiting for its data/)
    expect(row("feature/full")).toMatch(/Copy failed\s+Not running/)
    expect(row("feature/broken")).toMatch(/from 2 h ago\s+Needs attention/)
    expect(row("feature/stuck")).toMatch(/Copy failed\s+Needs attention/)
  })

  // Without a sandbox, production still copies its data, and a computer runs the branch: the
  // list stays, and says so under it. Guard check: drop the `sandbox` line from `listBranches`.
  test("says under the list when production can't run a branch in a sandbox", async () => {
    const sandboxUnavailable = {
      message: "a sandbox factory: pass one to createSixb({ sandboxes })",
    }
    const { api } = production([summary({ wanted: "stopped", state: "stopped" })], {
      unavailable: null,
      sandboxUnavailable,
    })

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))

    expect(text).toMatch(/feature\/churn\s+Copying\s+Not running/)
    expect(text).toContain(
      "Production can't run a branch in a sandbox: it needs a sandbox factory: pass one to createSixb({ sandboxes }). 'sixb dev --branch' runs one on your computer."
    )

    // Without its data side, there is no branch at all: that alone is said.
    const none = production([], {
      unavailable: { message: "@sixb/pg for production's storage" },
      sandboxUnavailable,
    })
    const empty = await printed(() => runBranches({ action: "list", api: async () => none.api }))
    expect(empty).toContain("Production can't branch its data: it needs @sixb/pg")
    expect(empty).not.toContain("in a sandbox")
  })

  // Guard check: name the machine as a person (`On ${machine}'s computer`): the list reads
  // "On bo-mbp's computer".
  test("names the machine alone when production gives no name for its person", async () => {
    const { api } = production([
      summary({ state: "stopped", attachment: { userId: "usr_bo", machine: "bo-mbp" } }),
    ])
    api.personName = async () => null

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))

    expect(text).toContain("On bo-mbp")
    expect(text).not.toContain("bo-mbp's computer")
  })

  // Guard check: return true from `confirm` without a terminal: a script deletes a branch it
  // never confirmed.
  test("refuses to delete or refresh without a yes when nobody is there to say it", async () => {
    const { api, asked } = production([summary()])
    const terminal = process.stdin.isTTY
    process.stdin.isTTY = false
    cleanups.push(async () => {
      process.stdin.isTTY = terminal
    })

    for (const action of ["delete", "refresh"] as const) {
      const error = await runBranches({
        action,
        name: "feature/churn",
        api: async () => api,
      }).catch((caught: unknown) => caught)
      expect(String(error)).toContain("needs a yes, and nobody is here to say it")
    }
    expect(asked).toMatchObject({ refresh: 0, delete: 0 })

    await printed(() =>
      runBranches({ action: "delete", name: "feature/churn", yes: true, api: async () => api })
    )
    expect(asked.delete).toBe(1)
  })

  // Production starts or stops only a branch it has. Guard check: go back to "No branch runs next
  // to production" and its `sixb dev --branch` hint in `findBranch`: none of them says to create it.
  test("says there is no such branch, and how to create it", async () => {
    const { api, asked } = production([])

    for (const action of ["start", "stop", "refresh"] as const) {
      const error = await runBranches({
        action,
        name: "feature/missing",
        yes: true,
        api: async () => api,
      }).catch((caught: unknown) => caught)

      expect((error as CliError).body).toMatchObject({
        message: "There is no branch 'feature/missing' next to production.",
        hint: "Run 'sixb branches create feature/missing' to create it, or 'sixb branches' to list them.",
      })
    }
    expect(asked.calls).toEqual([])
  })

  // Creating a branch copies its data; starting one runs its sandbox: two calls, and a stop
  // keeps the data. Guard check: post `start` to `/api/branches` in `productionBranches`
  // (`branches.ts`), as it was when a start created: `sixb branches start` creates instead.
  test("creates, starts and stops a branch through production's own routes", async () => {
    const posted: { path: string; body: unknown }[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === "/api/auth/session") {
          return Response.json({ authenticated: true, user: { id: "usr_ada" } })
        }
        if (request.method === "GET") {
          return Response.json({
            branches: [summary({ wanted: "stopped", state: "stopped" })],
            unavailable: null,
            sandboxUnavailable: null,
            now: NOW.toISOString(),
          })
        }
        posted.push({ path: pathname, body: await request.json() })
        return Response.json(summary())
      },
    })
    cleanups.push(async () => server.stop(true))
    const client = new ApiClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" })

    for (const action of ["create", "start", "stop"] as const) {
      await printed(() =>
        runBranches({ action, name: "feature/churn", api: () => productionBranches(client) })
      )
    }

    expect(posted).toEqual([
      { path: "/api/branches", body: { name: "feature/churn" } },
      { path: "/api/branches/start", body: { name: "feature/churn" } },
      { path: "/api/branches/stop", body: { name: "feature/churn" } },
    ])
  })
})

describe("production's refusals", () => {
  // Production refuses a service account's token, or one narrower than its person, with 403 as it
  // refuses a missing grant, and says which. Guard check: drop the first 403 case from `refusal`
  // (`branches.ts`): every refusal reads as a missing grant.
  test("say production's reason for refusing who asks, and a missing grant as the grant", async () => {
    const reasons = [
      "[Sixb] A person manages branches, not a service account: sign in as one.",
      "[Sixb] Principal 'usr_ada' is not allowed to manage the project's source.",
    ]
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/api/auth/session"
          ? Response.json({ authenticated: true, user: { id: "usr_ada" } })
          : Response.json({ error: reasons.shift() }, { status: 403 }),
    })
    cleanups.push(async () => server.stop(true))
    const api = await productionBranches(
      new ApiClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" })
    )

    const person = await api.list().catch((caught: unknown) => caught)
    const grant = await api.list().catch((caught: unknown) => caught)

    expect((person as Error).message).toBe(
      "A person manages branches, not a service account: sign in as one."
    )
    expect((grant as Error).message).toContain("You may not manage branches in production")
  })
})

describe("sixb preview", () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  /**
   * Runs `sixb preview`, the clock moving 3 s at a time, as production moves `branches` on: past
   * the 15 minutes it waits at most, so a wait that never ends fails on its own words.
   */
  async function preview(api: BranchesApi, onPoll: () => void = () => {}) {
    jest.useFakeTimers({ now: NOW })
    let done = false
    const run = printed(() =>
      runPreview({ name: "feature/churn", api: async () => api, open: async () => false })
    )
    void run.then(
      () => (done = true),
      () => (done = true)
    )
    for (let step = 0; step < 320 && !done; step += 1) {
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve))
      onPoll()
      jest.advanceTimersByTime(3_000)
    }
    return run.catch((error: unknown) => error)
  }

  // Decision: a branch opens from the Console, `sixb preview` or `sixb dev --branch`. Guard check:
  // drop the `create` from `started` (`commands/branches.ts`): production refuses to start a
  // branch it doesn't have.
  test("creates a branch production doesn't have, starts it, and signs in once it serves", async () => {
    const branches: BranchSummary[] = []
    const { api, asked } = production(branches)
    const signedInAt: string[] = []
    api.signIn = async (name) => {
      signedInAt.push(branches.find((branch) => branch.name === name)?.state ?? "missing")
      return { url: "https://feature-churn.preview.shop.dev/auth/x?code=1" }
    }

    // Production copies its data, then starts the branch's code.
    const ready = { state: "ready" as const, takenAt: NOW.toISOString() }
    const steps = [{}, { data: ready }, { data: ready, state: "ready" as const }]
    let polls = 0
    const text = await preview(api, () => {
      const step = steps[Math.min(polls++, steps.length - 1)]
      if (branches[0]) branches[0] = { ...branches[0], ...step }
    })

    expect(asked.calls).toEqual(["create feature/churn", "start feature/churn"])
    // Guard check: drop the wait in `started`: the sign-in is asked while it copies.
    expect(signedInAt).toEqual(["ready"])
    expect(text).toContain("https://feature-churn.preview.shop.dev/auth/x?code=1")
  })

  // A start alone never asks for a copy again: the create before it does, for a copy that failed,
  // and leaves one that holds as it is. Guard check: create only a branch the listing lacks, in
  // `started`: a stopped branch is started without it.
  test("creates then starts a stopped branch, and leaves one that serves as it is", async () => {
    const ready = { state: "ready" as const, takenAt: NOW.toISOString() }
    const branches = [summary({ wanted: "stopped", state: "stopped", data: ready })]
    const stopped = production(branches)
    await preview(stopped.api, () => {
      if (branches[0]?.wanted === "running") branches[0] = { ...branches[0], state: "ready" }
    })
    expect(stopped.asked.calls).toEqual(["create feature/churn", "start feature/churn"])

    const serving = production([summary({ state: "ready", data: ready })])
    await preview(serving.api)
    expect(serving.asked.calls).toEqual([])
  })

  // A copy that failed stays failed until someone asks again: waiting on it ran out the 15
  // minutes, then said the branch was still starting. Guard check: drop the failed data's case
  // from `started`: it waits out its deadline.
  test("stops at a copy that failed, saying why, and signs nobody in", async () => {
    const branches: BranchSummary[] = []
    const { api } = production(branches)
    let signIns = 0
    api.signIn = async () => {
      signIns += 1
      return { url: "https://feature-churn.preview.shop.dev/auth/x?code=1" }
    }

    const error = await preview(api, () => {
      if (branches[0]) {
        branches[0] = {
          ...branches[0],
          data: { state: "failed", error: "The copy ran out of room on production's database." },
        }
      }
    })

    expect((error as CliError).body).toMatchObject({
      code: "branch.failed",
      message:
        "Production could not branch feature/churn's data: The copy ran out of room on production's database.",
      hint: "Run 'sixb preview' again to try once more.",
    })
    // At its next look, not at its deadline.
    expect(Date.now() - NOW.getTime()).toBeLessThan(10_000)
    expect(signIns).toBe(0)
  })

  // Without sandboxes nothing ever serves the branch: production would copy its data for a
  // preview that never comes. Guard check: drop the `sandboxUnavailable` refusal from `runPreview`:
  // the branch is created, and its start refused after.
  test("refuses before anything is copied where production has no sandboxes", async () => {
    const { api, asked } = production([], {
      unavailable: null,
      sandboxUnavailable: { message: "a sandbox provider in sixb.config.ts" },
    })

    const error = await preview(api)

    expect((error as CliError).body).toMatchObject({
      code: "branch.unavailable",
      message:
        "Production can't run a branch's preview: it needs a sandbox provider in sixb.config.ts.",
      hint: "Run 'sixb dev --branch' to run it on this computer.",
    })
    expect(asked.calls).toEqual([])
  })

  // `sixb dev --branch` signed one browser in, once, within a minute; its sessions end at 4 h.
  // Production refuses a branch a computer runs: the supervisor that runs it here hands out
  // another link. Red check: drop the `here` case from `runPreview`: production is asked, and
  // refuses, naming this computer.
  test("asks the sixb dev --branch running it here for another link, never production", async () => {
    const asked: { secret: string | null; path: string }[] = []
    const door = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        asked.push({
          secret: request.headers.get(HERE_SIGN_IN_SECRET_HEADER),
          path: new URL(request.url).pathname,
        })
        return Response.json({ url: "http://localhost:4100/auth/branch-handover?code=2" })
      },
    })
    cleanups.push(async () => door.stop(true))
    const { api } = production([
      summary({ state: "ready", attachment: { userId: "usr_ada", machine: "ada-mbp" } }),
    ])
    api.signIn = async () => {
      throw new Error("Production signs nobody into a branch a computer runs.")
    }
    const here: BranchHere = {
      branch: "feature/churn",
      productionApiUrl: "https://api.shop.test",
      apiOrigin: "http://127.0.0.1:4101",
      pid: process.pid,
      signIn: { url: `http://127.0.0.1:${door.port}/sign-in`, secret: "s3cret" },
    }

    const text = await printed(() =>
      runPreview({
        name: "feature/churn",
        api: async () => api,
        open: async () => false,
        here: async (name) => (name === "feature/churn" ? here : null),
      })
    )

    expect(asked).toEqual([{ secret: "s3cret", path: "/sign-in" }])
    expect(text).toContain("Open this link to sign into feature/churn")
    expect(text).toContain("http://localhost:4100/auth/branch-handover?code=2")
  })

  test("says why the sixb dev --branch running it here did not sign you in", async () => {
    const door = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json(
          { error: "no app of the branch serves on this computer yet." },
          { status: 503 }
        ),
    })
    cleanups.push(async () => door.stop(true))
    const { api } = production([])

    const error = await runPreview({
      name: "feature/churn",
      api: async () => api,
      open: async () => false,
      here: async () => ({
        branch: "feature/churn",
        productionApiUrl: "https://api.shop.test",
        apiOrigin: "http://127.0.0.1:4101",
        pid: process.pid,
        signIn: { url: `http://127.0.0.1:${door.port}/sign-in`, secret: "s3cret" },
      }),
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain(
      "did not sign you in: no app of the branch serves on this computer yet."
    )
  })

  test("says why a branch could not start, and signs nobody in", async () => {
    const branches: BranchSummary[] = []
    const { api } = production(branches)
    let signIns = 0
    api.signIn = async () => {
      signIns += 1
      return { url: "https://feature-churn.preview.shop.dev/auth/x?code=1" }
    }
    const message =
      "There is no branch 'feature/churn' on https://github.com/acme/shop: push it, then open it again."

    const error = await preview(api, () => {
      if (branches[0]) {
        branches[0] = { ...branches[0], wanted: "stopped", state: "failed", error: { message } }
      }
    })

    expect(String(error)).toContain(`feature/churn could not start: ${message}`)
    expect(signIns).toBe(0)
  })
})
