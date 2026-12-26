import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { markBranchHere, updateConfig } from "@sixb/cli"
import { createSixbClient } from "@sixb/client"
import { runDev } from "../src/commands/dev"
import {
  type BranchesApi,
  type BranchListing,
  branchesOf,
  CopyClosedError,
  CopyOpenError,
  type CopyOpened,
  type CopyRun,
  type CopySummary,
  type OpenAnswer,
  ProductionUnansweredError,
} from "../src/lib/branch-api"
import {
  closeCopy,
  keepCopyOpen,
  openCopyWhenMade,
  UNANSWERED_LIMIT_MS,
  waitingText,
} from "../src/lib/branch-copy"
import { BRANCH_HINT, BRANCH_HINT_TIMEOUT_MS, branchHint } from "../src/lib/branch-hint"
import { branchOutput, HELD_OUTPUT_MS, type OutputStream } from "../src/lib/branch-output"
import { parseCliArgs } from "../src/lib/command-line"
import { branchTitle, closedLine, type DevBranchEvent } from "../src/lib/dev-messages"
import {
  assertLoopbackOnly,
  childEnv,
  HERE_TOKEN_MARGIN_MS,
  handOver,
  openDevBranch,
  PRODUCTION_SIGN_IN_ENV,
  signInDoor,
  withoutEnvFiles,
} from "../src/lib/dev-on-branch"
import { errorRemediation } from "../src/lib/errors"

// `sixb dev --branch`'s supervisor side, against a production that answers as the test says: the
// name it acts on, asking for the person's copy and waiting for it, keeping it open and its end,
// closing it, and what reaches the dev process. The real thing runs in `dev-on-branch.e2e.ts`.

const NOW = new Date("2026-11-30T12:00:00.000Z")
const COPY = "feature/churn@1a2b3c4d"
/** The copy's own database login. */
const LOGIN = { user: "sixb_branch_1a2b", password: "drawn-for-it" }
const SUPERVISOR = resolve(import.meta.dir, "../src/lib/dev-supervisor.ts")
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  jest.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type BranchSummary = BranchListing["branches"][number]

/** A branch next to production, whose preview does not run. */
function summary(overrides: Partial<BranchSummary> = {}): BranchSummary {
  return {
    name: "feature/churn",
    wanted: "stopped",
    state: "stopped",
    createdBy: { type: "user", id: "usr_ada" },
    generation: null,
    commit: null,
    error: null,
    remoteError: null,
    notices: [],
    deployment: null,
    remoteCommit: "a".repeat(40),
    previewUrl: "https://feature-churn.preview.shop.dev",
    copies: [],
    claimed: true,
    openedAt: NOW.toISOString(),
    lastSeenAt: NOW.toISOString(),
    ...overrides,
  }
}

/** Ada's copy, as production makes it: a worker took it. */
function copying(data: CopySummary["data"] = { state: "copying", startedAt: NOW.toISOString() }) {
  return {
    name: COPY,
    branch: "feature/churn",
    holder: { kind: "person", userId: "usr_ada" },
    requestedBy: { type: "user", id: "usr_ada" },
    data,
    runtime: null,
    createdAt: NOW.toISOString(),
    lastUsedAt: NOW.toISOString(),
  } satisfies CopySummary
}

const unclaimed = () => copying({ state: "copying", startedAt: null })

/** Production's answer while it makes the copy. */
function waiting(copy: CopySummary = copying(), retryAfterMs = 1): OpenAnswer {
  return { status: "waiting", copy, retryAfterMs }
}

/** Ada's copy, opened on her computer. */
function opened(): CopyOpened {
  return {
    copy: COPY,
    branch: "feature/churn",
    takenAt: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString(),
    login: LOGIN,
    runtime: "run_1",
    keepOpenEveryMs: 20_000,
    person: { id: "usr_ada", email: "ada@shop.test", displayName: "Ada", groupIds: ["developers"] },
  }
}

const open = (): OpenAnswer => ({ status: "open", opened: opened() })

/** A production whose answers the test scripts, recording what it was asked, in order. */
function production(answers: {
  create?: (() => Promise<CopySummary>)[]
  open?: (OpenAnswer | (() => Promise<OpenAnswer>))[]
  keepOpen?: (() => Promise<void>)[]
  close?: () => Promise<void>
  branches?: BranchSummary[]
}) {
  const asked = {
    calls: [] as string[],
    creates: [] as unknown[],
    opens: [] as unknown[],
    keepOpen: 0,
    closed: [] as CopyRun[],
  }
  const api: BranchesApi = {
    apiUrl: "http://127.0.0.1:9",
    list: async () => ({
      branches: answers.branches ?? [],
      unavailable: null,
      sandboxUnavailable: null,
      now: NOW.toISOString(),
    }),
    create: async (name, options) => {
      asked.calls.push("create")
      asked.creates.push({ name, ...options })
      const next = answers.create?.shift()
      return next ? next() : copying()
    },
    open: async (name, options) => {
      asked.calls.push("open")
      asked.opens.push({ name, ...options })
      const next = answers.open?.shift()
      if (!next) throw new Error("No open scripted.")
      return typeof next === "function" ? next() : next
    },
    keepOpen: async () => {
      asked.keepOpen += 1
      await answers.keepOpen?.shift()?.()
    },
    close: async (run) => {
      asked.closed.push(run)
      await answers.close?.()
    },
  }
  return { api, asked }
}

/** Opens Ada's copy on `api`, as `sixb dev --branch` does. */
function openOn(api: BranchesApi, overrides: Partial<Parameters<typeof openCopyWhenMade>[0]> = {}) {
  return openCopyWhenMade({
    api,
    name: "feature/churn",
    machine: "ada-mbp",
    refresh: false,
    signal: new AbortController().signal,
    onProgress: () => {},
    ...overrides,
  })
}

/** Production's API as `answer` says, reached through the client, as the CLI reaches it. */
function served(answer: (request: Request) => Response | Promise<Response>): BranchesApi {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer })
  cleanups.push(async () => server.stop(true))

  const apiUrl = `http://127.0.0.1:${server.port}`
  return branchesOf({
    apiUrl,
    client: createSixbClient({ baseUrl: apiUrl, auth: { kind: "bearer", token: "t" } }),
  })
}

