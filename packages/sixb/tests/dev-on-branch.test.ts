import { afterEach, describe, expect, jest, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { updateConfig } from "@sixb/cli"
import { createSixbClient } from "@sixb/client"
import { runDev } from "../src/commands/dev"
import {
  type AttachAnswer,
  AttachmentEndedError,
  BranchAttachedError,
  type BranchAttachment,
  type BranchesApi,
  type BranchSummary,
  branchesOf,
  type LeaseRenewal,
  ProductionUnansweredError,
} from "../src/lib/branch-api"
import { attachWhenLoaded, holdLease, releaseLease } from "../src/lib/branch-attachment"
import { BRANCH_HINT, BRANCH_HINT_TIMEOUT_MS, branchHint } from "../src/lib/branch-hint"
import { branchOutput, HELD_OUTPUT_MS, type OutputStream } from "../src/lib/branch-output"
import { parseCliArgs } from "../src/lib/command-line"
import { branchTitle, handedBackLine, previewLine, pushedLine } from "../src/lib/dev-messages"
import {
  assertLoopbackOnly,
  childEnv,
  HERE_TOKEN_MARGIN_MS,
  handOver,
  openDevBranch,
  PRODUCTION_SIGN_IN_ENV,
  pushWatch,
  readProductionValues,
  signInDoor,
  waitingText,
} from "../src/lib/dev-on-branch"
import { errorRemediation } from "../src/lib/errors"

// `sixb dev --branch`'s supervisor side, against a production that answers as the test says: the
// name it acts on, the attach and its waiting, the lease's renewals and its end, the hand-back,
// and what reaches the dev process. The real thing runs in `dev-on-branch.e2e.ts`.

const NOW = new Date("2026-11-30T12:00:00.000Z")
const SUPERVISOR = resolve(import.meta.dir, "../src/lib/dev-supervisor.ts")
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  jest.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** A branch `sixb dev --branch` just created: its data on its way, its sandbox not running. */
function summary(overrides: Partial<BranchSummary> = {}): BranchSummary {
  return {
    name: "feature/churn",
    wanted: "stopped",
    state: "stopped",
    createdBy: "usr_ada",
    generation: null,
    commit: null,
    error: null,
    remoteError: null,
    notices: [],
    remoteCommit: "a".repeat(40),
    attachment: null,
    revokedAttachment: null,
    previewUrl: "https://feature-churn.preview.shop.dev",
    data: { state: "copying" },
    claimed: true,
    openedAt: NOW.toISOString(),
    lastSeenAt: NOW.toISOString(),
    ...overrides,
  }
}

function attachment(overrides: Partial<BranchAttachment> = {}): BranchAttachment {
  return {
    id: "att_1",
    secret: "sixb_attach_secret",
    branch: "feature/churn",
    userId: "usr_ada",
    person: { id: "usr_ada", email: "ada@shop.test", displayName: "Ada", groupIds: ["developers"] },
    expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
    renewEveryMs: 20_000,
    copy: { takenAt: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString() },
    ...overrides,
  }
}

/** A renewed lease: the git branch at `remoteCommit`, its sandbox running it or not. */
function renewal(remoteCommit = "f".repeat(40), sandboxRuns = true): LeaseRenewal {
  return {
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    remoteCommit,
    sandboxRuns,
  }
}

/** A production whose answers the test scripts, recording what it was asked, in order. */
function production(answers: {
  create?: (() => Promise<BranchSummary>)[]
  attach?: AttachAnswer[]
  renew?: (() => Promise<LeaseRenewal>)[]
  release?: () => Promise<void>
  branches?: BranchSummary[]
}) {
  const asked = { attach: 0, renew: 0, release: 0, calls: [] as string[] }
  const api: BranchesApi = {
    apiUrl: "http://127.0.0.1:9",
    list: async () => ({
      branches: answers.branches ?? [],
      unavailable: null,
      sandboxUnavailable: null,
      now: NOW.toISOString(),
    }),
    create: async (name) => {
      asked.calls.push("create")
      const next = answers.create?.shift()
      return next ? next() : summary({ name })
    },
    attach: async () => {
      asked.attach += 1
      asked.calls.push("attach")
      const answer = answers.attach?.shift()
      if (!answer) throw new Error("No attach scripted.")
      return answer
    },
    renew: async () => {
      asked.renew += 1
      const next = answers.renew?.shift()
      if (!next) return renewal()
      return next()
    },
    release: async () => {
      asked.release += 1
      await answers.release?.()
    },
  }
  return { api, asked }
}

describe("the branch it acts on", () => {
  test("is named after --branch, or the current one with --branch alone", () => {
    const named = parseCliArgs(["dev", "--branch", "feature/churn", "--port", "4000"])
    const alone = parseCliArgs(["dev", "--branch", "--port", "4000"])
    const last = parseCliArgs(["dev", "--port", "4000", "--branch"])
    const equals = parseCliArgs(["dev", "--branch=feature/churn"])

    expect(named).toMatchObject({ options: { branch: "feature/churn", port: "4000" } })
    expect(alone).toMatchObject({ options: { branch: true, port: "4000" } })
    expect(last).toMatchObject({ options: { branch: true } })
    expect(equals).toMatchObject({ options: { branch: "feature/churn" } })
  })

  // The desktop window opens the app signed out, and only the supervisor's link signs anyone into
  // a branch: it opened, and every page refused. Guard check: drop the `--desktop` refusal from
  // `assertBranchOptions` (`commands/dev.ts`): the dev starts, attaching the branch.
  test("is refused with --desktop, whose window can't sign into it", async () => {
    const error = await runDev({
      entry: join(tmpdir(), "no-project", "sixb.config.ts"),
      branch: "feature/churn",
      desktop: true,
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("--desktop doesn't open a branch")
    expect(errorRemediation(error)).toContain("without --desktop")
  })
})

describe("attaching", () => {
  test("waits while production copies, saying what it does, then takes the lease", async () => {
    const { api, asked } = production({
      attach: [
        { status: "waiting", branch: summary({ claimed: false }), retryAfterMs: 1 },
        { status: "waiting", branch: summary(), retryAfterMs: 1 },
        { status: "attached", attachment: attachment() },
      ],
    })
    const seen: boolean[] = []

    const attached = await attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: new AbortController().signal,
      onProgress: ({ branch }) => seen.push(branch.claimed),
    })

    expect(attached.id).toBe("att_1")
    expect(asked.attach).toBe(3)
    expect(seen).toEqual([false, true])
  })

  // `sixb dev --branch` creates the branch it runs, and asks again for a copy that failed: the
  // attaches that follow only wait. Guard checks, in `attachWhenLoaded`: drop the `create` (the
  // first attach finds no branch); call it outside `asked` (one blip ends `sixb dev`); or send
  // `retryFailed: true` with each attach (production copies again at every poll).
  test("creates the branch before its first attach, asking again when production didn't answer", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api, asked } = production({
      create: [
        async () => {
          throw new ProductionUnansweredError("create the branch", "fetch failed")
        },
      ],
      attach: [
        { status: "waiting", branch: summary(), retryAfterMs: 1 },
        { status: "attached", attachment: attachment() },
      ],
    })
    const sent: unknown[] = []
    const scripted = api.attach
    api.attach = async (name, options, signal) => {
      sent.push(options)
      return scripted(name, options, signal)
    }
    const unanswered: string[] = []

    const attaching = attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: new AbortController().signal,
      onProgress: () => {},
      onUnanswered: (error) => unanswered.push(error.message),
    })
    await flush()
    jest.advanceTimersByTime(3_000)
    await flush()
    jest.advanceTimersByTime(1)

    expect((await attaching).id).toBe("att_1")
    expect(asked.calls).toEqual(["create", "create", "attach", "attach"])
    expect(unanswered).toEqual([
      "[SixbCLI] Production did not answer as it tried to create the branch (fetch failed).",
    ])
    expect(sent).toEqual([
      { machine: "ada-mbp", takeOver: false },
      { machine: "ada-mbp", takeOver: false },
    ])
  })

  // A failed copy stays failed: `sixb dev --branch` once waited on, asking production to copy
  // again at every poll. Guard check: drop `stuckReason` from `attachWhenLoaded`: it asks again,
  // past what production answers.
  test("stops on a copy that failed, saying why", async () => {
    const failed = summary({
      data: { state: "failed", error: "[Sixb] The copy ran out of room on production's database." },
    })
    const { api, asked } = production({
      attach: [
        { status: "waiting", branch: summary(), retryAfterMs: 1 },
        { status: "waiting", branch: failed, retryAfterMs: 1 },
      ],
    })

    const error = await attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: new AbortController().signal,
      onProgress: () => {},
    }).catch((caught: unknown) => caught)

    expect((error as Error).message).toBe(
      "[SixbCLI] Production could not branch its data for 'feature/churn': The copy ran out of room on production's database."
    )
    expect(errorRemediation(error)).toBe("Run this again to try once more.")
    expect(asked.attach).toBe(2)
  })

  // The branch's sandbox is none of this computer's business: its runtime failing, or production
  // not reading the repository it runs from, stops no local run. Guard check: stop on
  // `branch.state === "failed"` or `branch.remoteError` in `stuckReason`, as it did before.
  test("keeps waiting for the copy whatever its sandbox does", async () => {
    const { api, asked } = production({
      attach: [
        {
          status: "waiting",
          branch: summary({
            wanted: "running",
            state: "failed",
            error: { message: "Cannot find module './ontology'", file: "sixb.config.ts" },
          }),
          retryAfterMs: 1,
        },
        {
          status: "waiting",
          branch: summary({ wanted: "running", remoteError: "Repository not found." }),
          retryAfterMs: 1,
        },
        { status: "attached", attachment: attachment() },
      ],
    })

    const attached = await attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: new AbortController().signal,
      onProgress: () => {},
    })

    expect(attached.id).toBe("att_1")
    expect(asked.attach).toBe(3)
  })

  // Guard check: rethrow `ProductionUnansweredError` in `attachWhenLoaded`: one blip during a
  // copy of minutes ends \`sixb dev\`.
  test("asks again when production did not answer, and says so", async () => {
    jest.useFakeTimers({ now: NOW })
    let calls = 0
    const { api } = production({ attach: [{ status: "attached", attachment: attachment() }] })
    const scripted = api.attach
    api.attach = async (...args) => {
      calls += 1
      if (calls === 1) throw new ProductionUnansweredError("attach this computer", "fetch failed")
      return scripted(...args)
    }
    const unanswered: string[] = []

    const attaching = attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: new AbortController().signal,
      onProgress: () => {},
      onUnanswered: (error) => unanswered.push(error.message),
    })
    await flush()
    jest.advanceTimersByTime(3_000)

    expect((await attaching).id).toBe("att_1")
    expect(unanswered).toEqual([
      "[SixbCLI] Production did not answer as it tried to attach this computer (fetch failed).",
    ])
  })

  test("stops waiting at once when sixb dev stops", async () => {
    const { api } = production({
      attach: [{ status: "waiting", branch: summary(), retryAfterMs: 60_000 }],
    })
    const stopped = new AbortController()

    const waiting = attachWhenLoaded({
      api,
      name: "feature/churn",
      machine: "ada-mbp",
      takeOver: false,
      signal: stopped.signal,
      onProgress: () => stopped.abort(),
    })

    expect(await waiting.catch((caught: unknown) => (caught as Error).name)).toBe("AbortError")
  })

  // Nothing copies a branch until a branch worker holds it: production without one would read
  // as a copy that never ends. A worker takes a new branch within seconds, so only a wait past a
  // minute is said, with what to check. Guard checks: drop the `claimed` case from `waitingText`
  // (`lib/dev-on-branch.ts`): the wait never names the worker; drop its minute: every new branch
  // starts by naming it.
  test("names production's branch worker once it hasn't taken the branch for a minute", () => {
    const unclaimed = summary({ claimed: false })

    expect(waitingText(unclaimed, 3_000)).toBe("Copying production's data…")
    expect(waitingText(summary(), 70_000)).toBe("Copying production's data… 70 s")
    expect(waitingText(unclaimed, 70_000)).toBe(
      "Waiting for production's branch worker… 70 s Check production's orchestrator: it starts the branch worker, and its output says why none runs."
    )
  })
})

