import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { ApiClient } from "../src/api-client"
import { type BranchHere, HERE_SIGN_IN_SECRET_HEADER } from "../src/branch-here"
import {
  type BranchesApi,
  type BranchSummary,
  type CopySummary,
  productionBranches,
} from "../src/branches"
import { runBranches, runPreview } from "../src/commands/branches"
import { currentGitBranch } from "../src/git-branch"
import type { CliError } from "../src/output"

// `sixb branches` and `sixb preview` against a production that answers as the test says. `sixb dev
// --branch`, which opens its person's copy through routes of its own, is the project's `sixb`'s to
// test.

const NOW = new Date("2026-11-30T12:00:00.000Z")
const TAKEN_AT = new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString()
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const READY = { state: "ready" as const, takenAt: TAKEN_AT }
const ADA = { kind: "person" as const, userId: "usr_ada" }
const BO = { kind: "person" as const, userId: "usr_bo" }

/** A copy of production, whoever's it is: on its way, and nothing on it. */
function copy(
  holder: CopySummary["holder"],
  overrides: Partial<Omit<CopySummary, "holder">> = {}
): CopySummary {
  return {
    holder,
    requestedBy: { type: "user", id: holder.kind === "person" ? holder.userId : "usr_ada" },
    data: { state: "copying" },
    sizeBytes: null,
    runtime: null,
    ...overrides,
  }
}

/** The copy a branch's preview runs on. */
const previews = (data: CopySummary["data"]) => [copy({ kind: "preview" }, { data })]

const COMMIT = "9f2c1ab4".repeat(5)

function summary(overrides: Partial<BranchSummary> = {}): BranchSummary {
  return {
    name: "feature/churn",
    remoteCommit: COMMIT,
    deployment: null,
    previewUrl: null,
    copies: previews({ state: "copying" }),
    ...overrides,
  }
}

/** A branch whose preview is deployed. */
const deployed = (overrides: Partial<BranchSummary> = {}) =>
  summary({
    deployment: { commit: COMMIT },
    previewUrl: "https://feature-churn.preview.shop.dev",
    copies: previews(READY),
    ...overrides,
  })