describe("the branch it acts on", () => {
  test("is named after --branch, or the current one with --branch alone", () => {
    const named = parseCliArgs(["dev", "--branch", "feature/churn", "--port", "4000"])
    const alone = parseCliArgs(["dev", "--branch", "--port", "4000"])
    const last = parseCliArgs(["dev", "--port", "4000", "--branch"])
    const equals = parseCliArgs(["dev", "--branch=feature/churn"])
    const refreshed = parseCliArgs(["dev", "--branch", "--refresh"])

    expect(named).toMatchObject({ options: { branch: "feature/churn", port: "4000" } })
    expect(alone).toMatchObject({ options: { branch: true, port: "4000" } })
    expect(last).toMatchObject({ options: { branch: true } })
    expect(equals).toMatchObject({ options: { branch: "feature/churn" } })
    expect(refreshed).toMatchObject({ options: { branch: true, refresh: true } })
  })

  // The desktop window opens the app signed out, and only the supervisor's link signs anyone into
  // a branch: it opened, and every page refused. Guard check: drop the `--desktop` refusal from
  // `assertBranchOptions` (`commands/dev.ts`): the dev starts, opening a copy.
  test("is refused with --desktop, whose window can't sign into it", async () => {
    const error = await runDev({
      entry: join(tmpdir(), "no-project", "sixb.config.ts"),
      branch: "feature/churn",
      desktop: true,
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("--desktop doesn't open a branch")
    expect(errorRemediation(error)).toContain("without --desktop")
    expect(errorRemediation(error)).toContain("`sixb preview --local` signs in another")
  })

  // Guard check: drop the `--refresh` refusal from `assertBranchOptions` (`commands/dev.ts`): the
  // flag is ignored, and plain `sixb dev` starts on local data that nothing refreshed.
  test("is needed by --refresh, which plain sixb dev has nothing to do with", async () => {
    const error = await runDev({
      entry: join(tmpdir(), "no-project", "sixb.config.ts"),
      refresh: true,
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("--refresh takes a new copy of production for a branch")
    expect(errorRemediation(error)).toBe("Run `sixb dev --branch --refresh`.")
  })
})

describe("opening your copy", () => {
  test("waits while production makes it, saying where it is, then opens it", async () => {
    const { api, asked } = production({ open: [waiting(unclaimed()), waiting(), open()] })
    const seen: CopySummary["data"][] = []

    const mine = await openOn(api, { onProgress: ({ copy }) => seen.push(copy.data) })

    expect(mine).toEqual(opened())
    expect(asked.opens).toHaveLength(3)
    expect(seen).toEqual([unclaimed().data, copying().data])
  })

  // `sixb dev --branch` asks for the copy it runs on, and again for one that failed: the opens that
  // follow only wait. Guard checks, in `openCopyWhenMade`: drop the `create` (the first open finds
  // no copy); or call it outside `asked` (one blip ends `sixb dev`).
  test("asks for the copy before its first open, again when production didn't answer", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api, asked } = production({
      create: [
        async () => {
          throw new ProductionUnansweredError("copy its data", "fetch failed")
        },
      ],
      open: [waiting(), open()],
    })
    const unanswered: string[] = []

    const opening = openOn(api, { onUnanswered: (error) => unanswered.push(error.message) })
    await flush()
    jest.advanceTimersByTime(3_000)
    await flush()
    jest.advanceTimersByTime(1)

    expect((await opening).copy).toBe(COPY)
    expect(asked.calls).toEqual(["create", "create", "open", "open"])
    expect(unanswered).toEqual([
      "[SixbCLI] Production did not answer as it tried to copy its data (fetch failed).",
    ])
    expect(asked.opens[0]).toEqual({ name: "feature/churn", machine: "ada-mbp" })
  })

  // A copy is asked for once, with `refresh` only when the developer said so. Guard checks: send
  // `refresh: false` from `openCopyWhenMade`, or drop it from the body in `branchesOf`
  // (`branch-api.ts`): `--refresh` opens the copy as it was.
  test("takes a new one with --refresh only", async () => {
    const bodies: unknown[] = []
    const api = served(async (request) => {
      const body = await request.json()
      if (new URL(request.url).pathname === "/api/branches/copies") {
        bodies.push(body)
        return Response.json(copying(), { status: 202 })
      }
      return Response.json(open())
    })

    await openOn(api)
    await openOn(api, { refresh: true })

    expect(bodies).toEqual([{ name: "feature/churn" }, { name: "feature/churn", refresh: true }])
  })

  // A failed copy stays failed until someone asks again. Guard check: drop `stuckReason` from
  // `openCopyWhenMade`: it asks again, past what production answers.
  test("stops on a copy that failed, saying why", async () => {
    const failed = copying({
      state: "failed",
      error: "[Sixb] The copy ran out of room on production's database.",
    })
    const { api, asked } = production({ open: [waiting(), waiting(failed)] })

    const error = await openOn(api).catch((caught: unknown) => caught)

    expect((error as Error).message).toBe(
      "[SixbCLI] Production could not copy its data for 'feature/churn': The copy ran out of room on production's database."
    )
    expect(errorRemediation(error)).toBe("Run this again to try once more.")
    expect(asked.calls).toEqual(["create", "open", "open"])
  })

  // Guard check: drop the `deleting` case from `stuckReason`: `sixb dev` waits on a copy nobody
  // makes any more.
  test("stops on a copy someone deleted as it was made", async () => {
    const { api } = production({ open: [waiting(copying({ state: "deleting", error: null }))] })

    const error = await openOn(api).catch((caught: unknown) => caught)

    expect((error as Error).message).toBe(
      "[SixbCLI] The copy for 'feature/churn' was deleted as it was made."
    )
    expect(errorRemediation(error)).toBe("Run this again to get another.")
  })

  // Guard check: rethrow `ProductionUnansweredError` in `openCopyWhenMade`: one blip during a copy
  // of minutes ends `sixb dev`.
  test("asks again when production did not answer, and says so", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api } = production({
      open: [
        async () => {
          throw new ProductionUnansweredError("open your copy", "fetch failed")
        },
        open(),
      ],
    })
    const unanswered: string[] = []

    const opening = openOn(api, { onUnanswered: (error) => unanswered.push(error.message) })
    await flush()
    jest.advanceTimersByTime(3_000)

    expect((await opening).copy).toBe(COPY)
    expect(unanswered).toEqual([
      "[SixbCLI] Production did not answer as it tried to open your copy (fetch failed).",
    ])
  })

  // Guard check: drop the limit from `asked` (`openWhenMade`): a deploy whose CI names a wrong
  // address runs until CI kills it, without a word of why.
  test("gives up on a production that never answers, and says why", async () => {
    jest.useFakeTimers({ now: NOW })
    const silent = async () => {
      throw new ProductionUnansweredError("copy its data", "certificate has expired")
    }
    const { api } = production({ create: Array.from({ length: 100 }, () => silent), open: [] })

    const opening = openOn(api).catch((caught: unknown) => caught)
    for (let waited = 0; waited <= UNANSWERED_LIMIT_MS; waited += 3_000) {
      await flush()
      jest.advanceTimersByTime(3_000)
    }

    expect(String(await opening)).toContain("certificate has expired")
  })

  test("stops waiting at once when sixb dev stops", async () => {
    const { api } = production({ open: [waiting(copying(), 60_000)] })
    const stopped = new AbortController()

    const opening = openOn(api, { signal: stopped.signal, onProgress: () => stopped.abort() })

    expect(await opening.catch((caught: unknown) => (caught as Error).name)).toBe("AbortError")
  })

  // Nothing makes a copy until a branch worker takes it: production without one would read as a
  // copy that never ends. A worker takes one within seconds, so only a wait past a minute is said,
  // with what to check. Guard checks: drop the unclaimed case from `waitingFor`
  // (`lib/branch-copy.ts`): the wait never names the worker; drop its minute: every new copy
  // starts by naming it.
  test("names production's branch worker once it hasn't taken the copy for a minute", () => {
    expect(waitingText({ copy: unclaimed(), elapsedMs: 3_000 })).toBe("Copying production's data…")
    expect(waitingText({ copy: copying(), elapsedMs: 70_000 })).toBe(
      "Copying production's data… 70 s"
    )
    expect(waitingText({ copy: unclaimed(), elapsedMs: 70_000 })).toBe(
      "Waiting for production's branch worker… 70 s Check that 'sixb serve worker branches' runs next to production."
    )
  })
})