describe("production's refusals", () => {
  // Guard check: read `error` off the client's own error in `attachRefusal` instead of its body:
  // the reason comes out empty, and Ada reads only "Run `sixb dev --branch` again".
  test("keep production's reason, read through the client's error", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        Response.json(
          new URL(request.url).pathname.endsWith("/renew")
            ? {
                error:
                  "[Sixb] This machine no longer runs branch 'feature/churn': bo-mbp took it over. Attach again.",
                code: "branch.attachment_ended",
              }
            : {
                error: `[Sixb] Branch 'feature/churn' runs on Bo's machine (bo-mbp) since ${new Date(Date.now() - 2 * 60 * 60_000).toISOString()}. Wait until they stop, or take it over to end theirs.`,
                code: "branch.attached",
              },
          { status: 409 }
        ),
    })
    cleanups.push(async () => server.stop(true))
    const apiUrl = `http://127.0.0.1:${server.port}`
    const api = branchesOf({
      apiUrl,
      client: createSixbClient({ baseUrl: apiUrl, auth: { kind: "bearer", token: "t" } }),
      project: { id: "shop" },
      authorization: async () => "Bearer t",
    })

    const renewed = await api
      .renew("feature/churn", { id: "att_1", secret: "s" })
      .catch((caught: unknown) => caught)
    const attached = await api
      .attach("feature/churn", { machine: "ada-mbp", takeOver: false })
      .catch((caught: unknown) => caught)

    expect(renewed).toBeInstanceOf(AttachmentEndedError)
    expect((renewed as Error).message).toBe(
      "[SixbCLI] This machine no longer runs branch 'feature/churn': bo-mbp took it over."
    )
    expect(attached).toBeInstanceOf(BranchAttachedError)
    expect((attached as Error).message).toBe(
      "[SixbCLI] Branch 'feature/churn' runs on Bo's machine (bo-mbp), attached 2 h ago."
    )
    expect((attached as BranchAttachedError).remediation).toBe(
      "Wait until they stop, or run `sixb dev --branch feature/churn --take-over` to take it."
    )
  })

  // Production refuses a service account's token, or one narrower than its person, with 403 as it
  // refuses a missing grant, and says which. Guard check: drop the first 403 case from
  // `apiFailure` (`branch-api.ts`): every refusal reads as a missing grant.
  test("say production's reason for refusing who asks, and a missing grant as the grant", async () => {
    const reasons = [
      "[Sixb] A person manages branches, not a service account: sign in as one.",
      "[Sixb] Principal 'usr_ada' is not allowed to manage the project's source.",
    ]
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: reasons.shift() }, { status: 403 }),
    })
    cleanups.push(async () => server.stop(true))
    const apiUrl = `http://127.0.0.1:${server.port}`
    const api = branchesOf({
      apiUrl,
      client: createSixbClient({ baseUrl: apiUrl, auth: { kind: "bearer", token: "t" } }),
      project: { id: "shop" },
      authorization: async () => "Bearer t",
    })

    const person = await api.list().catch((caught: unknown) => caught)
    const grant = await api.list().catch((caught: unknown) => caught)

    expect((person as Error).message).toBe(
      "[SixbCLI] A person manages branches, not a service account: sign in as one."
    )
    expect((grant as Error).message).toContain("You may not manage branches in production")
  })
})