/** A production whose branches the test scripts, recording what it was asked to delete. */
function production(branches: BranchSummary[], unavailable: { message: string } | null = null) {
  const deleted: string[] = []
  const api: BranchesApi = {
    userId: "usr_ada",
    list: async () => ({ branches, unavailable, now: NOW.toISOString() }),
    delete: async (name) => void deleted.push(name),
    signIn: async () => ({ url: "https://feature-churn.preview.shop.dev/auth/x?code=1" }),
    signInCli: async () => ({ origin: "https://feature-churn.preview.shop.dev", code: "1" }),
    personName: async () => "Bo",
  }
  return { api, deleted }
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

/**
 * What `run` asks a person at a terminal before it goes ahead, answered with `answer`: its question,
 * and what is lost.
 */
async function asksFirst(answer: string, run: () => Promise<void>): Promise<string> {
  const { stdin, stderr } = process
  const typed = new PassThrough()
  const written = new PassThrough()
  let output = ""
  written.on("data", (chunk) => {
    output += String(chunk)
  })

  Object.defineProperty(process, "stdin", {
    configurable: true,
    value: Object.assign(typed, { isTTY: true }),
  })
  Object.defineProperty(process, "stderr", { configurable: true, value: written })
  try {
    typed.write(`${answer}\n`)
    await run()
  } finally {
    Object.defineProperty(process, "stdin", { configurable: true, value: stdin })
    Object.defineProperty(process, "stderr", { configurable: true, value: stderr })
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
  // Guard checks, in `commands/branches.ts`: drop `behind` from `previewWords`: whoever pushed reads
  // that the preview is theirs while CI still deploys it; or compare `remoteCommit` before
  // production read the remote: every new preview reads as behind.
  test("lists each preview's data and what it runs, in plain words", async () => {
    const pushed = "0".repeat(40)
    const { api } = production([
      deployed({ name: "feature/invoices" }),
      deployed({ name: "feature/behind", remoteCommit: pushed }),
      deployed({ name: "feature/unread", remoteCommit: null }),
      summary({ name: "feature/new" }),
      summary({
        name: "feature/full",
        copies: previews({ state: "failed", error: "The copy ran out of room." }),
      }),
      summary({ name: "feature/gone", copies: previews({ state: "deleting" }) }),
    ])

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))
    const row = (name: string) => text.split("\n").find((line) => line.includes(name)) ?? ""

    expect(text).toMatch(/Branch\s+Copy\s+Production's data\s+Size\s+Runs\s+Address/)
    expect(row("feature/invoices")).toMatch(
      /Preview\s+from 2 h ago\s+—\s+9f2c1ab\s+https:\/\/feature-/
    )
    expect(row("feature/behind")).toMatch(/9f2c1ab, not the last push\s+https:/)
    expect(row("feature/unread")).toMatch(/from 2 h ago\s+—\s+9f2c1ab\s+https:/)
    expect(row("feature/new")).toMatch(/Copying\s+—\s+Not deployed\s+—/)
    expect(row("feature/full")).toMatch(/Copy failed\s+—\s+Not deployed/)
    expect(row("feature/gone")).toMatch(/Deleting\s+—\s+Not deployed/)
  })

  // One row per copy: the preview's, each person's and each conversation's, which never meet.
  // Guard checks, in `listBranches`: list the preview's copy alone (Ada finds neither hers nor
  // Bo's); or read `previewWords` for every copy (hers reads the commit the preview runs).
  test("lists everyone's copies of a branch, whose each is and where it runs", async () => {
    const on = (userId: string, machine: string) => ({ data: READY, runtime: { userId, machine } })
    const agent = (threadId: string) => ({ kind: "agent" as const, threadId })
    const { api } = production([
      deployed({
        copies: [
          ...previews(READY),
          copy(ADA, { ...on("usr_ada", "ada-mbp"), sizeBytes: 8.25 * 1024 ** 3 }),
          copy(BO, { data: READY, sizeBytes: 240 * 1024 ** 2 }),
          copy(agent("thr_1"), on("usr_ada", "agent-box")),
          copy(agent("thr_2"), { requestedBy: { type: "user", id: "usr_bo" } }),
        ],
      }),
    ])

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))
    const rows = text.split("\n").filter((line) => line.includes("feature/churn"))

    expect(rows).toHaveLength(5)
    expect(rows[0]).toMatch(/Preview\s+from 2 h ago\s+—\s+9f2c1ab\s+https:/)
    expect(rows[1]).toMatch(/Yours\s+from 2 h ago\s+8\.3 GB\s+On ada-mbp\s+—/)
    expect(rows[2]).toMatch(/Bo\s+from 2 h ago\s+240 MB\s+Not running\s+—/)
    expect(rows[3]).toMatch(/Your agent\s+from 2 h ago\s+—\s+On agent-box\s+—/)
    expect(rows[4]).toMatch(/Bo's agent\s+Copying\s+—\s+Not running\s+—/)
  })

  test("says what production lacks to branch its data, or how to start when there is no branch", async () => {
    const list = (api: BranchesApi) =>
      printed(() => runBranches({ action: "list", api: async () => api }))

    expect(await list(production([]).api)).toContain(
      "run 'sixb dev --branch' to work on a copy of its data, or 'sixb deploy --preview <branch>'"
    )
    const { api } = production([], { message: "@sixb/pg for production's storage" })
    expect(await list(api)).toContain("Production can't branch its data: it needs @sixb/pg")
  })

  // Guard check: fall back on the user's id in `personWords`: the list reads "usr_bo".
  test("says a copy is someone's when production gives no name for its person", async () => {
    const { api } = production([
      summary({
        copies: [copy(BO, { data: READY, runtime: { userId: "usr_bo", machine: "bo-mbp" } })],
      }),
    ])
    api.personName = async () => null

    const text = await printed(() => runBranches({ action: "list", api: async () => api }))

    expect(text).toMatch(/feature\/churn\s+Someone\s+from 2 h ago\s+—\s+On bo-mbp/)
    expect(text).not.toContain("usr_bo")
  })

  // Guard check: return true from `confirm` without a terminal: a script deletes a branch it
  // never confirmed.
  test("refuses to delete without a yes when nobody is there to say it", async () => {
    const { api, deleted } = production([summary()])
    const terminal = process.stdin.isTTY
    process.stdin.isTTY = false
    cleanups.push(async () => {
      process.stdin.isTTY = terminal
    })
    const remove = { action: "delete", name: "feature/churn", api: async () => api } as const

    const error = await runBranches(remove).catch((caught: unknown) => caught)
    expect(String(error)).toContain("needs a yes, and nobody is here to say it")
    expect(deleted).toEqual([])

    await printed(() => runBranches({ ...remove, yes: true }))
    expect(deleted).toEqual(["feature/churn"])
  })

  // A delete drops everyone's copies, a running one's under it: whoever deletes reads whose runs
  // end, and that the preview's server stays. Guard checks, in `deleteBranch`
  // (`commands/branches.ts`): drop `stopping`: Bo's run ends with nobody told; or drop the
  // deployed preview's line: it goes on serving errors, and nobody takes it down.
  test("names the runs a delete stops, and the preview it leaves without data", async () => {
    const { api, deleted } = production([
      deployed({
        copies: [
          ...previews(READY),
          copy(ADA, { data: READY, runtime: { userId: "usr_ada", machine: "ada-mbp" } }),
          copy(BO, { data: READY, runtime: { userId: "usr_bo", machine: "bo-mbp" } }),
          copy({ kind: "person", userId: "usr_cy" }, { data: READY }),
        ],
      }),
    ])

    const deleting = await asksFirst("n", () =>
      runBranches({ action: "delete", name: "feature/churn", api: async () => api })
    )

    expect(deleting).toContain("Delete feature/churn next to production?")
    expect(deleting).toContain("Every copy of production on it goes")
    expect(deleting).toContain("'sixb deploy --destroy-preview feature/churn' takes it down.")
    expect(deleting.match(/\S.* stops\./g)).toEqual([
      "Your run on ada-mbp stops.",
      "Bo's run on bo-mbp stops.",
    ])
    // Answered no: nothing was asked of production.
    expect(deleted).toEqual([])
  })

  test("says there is no such branch", async () => {
    const { api, deleted } = production([])

    const error = await runBranches({
      action: "delete",
      name: "feature/missing",
      yes: true,
      api: async () => api,
    }).catch((caught: unknown) => caught)

    expect((error as CliError).body).toMatchObject({
      message: "There is no branch 'feature/missing' next to production.",
      hint: "Run 'sixb branches' to list them.",
    })
    expect(deleted).toEqual([])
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
  test("signs into the branch's deployed preview", async () => {
    const { api } = production([deployed()])

    const text = await printed(() =>
      runPreview({ name: "feature/churn", api: async () => api, open: async () => false })
    )

    expect(text).toContain("https://feature-churn.preview.shop.dev/auth/x?code=1")
  })

  // Guard check: ask for the sign-in whatever `previewUrl` says in `runPreview`: production's
  // refusal says nothing of running it here.
  test("says how to deploy one, or run it here, when the branch has none", async () => {
    for (const branches of [[], [summary({ copies: [copy(ADA, { data: READY })] })]]) {
      const { api } = production(branches)

      const error = await runPreview({ name: "feature/churn", api: async () => api }).catch(
        (caught: unknown) => caught
      )

      expect((error as CliError).body).toMatchObject({
        message: "feature/churn has no preview.",
        hint: "Run 'sixb deploy --preview feature/churn' to deploy one, or 'sixb dev --branch feature/churn' to run it on this computer.",
      })
    }
  })

  /** This computer's `sixb dev --branch` on feature/churn, whose sign-in answers as `answer`. */
  function runningHere(answer: () => Response) {
    const asked: { secret: string | null; path: string }[] = []
    const door = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        asked.push({
          secret: request.headers.get(HERE_SIGN_IN_SECRET_HEADER),
          path: new URL(request.url).pathname,
        })
        return answer()
      },
    })
    cleanups.push(async () => door.stop(true))

    const here: BranchHere = {
      branch: "feature/churn",
      productionApiUrl: "https://api.shop.test",
      apiOrigin: "http://127.0.0.1:4101",
      pid: process.pid,
      signIn: { url: `http://127.0.0.1:${door.port}/sign-in`, secret: "s3cret" },
    }
    return { here: async (name: string) => (name === here.branch ? here : null), asked }
  }

  // `sixb dev --branch` signed one browser in, once, within a minute; its sessions end at 4 h. The
  // supervisor that runs the branch here hands out another link, and production, which runs none
  // of this, is asked nothing. Guard check: drop the `local` case from `runPreview`: the
  // deployed preview opens, on data Ada didn't write.
  test("opens the sixb dev --branch running here with --local, without asking production", async () => {
    const { here, asked } = runningHere(() =>
      Response.json({ url: "http://localhost:4100/auth/branch-handover?code=2" })
    )
    let production = 0

    const text = await printed(() =>
      runPreview({
        name: "feature/churn",
        local: true,
        api: async () => {
          production += 1
          throw new Error("Production has no part in this.")
        },
        open: async () => false,
        here,
      })
    )

    expect(asked).toEqual([{ secret: "s3cret", path: "/sign-in" }])
    expect(production).toBe(0)
    expect(text).toContain("Open this link to sign into feature/churn")
    expect(text).toContain("http://localhost:4100/auth/branch-handover?code=2")
    expect(text).toContain("run 'sixb preview feature/churn --local' again for another")
  })

  // The two run on two copies: `sixb preview` means the one people share, whatever runs here.
  // Guard check: ask `here` whatever `local` says in `runPreview`, as when a branch had one copy.
  test("opens the deployed preview without --local, even while the branch runs here", async () => {
    const { here, asked } = runningHere(() => Response.json({ url: "http://localhost:4100/x" }))
    const { api } = production([
      deployed({
        copies: [
          ...previews(READY),
          copy(ADA, { data: READY, runtime: { userId: "usr_ada", machine: "ada-mbp" } }),
        ],
      }),
    ])

    const text = await printed(() =>
      runPreview({ name: "feature/churn", api: async () => api, open: async () => false, here })
    )

    expect(text).toContain("https://feature-churn.preview.shop.dev/auth/x?code=1")
    expect(text).toContain("run 'sixb preview feature/churn' again for another")
    expect(asked).toEqual([])
  })

  test("says why --local opened nothing: no run here, or one that did not sign you in", async () => {
    const { here } = runningHere(() =>
      Response.json({ error: "no app of the branch serves on this computer yet." }, { status: 503 })
    )
    const local = (name: string) =>
      runPreview({
        name,
        local: true,
        api: async () => production([]).api,
        open: async () => false,
        here,
      }).catch((caught: unknown) => caught)

    expect(((await local("feature/quiet")) as CliError).body).toMatchObject({
      message: "feature/quiet doesn't run on this computer.",
      hint: "Run 'sixb dev --branch feature/quiet' to run it here, or 'sixb preview feature/quiet' to open its preview.",
    })
    expect(String(await local("feature/churn"))).toContain(
      "did not sign you in: no app of the branch serves on this computer yet."
    )
  })
})