describe("production's refusals", () => {
  // Ada left `sixb dev --branch` running on another of her computers: her copy is hers alone, so
  // she stops it there, and nothing takes it from under her. Guard checks: drop the
  // `branch.copy_open` case from `answer` (`branch-api.ts`), or the time's replacement from
  // `opened`: she reads an ISO time, and no way out.
  test("name the machine a copy is open on, since when, and what to do", async () => {
    const since = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const api = served(() =>
      Response.json(
        {
          error: `[Sixb] Ada runs 'feature/churn' on ada-studio since ${since}. Stop it there first. One that crashed lets go within a minute.`,
          code: "branch.copy_open",
        },
        { status: 409 }
      )
    )

    // An open and a refresh are both refused.
    for (const asked of [
      api.open("feature/churn", { machine: "ada-mbp" }),
      api.create("feature/churn", { refresh: true }),
    ]) {
      const error = await asked.catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(CopyOpenError)
      expect((error as Error).message).toBe(
        "[SixbCLI] Ada runs 'feature/churn' on ada-studio, started 2 h ago. One that crashed lets go within a minute."
      )
      expect(errorRemediation(error)).toBe("Stop `sixb dev --branch` there, then run this again.")
    }
  })

  // Only these end a run: production closed the copy, or no longer lets its person have one. Guard
  // check: read `error` off the client's own error in `refusalOf` instead of its body: the reason
  // comes out empty. Or drop the 401 and 403 cases from `keepOpenRefusal`: the run goes on with a
  // copy production deletes.
  test("end the run once the copy is closed, or its person signed out or lost the right", async () => {
    const refusals = [
      Response.json(
        {
          error:
            "[Sixb] This runtime no longer runs on its copy of production: it was refreshed from production.",
          code: "branch.copy_closed",
        },
        { status: 409 }
      ),
      Response.json({ error: "Unauthorized" }, { status: 401 }),
      Response.json({ error: "Forbidden" }, { status: 403 }),
    ]
    const api = served(() => refusals.shift() ?? new Response(null, { status: 500 }))
    const keepOpen = () => api.keepOpen(opened()).catch((caught: unknown) => caught)

    const errors = [await keepOpen(), await keepOpen(), await keepOpen()]

    for (const error of errors) expect(error).toBeInstanceOf(CopyClosedError)
    expect(errors.map((error) => [(error as Error).message, errorRemediation(error)])).toEqual([
      [
        "[SixbCLI] This runtime no longer runs on its copy of production: it was refreshed from production.",
        "Run `sixb dev --branch feature/churn` again to go on.",
      ],
      [
        "[SixbCLI] Production no longer knows your sign-in.",
        "Run `sixb login <production api url>`, then `sixb dev --branch feature/churn` again.",
      ],
      [
        "[SixbCLI] You may no longer manage branches: production deletes your copy.",
        "Ask someone who manages the project's code to grant you that.",
      ],
    ])

    // An answer that decides nothing about the copy does not.
    expect(await keepOpen()).not.toBeInstanceOf(CopyClosedError)
  })

  // Production refuses a service account's token, or one narrower than its person, with 403 as it
  // refuses a missing grant, and says which. Guard check: drop the first 403 case from
  // `apiFailure` (`branch-api.ts`): every refusal reads as a missing grant.
  test("say production's reason for refusing who asks, and a missing grant as the grant", async () => {
    const reasons = [
      "[Sixb] A person manages branches, not a service account: sign in as one.",
      "[Sixb] Principal 'usr_ada' is not allowed to manage the project's source.",
    ]
    const api = served(() => Response.json({ error: reasons.shift() }, { status: 403 }))

    const person = await api.list().catch((caught: unknown) => caught)
    const grant = await api.list().catch((caught: unknown) => caught)

    expect((person as Error).message).toBe(
      "[SixbCLI] A person manages branches, not a service account: sign in as one."
    )
    expect((grant as Error).message).toContain("You may not manage branches in production")
  })
})