describe("the lease", () => {
  // Guard check: in `holdLease`, schedule the next renewal only once: the lease lapses after a
  // minute of `sixb dev`.
  test("is renewed every renewEveryMs, and stops renewing once stopped", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api, asked } = production({})
    const lease = holdLease({ api, attachment: attachment() })

    jest.advanceTimersByTime(19_999)
    expect(asked.renew).toBe(0)
    for (let turn = 1; turn <= 5; turn += 1) {
      jest.advanceTimersByTime(20_000)
      await flush()
      expect(asked.renew).toBe(turn)
    }

    lease.stop()
    jest.advanceTimersByTime(60_000)
    await flush()
    expect(asked.renew).toBe(5)
  })

  // Guard check: answer `confirm` from the renewal under way, or from the last one: a takeover
  // right after a renewal reads as the branch still held.
  test("is confirmed by a renewal sent after the call, one a second at most", async () => {
    jest.useFakeTimers({ now: NOW })
    const underway = Promise.withResolvers<LeaseRenewal>()
    const { api, asked } = production({
      renew: [async () => renewal(), async () => renewal(), () => underway.promise],
    })
    const lease = holdLease({ api, attachment: attachment() })

    expect(await lease.confirm()).toBe(true)
    expect(asked.renew).toBe(1)

    // A second confirm within the second waits for its turn, then asks.
    let again: boolean | undefined
    void lease.confirm().then((held) => {
      again = held
    })
    jest.advanceTimersByTime(999)
    await flush()
    expect(asked.renew).toBe(1)
    jest.advanceTimersByTime(1)
    await flush()
    expect(asked.renew).toBe(2)
    expect(again).toBe(true)

    // The clock's renewal under way doesn't count: it may have left before the lease ended.
    jest.advanceTimersByTime(20_000)
    expect(asked.renew).toBe(3)
    const confirmed = lease.confirm()
    underway.resolve(renewal())
    expect(await confirmed).toBe(true)
    expect(asked.renew).toBe(4)
    lease.stop()
  })

  // Guard check: let `confirm` share a confirmation whose renewal already left: the takeover's
  // errors read as the branch still held.
  test("is confirmed by its own renewal once the last one left", async () => {
    jest.useFakeTimers({ now: NOW })
    const sent = Promise.withResolvers<LeaseRenewal>()
    const { api, asked } = production({ renew: [() => sent.promise] })
    const lease = holdLease({ api, attachment: attachment() })

    const first = lease.confirm()
    await flush()
    expect(asked.renew).toBe(1)

    // Production took the branch over meanwhile: this one asks again, past the gap.
    const second = lease.confirm()
    sent.resolve(renewal())
    expect(await first).toBe(true)
    jest.advanceTimersByTime(1_000)
    await flush()
    expect(asked.renew).toBe(2)
    expect(await second).toBe(true)
    lease.stop()
  })

  // Guard check: report every failed renewal in `ask`: an offline production says so at each
  // error the dev process writes.
  test("says nothing of a confirmation production didn't answer", async () => {
    jest.useFakeTimers({ now: NOW })
    const offline = async (): Promise<LeaseRenewal> => {
      throw new Error("fetch failed")
    }
    const { api } = production({ renew: [offline, offline] })
    const retries: unknown[] = []
    const lease = holdLease({ api, attachment: attachment(), onRetry: (e) => retries.push(e) })

    expect(await lease.confirm()).toBe(true)
    expect(retries).toHaveLength(0)

    jest.advanceTimersByTime(20_000)
    await flush()
    expect(retries).toHaveLength(1)
    lease.stop()
  })

  test("is confirmed no more once production says it ended", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api } = production({
      renew: [
        async () => {
          throw new AttachmentEndedError("[Sixb] This machine no longer runs branch 'x'.", {
            name: "feature/churn",
          })
        },
      ],
    })
    const lease = holdLease({ api, attachment: attachment() })

    expect(await lease.confirm()).toBe(false)
    jest.advanceTimersByTime(5_000)
    expect(await lease.confirm()).toBe(false)
  })

  test("ends when production says another computer took the branch", async () => {
    jest.useFakeTimers({ now: NOW })
    const { api } = production({
      renew: [
        async () => {
          throw new AttachmentEndedError(
            "[Sixb] This machine no longer runs branch 'feature/churn': bo-mbp took it over. Attach again.",
            { name: "feature/churn" }
          )
        },
      ],
    })
    const lease = holdLease({ api, attachment: attachment() })

    jest.advanceTimersByTime(20_000)
    const ended = await lease.ended

    expect(ended.message).toBe(
      "[SixbCLI] This machine no longer runs branch 'feature/churn': bo-mbp took it over."
    )
    expect(ended.remediation).toBe(
      "Run `sixb dev --branch feature/churn` again, with --take-over if another computer took it."
    )
  })

  // Guard check: in `holdLease`, finish on the first failed renewal: a network blip stops `sixb
  // dev`. Or never finish: a computer cut off runs on after production let the branch go.
  test("rides out renewals production never answered, until its expiry passed", async () => {
    jest.useFakeTimers({ now: NOW })
    const offline = async (): Promise<LeaseRenewal> => {
      throw new Error("fetch failed")
    }
    const { api, asked } = production({ renew: [offline, offline, offline, offline] })
    const retries: unknown[] = []
    const lease = holdLease({
      api,
      attachment: attachment(),
      onRetry: (error) => retries.push(error),
    })
    let ended: string | null = null
    void lease.ended.then((error) => {
      ended = error.message
    })

    // At 20 s and 40 s the lease still holds: tried again.
    for (const _ of [1, 2]) {
      jest.advanceTimersByTime(20_000)
      await flush()
    }
    expect(retries).toHaveLength(2)
    expect(ended).toBeNull()

    // At 60 s it expired unrenewed: production let it go.
    jest.advanceTimersByTime(20_000)
    await flush()
    expect(asked.renew).toBe(3)
    expect(String(ended)).toContain("couldn't reach production to keep branch 'feature/churn'")
  })

  test("is handed back on exit, and a hand-back that fails is said, never thrown", async () => {
    const { api, asked } = production({
      release: async () => {
        throw new Error("fetch failed")
      },
    })
    const said: string[] = []

    await releaseLease(api, attachment(), (message) => said.push(message))

    expect(asked.release).toBe(1)
    expect(said[0]).toContain("its lease lapses on its own within a minute")
  })
})