describe("keeping the copy open", () => {
  const offline = async (): Promise<void> => {
    throw new ProductionUnansweredError("keep your copy open", "fetch failed")
  }

  // Guard check: in `keepCopyOpen`, set the next turn only once: production takes this run for gone
  // after a minute of `sixb dev`.
  test("tells production every keepOpenEveryMs, and nothing more once stopped", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api, asked } = production({})
    const kept = keepCopyOpen({ api, opened: opened() })

    jest.advanceTimersByTime(19_999)
    expect(asked.keepOpen).toBe(0)
    jest.advanceTimersByTime(1)
    await flush()
    expect(asked.keepOpen).toBe(1)
    for (let turn = 2; turn <= 5; turn += 1) {
      jest.advanceTimersByTime(20_000)
      await flush()
      expect(asked.keepOpen).toBe(turn)
    }

    kept.stop()
    jest.advanceTimersByTime(60_000)
    await flush()
    expect(asked.keepOpen).toBe(5)
  })

  // Guard check: answer `confirm` from the word under way, or from the last one: a copy closed
  // right after a word reads as still open.
  test("is confirmed by a word sent after the call, one a second at most", async () => {
    jest.useFakeTimers({ now: NOW })
    const underway = Promise.withResolvers<void>()
    const { api, asked } = production({
      keepOpen: [async () => {}, async () => {}, () => underway.promise],
    })
    const kept = keepCopyOpen({ api, opened: opened() })

    expect(await kept.confirm()).toBe(true)
    expect(asked.keepOpen).toBe(1)

    // A second confirm within the second waits for its turn, then asks.
    let again: boolean | undefined
    void kept.confirm().then((open) => {
      again = open
    })
    jest.advanceTimersByTime(999)
    await flush()
    expect(asked.keepOpen).toBe(1)
    jest.advanceTimersByTime(1)
    await flush()
    expect(asked.keepOpen).toBe(2)
    expect(again).toBe(true)

    // The clock's word under way doesn't count: it may have left before the copy closed.
    jest.advanceTimersByTime(20_000)
    expect(asked.keepOpen).toBe(3)
    const confirmed = kept.confirm()
    underway.resolve()
    expect(await confirmed).toBe(true)
    expect(asked.keepOpen).toBe(4)
    kept.stop()
  })

  // Guard check: let `confirm` share a confirmation whose word already left: the errors of a copy
  // that closed read as the project's own.
  test("is confirmed by its own word once the last one left", async () => {
    jest.useFakeTimers({ now: NOW })
    const sent = Promise.withResolvers<void>()
    const { api, asked } = production({ keepOpen: [() => sent.promise] })
    const kept = keepCopyOpen({ api, opened: opened() })

    const first = kept.confirm()
    await flush()
    expect(asked.keepOpen).toBe(1)

    // The copy may have closed meanwhile: this one asks again, past the gap.
    const second = kept.confirm()
    sent.resolve()
    expect(await first).toBe(true)
    jest.advanceTimersByTime(1_000)
    await flush()
    expect(asked.keepOpen).toBe(2)
    expect(await second).toBe(true)
    kept.stop()
  })

  // Guard check: report every unanswered word in `ask`: an offline production says so at each error
  // the dev process writes.
  test("says nothing of a confirmation production didn't answer", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api } = production({ keepOpen: [offline, offline] })
    const retries: unknown[] = []
    const kept = keepCopyOpen({ api, opened: opened(), onRetry: (e) => retries.push(e) })

    expect(await kept.confirm()).toBe(true)
    expect(retries).toHaveLength(0)

    jest.advanceTimersByTime(20_000)
    await flush()
    expect(retries).toHaveLength(1)
    kept.stop()
  })

  // Guard check: treat a refusal as a word production didn't answer in `ask`: `sixb dev` runs on
  // beside whoever opened the copy since.
  test("ends once production closed the copy, and is confirmed no more", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api, asked } = production({
      keepOpen: [
        async () => {
          throw new CopyClosedError(
            "[Sixb] This runtime no longer runs on its copy of production: it was deleted.",
            { branch: "feature/churn" }
          )
        },
      ],
    })
    const kept = keepCopyOpen({ api, opened: opened() })

    jest.advanceTimersByTime(20_000)
    const closed = await kept.closed

    expect(closed.message).toBe(
      "[SixbCLI] This runtime no longer runs on its copy of production: it was deleted."
    )
    expect(closed.remediation).toBe("Run `sixb dev --branch feature/churn` again to go on.")

    const confirmed = kept.confirm()
    jest.advanceTimersByTime(60_000)
    expect(await confirmed).toBe(false)
    expect(asked.keepOpen).toBe(1)
  })

  // The copy is the developer's own: nobody waits for it, so a computer that slept or lost its
  // network goes on with it. Guard check: in `keepCopyOpen`, end after a minute without an answer,
  // as when a branch had one copy: a lunch offline stops `sixb dev`.
  test("goes on for as long as production doesn't answer, then with the copy it had", async () => {
    jest.useFakeTimers({ now: NOW })
    const answered: string[] = []
    const { api, asked } = production({
      keepOpen: [
        ...Array.from({ length: 180 }, () => offline),
        async () => void answered.push("open"),
      ],
    })
    let closed = false
    const retries: unknown[] = []
    const kept = keepCopyOpen({ api, opened: opened(), onRetry: (e) => retries.push(e) })
    void kept.closed.then(() => {
      closed = true
    })

    // An hour offline, a word every 20 s, then production is back.
    for (let turn = 0; turn < 181; turn += 1) {
      jest.advanceTimersByTime(20_000)
      await flush()
    }

    expect(retries).toHaveLength(180)
    expect(asked.keepOpen).toBe(181)
    expect(answered).toEqual(["open"])
    expect(closed).toBe(false)
    kept.stop()
  })

  // Guard check: let `closeCopy` throw: ctrl+c ends in a stack trace whenever production is away.
  test("is closed on exit, and a close that fails is said, never thrown", async () => {
    const { api, asked } = production({
      close: async () => {
        throw new Error("fetch failed")
      },
    })
    const said: string[] = []

    await closeCopy(api, opened(), (message) => said.push(message))

    expect(asked.closed).toEqual([{ copy: COPY, runtime: "run_1", branch: "feature/churn" }])
    expect(said).toEqual([
      "Couldn't tell production this run of 'feature/churn' ended (fetch failed): it notices within a minute.",
    ])
  })
})

describe("what the dev process writes", () => {
  /** A gate whose production answers when the test says. */
  function gate() {
    const shown: string[] = []
    const asked: ((held: boolean) => void)[] = []
    const output = branchOutput({
      confirm: () => new Promise<boolean>((resolve) => asked.push(resolve)),
      show: (text: string, stream: OutputStream) => shown.push(`${stream}: ${text}`),
    })
    return { output, shown, asked }
  }

  // Guard check: show every line at once in `branchOutput.write`: the stack traces
  // of a copy that closed reach the screen before the supervisor's sentence.
  test("drops its errors, and all after, once production says the copy closed", async () => {
    const { output, shown, asked } = gate()

    output.write("Ready", "stdout")
    output.write("[Sixb] Unhandled maintenance.pass.failed: CONNECTION_CLOSED", "stderr")
    output.write("    at closed (connection.js:453:57)", "stderr")
    output.write("Shutting down", "stdout")
    output.report(() => shown.push("Dev process exited (1)."))
    for (const answer of asked) answer(false)
    await flush()
    output.write("[Sixb] Could not read the event log", "stderr")

    expect(shown).toEqual(["stdout: Ready"])
  })

  test("shows its errors, in order, once production says the copy is still open", async () => {
    const { output, shown, asked } = gate()

    output.write("TypeError: x is undefined", "stderr")
    output.write("    at handler (actions/ship.ts:4:2)", "stderr")
    output.write("Saved", "stdout")
    expect(shown).toEqual([])

    for (const answer of asked) answer(true)
    await flush()
    output.write("Restarting", "stdout")

    expect(shown).toEqual([
      "stderr: TypeError: x is undefined",
      "stderr:     at handler (actions/ship.ts:4:2)",
      "stdout: Saved",
      "stdout: Restarting",
    ])
  })

  // Guard check: release on any answer in `ask`, not the latest: an answer to a confirmation that
  // left before the copy closed shows the errors of its closing.
  test("waits for the answer to its latest error, which may say the branch went", async () => {
    const { output, shown, asked } = gate()

    output.write("TypeError: x is undefined", "stderr")
    output.write("[Sixb] Unhandled maintenance.pass.failed: CONNECTION_CLOSED", "stderr")
    asked[0]?.(true)
    await flush()
    expect(shown).toEqual([])

    asked[1]?.(false)
    await flush()
    expect(shown).toEqual([])
  })

  // Guard check: drop the timer from `hold`: an unreachable production keeps every error hidden.
  test("shows its errors after 3 s when production doesn't answer", async () => {
    jest.useFakeTimers({ now: NOW })
    const { output, shown } = gate()

    output.write("TypeError: x is undefined", "stderr")
    jest.advanceTimersByTime(HELD_OUTPUT_MS - 1)
    await flush()
    expect(shown).toEqual([])

    jest.advanceTimersByTime(1)
    await flush()
    expect(shown).toEqual(["stderr: TypeError: x is undefined"])
  })
})

describe("the hint on plain sixb dev", () => {
  /** A checkout on `feature/churn`, and a CLI config signed in or not. */
  async function checkout(profile: "signed-in" | "signed-out" | "none") {
    const root = await mkdtemp(join(tmpdir(), "sixb-branch-hint-"))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const git = (...args: string[]) =>
      Bun.$`git -c user.email=t@sixb.test -c user.name=t ${args}`.cwd(root).quiet()
    await git("init", "--quiet", "--initial-branch=feature/churn")
    await git("commit", "--quiet", "--allow-empty", "-m", "first")

    const env = { XDG_CONFIG_HOME: join(root, "config") }
    if (profile !== "none") {
      const signIn = profile === "signed-in" ? { token: "sixb_pat_ada" } : {}
      await updateConfig(
        () => ({
          version: 1,
          currentProfile: "shop",
          profiles: { shop: { apiUrl: "https://api.shop.dev", projectId: "shop", ...signIn } },
        }),
        { env }
      )
    }
    return { root, env }
  }

  // A branch nobody runs keeps its data: `sixb dev --branch` runs on it all the same. Guard
  // check: require `wanted === "running"` in `hostedHere` (`lib/branch-hint.ts`), as it did
  // when a branch was its sandbox.
  test("is said when the current git branch is a branch next to production, running or not", async () => {
    const { root, env } = await checkout("signed-in")

    for (const wanted of ["running", "stopped"] as const) {
      const { api } = production({ branches: [summary({ wanted })] })
      expect(await branchHint({ root, env, api: async () => api })).toBe(BRANCH_HINT)
    }
    expect(BRANCH_HINT).toBe(
      "This git branch is next to production too: sixb dev --branch runs your code on a copy of its data, yours alone."
    )
  })

  // Guard check: drop the `wanted !== "deleted"` filter from `hostedHere`: a branch being deleted
  // is offered.
  test("says nothing when production has no such branch, or deletes it", async () => {
    const { root, env } = await checkout("signed-in")
    const { api } = production({
      branches: [summary({ name: "feature/invoices" }), summary({ wanted: "deleted" })],
    })

    expect(await branchHint({ root, env, api: async () => api })).toBeNull()
  })

  // Guard check: drop `signedInWithProfile` from `branchHint`: every `sixb dev` asks production,
  // signed in or not.
  test("asks nothing of production without a sign-in, or with an address from the environment", async () => {
    let asked = 0
    const api = async () => {
      asked += 1
      return production({ branches: [summary()] }).api
    }

    for (const profile of ["none", "signed-out"] as const) {
      const { root, env } = await checkout(profile)
      expect(await branchHint({ root, env, api })).toBeNull()
    }
    const { root, env } = await checkout("signed-in")
    expect(
      await branchHint({ root, env: { ...env, SIXB_API_URL: "http://localhost:3001" }, api })
    ).toBeNull()

    expect(asked).toBe(0)
  })

  // Guard check: drop the timeout's race from `branchHint`: a production that never answers its
  // sign-in, which takes no signal, leaves the hint pending for good.
  test("lets the hint go after 1.5 s, and on any failure", async () => {
    const { root, env } = await checkout("signed-in")
    jest.useFakeTimers({ now: NOW })
    let signingIn = false
    const hanging = () => {
      signingIn = true
      return new Promise<BranchesApi>(() => {})
    }

    let hint: string | null | undefined
    void branchHint({ root, env, api: hanging }).then((text) => {
      hint = text
    })
    await until(() => signingIn)
    jest.advanceTimersByTime(BRANCH_HINT_TIMEOUT_MS - 1)
    await flush()
    expect(hint).toBeUndefined()

    jest.advanceTimersByTime(1)
    await flush()
    expect(hint).toBeNull()

    jest.useRealTimers()
    const failing = async (): Promise<BranchesApi> => {
      throw new Error("[SixbCLI] Production did not answer.")
    }
    expect(await branchHint({ root, env, api: failing })).toBeNull()
  })
})