describe("a push while this computer holds the branch", () => {
  // Guard check: return the commit from `pushWatch.next` whenever it differs from null: the push
  // is said again at every renewal. Or drop `start`: the commit already pushed is said as new.
  test("is said once per new commit, from the renewals", async () => {
    jest.useFakeTimers({ now: NOW })
    const first = "a".repeat(40)
    const pushed = "b1c2d3e4".padEnd(40, "0")
    const { api } = production({
      renew: [pushed, pushed, pushed].map((commit) => async () => renewal(commit)),
    })
    const pushes = pushWatch()
    const said: string[] = []
    const lease = holdLease({
      api,
      attachment: attachment(),
      onRenewed: (answer) => {
        const commit = pushes.next(answer)
        if (commit) said.push(pushedLine(commit))
      },
    })

    // As this computer took it, the git branch was at `first`, its sandbox running it; it was
    // pushed before the first renewal.
    pushes.start({ remoteCommit: first, sandboxRuns: true })
    for (const _ of [1, 2, 3]) {
      jest.advanceTimersByTime(20_000)
      await flush()
    }

    expect(said).toEqual(["Pushed b1c2d3e · the preview runs it when you stop."])
    expect(pushes.sandboxRuns).toBe(true)
    lease.stop()
  })

  // A push reaches the preview only through a sandbox that runs the branch: with none, "the
  // preview runs it when you stop" is untrue. Guard check: return `known ? commit : null` from
  // `pushWatch.next`, whatever `sandboxRuns` says.
  test("says nothing while the branch's sandbox doesn't run it", () => {
    const pushes = pushWatch()
    pushes.start({ remoteCommit: "a".repeat(40), sandboxRuns: false })

    expect(pushes.next(renewal("b".repeat(40), false))).toBeNull()
    expect(pushes.sandboxRuns).toBe(false)

    // Started meanwhile: the next push is news.
    expect(pushes.next(renewal("b".repeat(40), true))).toBeNull()
    expect(pushes.next(renewal("c".repeat(40), true))).toBe("c".repeat(40))
    expect(pushes.sandboxRuns).toBe(true)
  })

  test("says nothing of where the branch stood when production's listing didn't say", () => {
    const pushes = pushWatch()

    expect(pushes.next(renewal("c".repeat(40)))).toBeNull()
    expect(pushes.next(renewal("d".repeat(40)))).toBe("d".repeat(40))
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

  // Guard check: show every line at once in `branchOutput.write`: a takeover's stack traces reach
  // the screen before the supervisor's sentence.
  test("drops its errors, and all after, once production says the branch is someone else's", async () => {
    const { output, shown, asked } = gate()

    output.write("Ready", "stdout")
    output.write("[Sixb] Unhandled maintenance.pass.failed: CONNECTION_CLOSED", "stderr")
    output.write("    at closed (connection.js:453:57)", "stderr")
    output.write("Shutting down", "stdout")
    output.report(() => shown.push("Dev process exited (1)."))
    for (const answer of asked) answer(false)
    await flush()
    output.write("[Sixb] Outbox dispatcher error", "stderr")

    expect(shown).toEqual(["stdout: Ready"])
  })

  test("shows its errors, in order, once production says the branch is still this computer's", async () => {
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
  // left before the takeover shows the takeover's errors.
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
      "This git branch is next to production too: sixb dev --branch runs your code on its data."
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
  // Guard check: drop the blanked variables from `childEnv`: a dev process signs in to
  // production as the developer with SIXB_PROFILE or SIXB_API_TOKEN. Spread `values` last: a
  // value named SIXB_BRANCH or NODE_ENV in production's source changes what the branch runs as.
  test("production's values, branch mode with its key, never production's sign-in", () => {
    const env = childEnv(
      "feature/churn",
      attachment(),
      {
        DATABASE_URL: "postgres://shop@10.0.0.7:5432/shop",
        STRIPE_KEY: "sk_live_shop",
        NODE_ENV: "staging",
        SIXB_BRANCH: "main",
        SIXB_BRANCH_KEY: "production's own",
        SIXB_API_TOKEN: "sixb_live_token",
      },
      "k".repeat(43)
    )

    expect(env).toMatchObject({
      DATABASE_URL: "postgres://shop@10.0.0.7:5432/shop",
      STRIPE_KEY: "sk_live_shop",
      SIXB_BRANCH: "feature/churn",
      NODE_ENV: "production",
      SIXB_BRANCH_KEY: "k".repeat(43),
      SIXB_BRANCH_COPIED_AT: attachment().copy.takenAt,
    })
    expect(env).not.toHaveProperty("SIXB_BRANCH_PERSON")
    for (const variable of ["SIXB_API_URL", "SIXB_API_TOKEN", "SIXB_TOKEN", "SIXB_PROFILE"]) {
      expect(PRODUCTION_SIGN_IN_ENV).toContain(variable as never)
      expect(env[variable]).toBe("")
    }
  })

  // The supervisor plays production's part in the handover: the dev process lets in only who it
  // asks for, with its key. Guard check: send no key header from `handOver`
  // (`lib/dev-on-branch.ts`): the branch refuses, and nobody is signed in.
  test("signs the attaching person in through the dev process's handover, with its key", async () => {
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
      const link = await handOver({ apiOrigin, key, person: attachment().person })
      expect(link).toBe(`${apiOrigin}/auth/branch-handover?code=one-time`)
      expect(asked).toEqual([{ key, person: attachment().person }])

      const refused = await handOver({ apiOrigin, key: "x", person: attachment().person }).catch(
        (error: unknown) => error
      )
      expect(String(refused)).toContain("The branch did not let you in: Only production")
    } finally {
      branch.stop(true)
    }
  })

  // Guard check: drop the `!source` refusal from `readProductionValues`: a project without a
  // source fails later, in the dev process, on a value nothing gave it.
  test("is refused before any attach when the project has no env source", async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-dev-branch-"))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { api, asked } = production({
      attach: [{ status: "attached", attachment: attachment() }],
    })
    const open = () =>
      openDevBranch({
        root,
        options: {},
        branch: "feature/churn",
        takeOver: false,
        signal: new AbortController().signal,
        report: () => {},
        warn: () => {},
        api: async () => api,
      }).catch((caught: unknown) => caught)

    expect(String(await open())).toContain("sixb.env.ts names none")

    await Bun.write(
      join(root, "sixb.env.ts"),
      'export default { vars: { DATABASE_URL: "required" } }\n'
    )
    const error = await open()

    expect(String(error)).toContain("sixb.env.ts names none")
    expect(errorRemediation(error)).toContain("source: doppler(")
    expect(asked.attach).toBe(0)
  })

  test("reads production's values with the source's own sign-in, for prod", async () => {
    const root = await mkdtemp(join(tmpdir(), "sixb-dev-branch-"))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    await Bun.write(
      join(root, "sixb.env.ts"),
      `export default {
  vars: { DATABASE_URL: "required" },
  source: {
    names: async () => [],
    write: async () => {},
    read: async (env) => ({ DATABASE_URL: \`postgres://\${env}.shop.test/shop\` }),
  },
}
`
    )

    expect(await readProductionValues(root)).toEqual({
      DATABASE_URL: "postgres://prod.shop.test/shop",
    })
  })

  // Guard check: drop `assertLoopbackOnly` from `openDevBranch`: the branch attaches and serves
  // production's data over plain http on every interface.
  test("is refused before any attach when it would listen beyond this computer", async () => {
    const { api, asked } = production({
      attach: [{ status: "attached", attachment: attachment() }],
    })

    for (const options of [
      { host: "0.0.0.0" },
      { apiHost: "192.168.1.20" },
      { appPublicOrigin: "https://dev.shop.dev" },
    ]) {
      expect(() => assertLoopbackOnly(options)).toThrow("A branch runs on this computer only")
    }
    expect(() => assertLoopbackOnly({ host: "localhost" })).not.toThrow()

    const error = await openDevBranch({
      root: process.cwd(),
      options: { host: "0.0.0.0" },
      branch: "feature/churn",
      takeOver: false,
      signal: new AbortController().signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      productionValues: async () => ({}),
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain("0.0.0.0 would let others reach it")
    expect(asked.attach).toBe(0)
  })

  // Guard check: drop the `close()` in `openDevBranch`'s catch: a `sixb dev` stopped as
  // production attached it keeps the branch, its preview paused, until the lease lapses.
  test("hands the branch back when stopped as production attaches it", async () => {
    const stopped = new AbortController()
    const { api, asked } = production({
      attach: [{ status: "attached", attachment: attachment() }],
    })
    const scripted = api.attach
    api.attach = async (...args) => {
      const answer = await scripted(...args)
      stopped.abort()
      return answer
    }

    const error = await openDevBranch({
      root: process.cwd(),
      options: {},
      branch: "feature/churn",
      takeOver: false,
      signal: stopped.signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      productionValues: async () => ({}),
    }).catch((caught: unknown) => caught)

    expect((error as Error).name).toBe("AbortError")
    expect(asked.release).toBe(1)
  })
})

describe("signing in again while this computer holds the branch", () => {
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
    const door = signInDoor({ key, person: attachment().person })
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
    const config = await mkdtemp(join(tmpdir(), "sixb-dev-branch-config-"))
    const previous = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = config
    cleanups.push(async () => {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      await rm(config, { recursive: true, force: true })
    })
    const { api } = production({
      attach: [{ status: "attached", attachment: attachment() }],
      branches: [summary({ state: "ready" })],
    })
    // Its key is the session's: this API lets in whoever asks.
    const dev = devApi(null)
    jest.useFakeTimers({ now: NOW })

    const session = await openDevBranch({
      root: process.cwd(),
      options: { apiHost: "127.0.0.1", apiPort: String(dev.port) },
      branch: "feature/churn",
      takeOver: false,
      signal: new AbortController().signal,
      report: () => {},
      warn: () => {},
      api: async () => api,
      productionValues: async () => ({}),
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

/** The branch CLI token the here-file holds for `sixb use`, as `sixb dev --branch` wrote it. */
async function hereToken(): Promise<string | undefined> {
  const directory = join(process.env.XDG_CONFIG_HOME ?? "", "sixb", "branches-here")
  const [file] = await Array.fromAsync(new Bun.Glob("*.json").scan(directory))
  if (!file) return undefined
  const here = (await Bun.file(join(directory, file)).json()) as { token?: { value: string } }
  return here.token?.value
}

describe("the screen", () => {
  // Guard check: return "after your first push" again from `previewLine` (`lib/dev-messages.ts`)
  // for a branch whose sandbox doesn't run it: a preview that never comes is announced.
  test("says how old production's data is, and where the preview stands while its sandbox runs it", () => {
    const view = {
      name: "feature/churn",
      takenAt: attachment().copy.takenAt,
      previewUrl: "https://feature-churn.preview.shop.dev",
      sandboxRuns: true,
    }

    expect(branchTitle(view, NOW.getTime())).toBe("feature/churn · production's data from 2 h ago")
    expect(previewLine(view)).toBe(
      "https://feature-churn.preview.shop.dev · paused while you run here"
    )
    expect(previewLine({ ...view, previewUrl: null })).toBe("paused while you run here")
    expect(previewLine({ ...view, sandboxRuns: false })).toBeNull()
  })

  // Guard check: return the preview's line from `handedBackLine` whatever `sandboxRuns` says:
  // a branch nobody runs promises a preview.
  test("says what becomes of the branch once handed back", () => {
    expect(handedBackLine(true)).toBe("its preview runs your last push again")
    expect(handedBackLine(false)).toBe("its data stays next to production")
  })

  // Guard check: print `Preview: ${previewLine(...)}` whatever it returns, in the supervisor's
  // `branchLines` (`lib/dev-supervisor.ts`): a branch with no sandbox reads "Preview: null".
  test.skipIf(process.platform === "win32")(
    "prints no preview for a branch its sandbox doesn't run",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "sixb-dev-branch-screen-"))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      await Bun.write(join(root, "sixb.config.ts"), "export default null\n")
      const view = (name: string, sandboxRuns: boolean) => ({
        name,
        takenAt: attachment().copy.takenAt,
        previewUrl: `https://${name.replace("/", "-")}.preview.shop.dev`,
        sandboxRuns,
      })
      // The supervisor prints what `openDevBranch` reports, then stops on the opener's failure.
      await Bun.write(
        join(root, "entry.ts"),
        `import { runDevSupervisor } from ${JSON.stringify(SUPERVISOR)}

await runDevSupervisor({ entry: "./sixb.config.ts" }, {
  branch: async ({ report }) => {
    report({ kind: "attached", view: ${JSON.stringify(view("feature/quiet", false))} })
    report({ kind: "released", name: "feature/quiet", sandboxRuns: false })
    report({ kind: "attached", view: ${JSON.stringify(view("feature/churn", true))} })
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
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()])

      expect(code).toBe(0)
      expect(stdout.split("\n").filter((line) => line.startsWith("[SixbDev]"))).toEqual([
        expect.stringContaining("[SixbDev] ▰ feature/quiet · production's data from"),
        "[SixbDev] Handed feature/quiet back: its data stays next to production.",
        expect.stringContaining("[SixbDev] ▰ feature/churn · production's data from"),
        "[SixbDev] Preview: https://feature-churn.preview.shop.dev · paused while you run here",
      ])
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