describe("what reaches the dev process", () => {
  // Guard check: drop the undefined variables from `childEnv`: a dev process signs in to
  // production as the developer with SIXB_PROFILE or SIXB_API_TOKEN. Spread `values` last: a
  // value named SIXB_BRANCH, SIXB_BRANCH_COPY or NODE_ENV in the project's source changes what the
  // branch runs as, and on whose data. Drop the copy's name: core refuses the branch.
  test("production's values, the branch, its copy with its login and key, never production's sign-in", () => {
    const env = childEnv(
      opened(),
      {
        DATABASE_URL: "postgres://shop@10.0.0.7:5432/shop",
        STRIPE_KEY: "sk_live_shop",
        NODE_ENV: "staging",
        SIXB_BRANCH: "main",
        SIXB_BRANCH_COPY: "main@00000000",
        SIXB_BRANCH_USER: "postgres",
        SIXB_BRANCH_KEY: "production's own",
        SIXB_API_TOKEN: "sixb_live_token",
      },
      "k".repeat(43)
    )

    expect(env).toMatchObject({
      DATABASE_URL: "postgres://shop@10.0.0.7:5432/shop",
      STRIPE_KEY: "sk_live_shop",
      SIXB_BRANCH: "feature/churn",
      SIXB_BRANCH_COPY: COPY,
      SIXB_BRANCH_USER: LOGIN.user,
      SIXB_BRANCH_PASSWORD: LOGIN.password,
      NODE_ENV: "production",
      SIXB_BRANCH_KEY: "k".repeat(43),
      SIXB_BRANCH_COPIED_AT: opened().takenAt,
    })
    expect(env).not.toHaveProperty("SIXB_BRANCH_PERSON")
    for (const variable of ["SIXB_API_URL", "SIXB_API_TOKEN", "SIXB_TOKEN", "SIXB_PROFILE"]) {
      expect(PRODUCTION_SIGN_IN_ENV).toContain(variable as never)
      expect(env).toHaveProperty(variable, undefined)
    }
  })

  // Left out, not unset: what the developer set of these reaches the dev process. Guard check: spread
  // `values` whole in `childEnv`: a project that names production's address in its values has every
  // `sixb dev --branch` refused, for serving beyond this computer.
  test("none of where production is served", () => {
    const env = childEnv(
      opened(),
      {
        SIXB_PUBLIC_ORIGIN: "https://shop.example.com",
        SIXB_ALLOWED_ORIGINS: "https://partner.example.com",
        SIXB_SHARE_PUBLIC_ORIGIN: undefined,
        SIXB_APP_FRAME_ORIGINS: "https://maps.example.com",
      },
      "k".repeat(43)
    )

    for (const name of ["SIXB_PUBLIC_ORIGIN", "SIXB_ALLOWED_ORIGINS", "SIXB_SHARE_PUBLIC_ORIGIN"]) {
      expect(env).not.toHaveProperty(name)
    }
    expect(env.SIXB_APP_FRAME_ORIGINS).toBe("https://maps.example.com")
  })

  // A file named on the command line, or in BUN_OPTIONS, wins over --no-env-file. Guard check: return
  // `options` as they are from `withoutEnvFiles`.
  test("none of the .env files Bun was told to read", () => {
    expect(
      withoutEnvFiles(["--smol", "--env-file=.env.work", "--env-file", ".env.mine", "--hot"])
    ).toEqual(["--smol", "--hot"])
  })

  // The supervisor plays production's part in the handover: the dev process lets in only who it
  // asks for, with its key. Guard check: send no key header from `handOver`
  // (`lib/dev-on-branch.ts`): the branch refuses, and nobody is signed in.
  test("signs the person whose copy it is in through the dev process's handover, with its key", async () => {
    const asked: { key: string | null; person: unknown }[] = []
    const key = "k".repeat(43)
    const branch = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        asked.push({
          key: request.headers.get("x-sixb-branch-key"),
          person: await request.json(),
        })
        return key === null || request.headers.get("x-sixb-branch-key") === key
          ? Response.json({ code: "one-time", expiresAt: NOW.toISOString() })
          : Response.json({ error: "Only production prepares a session here." }, { status: 401 })
      },
    })
    const apiOrigin = `http://127.0.0.1:${branch.port}`

    try {
      const link = await handOver({ apiOrigin, key, person: opened().person })
      expect(link).toBe(`${apiOrigin}/auth/branch-handover?code=one-time`)
      expect(asked).toEqual([{ key, person: opened().person }])

      const refused = await handOver({ apiOrigin, key: "x", person: opened().person }).catch(
        (error: unknown) => error
      )
      expect(String(refused)).toContain("The branch did not let you in: Only production")
    } finally {
      branch.stop(true)
    }
  })

  // Guard check: open the copy before reading the values in `openDevBranch`: production makes one
  // the branch then can't run on.
  test("is refused before any copy when the project has no source to read them from", async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-dev-branch-"))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { api, asked } = production({ open: [open()] })

    const error = await openDevBranch({
      root,
      options: {},
      branch: "feature/churn",
      refresh: false,
      signal: new AbortController().signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("sixb.env.ts names none")
    expect(errorRemediation(error)).toContain("source: doppler(")
    expect(asked.calls).toEqual([])
  })

  // Guard check: drop `assertLoopbackOnly` from `openDevBranch`: the branch opens and serves
  // production's data over plain http on every interface.
  test("is refused before any copy when it would listen beyond this computer", async () => {
    const { api, asked } = production({ open: [open()] })

    for (const options of [
      { host: "0.0.0.0" },
      { host: "192.168.1.20" },
      { publicOrigin: "https://dev.shop.dev" },
    ]) {
      expect(() => assertLoopbackOnly(options)).toThrow("A branch runs on this computer only")
    }
    expect(() => assertLoopbackOnly({ host: "localhost" })).not.toThrow()

    const error = await openDevBranch({
      root: process.cwd(),
      options: { host: "0.0.0.0" },
      branch: "feature/churn",
      refresh: false,
      signal: new AbortController().signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      values: async () => ({ values: {}, absent: [] }),
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("0.0.0.0 would let others reach it")
    expect(asked.calls).toEqual([])
  })

  // Guard check: drop the `close()` in `openDevBranch`'s catch: a `sixb dev` stopped as production
  // opened its copy leaves it open, and the next refresh of it is refused for a minute.
  test("closes the copy when stopped as production opens it", async () => {
    const stopped = new AbortController()
    const { api, asked } = production({
      open: [
        async () => {
          stopped.abort()
          return open()
        },
      ],
    })

    const error = await openDevBranch({
      root: process.cwd(),
      options: {},
      branch: "feature/churn",
      refresh: false,
      signal: stopped.signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      values: async () => ({ values: {}, absent: [] }),
    }).catch((caught: unknown) => caught)

    expect((error as Error).name).toBe("AbortError")
    expect(asked.closed).toEqual([{ copy: COPY, runtime: "run_1", branch: "feature/churn" }])
  })
})

describe("a session on the copy", () => {
  /** `sixb dev --branch` on `api`, as the supervisor opens it, with what it reports and warns. */
  async function session(
    api: BranchesApi,
    overrides: { refresh?: boolean; absent?: readonly string[] } = {}
  ) {
    await isolatedConfig()
    const events: DevBranchEvent[] = []
    const warnings: string[] = []

    const held = await openDevBranch({
      root: process.cwd(),
      options: {},
      branch: "feature/churn",
      refresh: false,
      signal: new AbortController().signal,
      report: (event) => events.push(event),
      warn: (text) => warnings.push(text),
      api: async () => api,
      values: async () => ({
        values: { DATABASE_URL: "postgres://db.shop.test/shop" },
        absent: overrides.absent ?? [],
      }),
      ...overrides,
    })
    return { held, events, warnings }
  }

  // Guard checks, in `openDevBranch`: drop `refresh` from what it asks (the old copy opens); or
  // drop `closeCopy` from `close` (production shows the run for a minute more, and refuses a
  // refresh meanwhile).
  test("says what it waits for, runs on the copy it opened, and closes it once", async () => {
    const { api, asked } = production({ open: [waiting(), open()] })
    const { held, events, warnings } = await session(api, { refresh: true })

    expect(asked.creates).toEqual([{ name: "feature/churn", refresh: true }])
    expect(events).toEqual([
      { kind: "waiting", text: "Reading production's values…" },
      { kind: "waiting", text: "Opening your copy of feature/churn…" },
      { kind: "waiting", text: "Copying production's data…" },
      { kind: "opened", view: { name: "feature/churn", takenAt: opened().takenAt } },
    ])
    expect(held.env).toMatchObject({
      DATABASE_URL: "postgres://db.shop.test/shop",
      SIXB_BRANCH: "feature/churn",
      SIXB_BRANCH_COPY: COPY,
      SIXB_BRANCH_USER: LOGIN.user,
      SIXB_BRANCH_PASSWORD: LOGIN.password,
    })
    expect(await hereFile()).toMatchObject({ branch: "feature/churn" })

    await held.close()

    expect(asked.closed).toEqual([{ copy: COPY, runtime: "run_1", branch: "feature/churn" }])
    expect(warnings).toEqual([])
    // `sixb use` sends the branch's commands to its preview again.
    expect(await hereFile()).toBeNull()
  })

  // Guard check: drop `assertNotRunningHere` from `openDevBranch`: production gives the copy to the
  // second run, and the first stops at its next word.
  test("is refused while this computer runs the branch already, until that one stops", async () => {
    const { api, asked } = production({ open: [open(), open()] })
    const { held } = await session(api)

    const again = () => openAgain(api)
    const refused = await again().catch((caught: unknown) => caught)
    expect(String(refused)).toContain(`runs feature/churn already (pid ${process.pid})`)
    expect(errorRemediation(refused)).toContain("sixb preview --local")
    expect(asked.calls.filter((call) => call === "open")).toHaveLength(1)

    await held.close()
    await (await again()).close()
  })

  // What a crash leaves names a process that may be another's by now. Guard check: answer the pid
  // without asking its sign-in, in `branchRunnerHere` (`@sixb/cli`).
  test("runs again after a crash, whatever took its process number since", async () => {
    await isolatedConfig()
    const { api } = production({ open: [open()] })
    await markBranchHere({
      productionApiUrl: api.apiUrl,
      branch: "feature/churn",
      apiOrigin: "http://localhost:3000",
      signIn: { url: `http://127.0.0.1:${await freePort()}/sign-in`, secret: "gone" },
    })

    await (await openAgain(api)).close()
  })

  // Guard check: drop `absentOnBranch` from `openDevBranch`: a feature that needs the key fails, and
  // nothing said why.
  test("names what production has no value for, and opens all the same", async () => {
    const { api } = production({ open: [open()] })
    const { held, warnings } = await session(api, { absent: ["MAPS_KEY"] })

    expect(warnings).toEqual([expect.stringContaining("Production has no value for MAPS_KEY:")])
    await held.close()
  })

  // Guard check: settle `ended` without the remediation in `openDevBranch`: the developer reads
  // that the copy closed, and not how to go on.
  test("ends, saying why and how to go on, once production refuses to keep it open", async () => {
    const { api } = production({
      open: [open()],
      keepOpen: [
        async () => {
          throw new CopyClosedError(
            "[Sixb] This runtime no longer runs on its copy of production: ada-studio opened it since.",
            { branch: "feature/churn" }
          )
        },
      ],
    })
    const { held } = await session(api)
    cleanups.push(() => held.close())

    expect(await held.confirm()).toBe(false)
    expect(await held.ended).toEqual({
      message:
        "[SixbCLI] This runtime no longer runs on its copy of production: ada-studio opened it since.",
      remediation: "Run `sixb dev --branch feature/churn` again to go on.",
    })
  })

  // Guard check: drop `onRetry` from `openDevBranch`: a computer offline for an hour says nothing.
  test("says when production doesn't hear it, and that a close went unheard", async () => {
    const unheard = async () => {
      throw new Error("fetch failed")
    }
    const { api } = production({ open: [open()], keepOpen: [unheard], close: unheard })
    jest.useFakeTimers({ now: NOW })
    const { held, warnings } = await session(api)

    jest.advanceTimersByTime(20_000)
    await flush()
    await held.close()

    expect(warnings).toEqual([
      "Couldn't tell production this run goes on, trying again: fetch failed",
      "Couldn't tell production this run of 'feature/churn' ended (fetch failed): it notices within a minute.",
    ])
  })
})

describe("signing in again while this computer runs the branch", () => {
  /**
   * A dev process's API, as its handover answers the supervisor: a code for whoever its key
   * vouches for, and a branch CLI token for 4 hours from a code. `traded` settles at each trade.
   */
  function devApi(key: string | null) {
    const asked = { prepared: [] as (string | null)[], tokens: 0 }
    let onTrade = () => {}
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname === "/api/branch-handover/token") {
          asked.tokens += 1
          onTrade()
          return Response.json({
            token: `t${asked.tokens}`,
            expiresAt: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
          })
        }
        asked.prepared.push(request.headers.get("x-sixb-branch-key"))
        return key === null || request.headers.get("x-sixb-branch-key") === key
          ? Response.json({ code: "one-time", expiresAt: NOW.toISOString() })
          : Response.json({ error: "Only production prepares a session here." }, { status: 401 })
      },
    })
    cleanups.push(async () => server.stop(true))
    const traded = () =>
      new Promise<void>((resolve) => {
        onTrade = resolve
      })
    return { port: server.port, origin: `http://127.0.0.1:${server.port}`, asked, traded }
  }

  // The link `sixb dev --branch` opened signs one browser in, once, within a minute: `sixb
  // preview` asks the supervisor for another, with the secret only its person reads. Guard
  // check: drop the `sameSecret` refusal from `signInDoor` (`lib/dev-on-branch.ts`): a page or a
  // process that finds its port signs a browser in as the developer.
  test("hands out a link that signs a browser in, to whoever holds its secret", async () => {
    const key = "k".repeat(43)
    const dev = devApi(key)
    const door = signInDoor({ key, person: opened().person })
    cleanups.push(async () => door.stop())
    const ask = (secret: string | null) =>
      fetch(door.signIn.url, {
        method: "POST",
        headers: secret === null ? {} : { "x-sixb-here-secret": secret },
      })

    expect((await ask(null)).status).toBe(401)
    expect((await ask("x".repeat(43))).status).toBe(401)
    // No app serves yet: nothing to sign into.
    expect((await ask(door.signIn.secret)).status).toBe(503)

    door.serving(dev.origin)
    const answer = await ask(door.signIn.secret)

    expect(await answer.json()).toEqual({
      url: `${dev.origin}/auth/branch-handover?code=one-time`,
    })
    expect(dev.asked.prepared).toEqual([key])
    expect(new URL(door.signIn.url).hostname).toBe("127.0.0.1")
  })

  // `sixb use`'s token lasts 4 hours, as the branch's sessions do: one dev process that runs
  // longer than that, with no restart to sign it in again, left `sixb use` refused. Guard check:
  // drop the `renewWithin` after a sign-in in `openDevBranch` (`lib/dev-on-branch.ts`): no second
  // token comes.
  test("renews sixb use's token before it runs out, with no dev process starting again", async () => {
    await isolatedConfig()
    const { api } = production({ open: [open()] })
    // Its key is the session's: this API lets in whoever asks.
    const dev = devApi(null)
    jest.useFakeTimers({ now: NOW })

    const session = await openDevBranch({
      root: process.cwd(),
      options: { host: "127.0.0.1", port: String(dev.port) },
      branch: "feature/churn",
      refresh: false,
      signal: new AbortController().signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      values: async () => ({ values: {}, absent: [] }),
    })
    cleanups.push(() => session.close())

    await session.serving(dev.origin)
    expect(dev.asked.tokens).toBe(1)
    expect(await hereToken()).toBe("t1")

    // Half an hour before it runs out, and not before.
    jest.advanceTimersByTime(4 * 60 * 60_000 - HERE_TOKEN_MARGIN_MS - 1_000)
    await flush()
    expect(dev.asked.tokens).toBe(1)

    const traded = dev.traded()
    jest.advanceTimersByTime(2_000)
    // The trade, or a bounded wait that names the failure when none comes.
    await Promise.race([traded, turns(5_000)])
    expect(dev.asked.tokens).toBe(2)
    for (let turn = 0; turn < 50 && (await hereToken()) !== "t2"; turn += 1) await turns(1)
    expect(await hereToken()).toBe("t2")
  })
})

/** `count` turns of the event loop, network replies included: no clock involved. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

/** A CLI config of the test's own, where `sixb dev --branch` leaves its here-file. */
/** `sixb dev --branch` on `api`, with the CLI's config as it is. */
function openAgain(api: BranchesApi) {
  return openDevBranch({
    root: process.cwd(),
    options: {},
    branch: "feature/churn",
    refresh: false,
    signal: new AbortController().signal,
    report: () => {},
    warn: () => {},
    api: async () => api,
    values: async () => ({ values: {}, absent: [] }),
  })
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return port!
}

async function isolatedConfig(): Promise<void> {
  const config = await mkdtemp(join(tmpdir(), "sixb-dev-branch-config-"))
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = config
  cleanups.push(async () => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    await rm(config, { recursive: true, force: true })
  })
}

/** What `sixb dev --branch` left for `sixb use` and `sixb preview --local`, or null for nothing. */
async function hereFile(): Promise<{ branch: string; token?: { value: string } } | null> {
  const directory = join(process.env.XDG_CONFIG_HOME ?? "", "sixb", "branches-here")
  const [file] = await Array.fromAsync(new Bun.Glob("*.json").scan(directory))
  return file ? Bun.file(join(directory, file)).json() : null
}

/** The branch CLI token the here-file holds for `sixb use`, as `sixb dev --branch` wrote it. */
async function hereToken(): Promise<string | undefined> {
  return (await hereFile())?.token?.value
}

describe("the screen", () => {
  test("says how old production's data is, and what becomes of the copy", () => {
    const view = { name: "feature/churn", takenAt: opened().takenAt }

    expect(branchTitle(view, NOW.getTime())).toBe("feature/churn · production's data from 2 h ago")
    expect(closedLine("feature/churn")).toBe(
      "Your copy of feature/churn stays next to production: run `sixb dev --branch feature/churn` to go on with it."
    )
  })

  // Guard check: print every waiting event in the supervisor's `branchLines`
  // (`lib/dev-supervisor.ts`): a copy of ten minutes says so 200 times.
  test.skipIf(process.platform === "win32")(
    "says each step once, the copy it opened, and why it ended",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "sixb-dev-branch-screen-"))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      await Bun.write(join(root, "sixb.config.ts"), "export default null\n")
      const events: DevBranchEvent[] = [
        { kind: "waiting", text: "Copying production's data…" },
        { kind: "waiting", text: "Copying production's data… 6 s" },
        { kind: "waiting", text: "Copying production's data… 9 s" },
        { kind: "opened", view: { name: "feature/churn", takenAt: opened().takenAt } },
        { kind: "ended", message: "[SixbCLI] Your copy closed.", remediation: "Run it again." },
        { kind: "closed", name: "feature/churn" },
      ]
      // The supervisor prints what `openDevBranch` reports, then stops on the opener's failure.
      await Bun.write(
        join(root, "entry.ts"),
        `import { runDevSupervisor } from ${JSON.stringify(SUPERVISOR)}

await runDevSupervisor({ entry: "./sixb.config.ts" }, {
  branch: async ({ report }) => {
    for (const event of ${JSON.stringify(events)}) report(event)
    throw new Error("Enough.")
  },
}).catch(() => {})
process.exit(0)
`
      )

      const proc = Bun.spawn([process.execPath, join(root, "entry.ts")], {
        cwd: root,
        env: { ...process.env, SIXB_DEV_CHILD: "", NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      const said = (text: string) => text.split("\n").filter((line) => line.startsWith("[SixbDev]"))

      expect(code).toBe(0)
      expect(said(stdout)).toEqual([
        "[SixbDev] Copying production's data…",
        expect.stringContaining("[SixbDev] ▰ feature/churn · production's data from"),
        "[SixbDev] Your copy of feature/churn stays next to production: run `sixb dev --branch feature/churn` to go on with it.",
      ])
      expect(said(stderr)).toEqual(["[SixbDev] Your copy closed.", "[SixbDev] Run it again."])
    },
    10_000
  )
})

/**
 * Waits for `ready`, a turn of the event loop at a time, 10 s at most: git answers through a real
 * process, which fake timers don't drive.
 */
async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!ready()) {
    if (performance.now() > deadline) throw new Error("Never ready.")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** Lets the promises a timer started settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
}
