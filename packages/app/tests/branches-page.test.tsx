import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"
import { client, type ListBranchesResponse } from "@sixb/client"
import {
  getAuthSessionQueryKey,
  getProjectInfoQueryKey,
  listBranchesQueryKey,
} from "@sixb/client/hooks"
import { LocaleProvider } from "@sixb/ui/lib/i18n"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter, Route, Routes } from "react-router-dom"
import { BranchBanner, BranchSignedOut, ConsoleBranchesPage, SectionsProvider } from "../src/pages"
import {
  BRANCH_UNUSED_MS,
  BRANCHES_POLL_MS,
  type Branch,
  branchesPollInterval,
  branchNameProblem,
  branchStatus,
  branchStep,
  WORKER_WAIT_MS,
} from "../src/pages/console/branches/branches"
import { installDom } from "./helpers/dom"

const browser = installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLFormElement",
  "Event",
  "CustomEvent",
  "FocusEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "PointerEvent",
  "MutationObserver",
  // The New branch dialog's checkbox measures itself.
  "ResizeObserver",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
])
const apiUrl = "https://api.sixb.test"
const originalConfig = client.getConfig()
client.setConfig({ baseUrl: apiUrl })

// Radix picks its layout effect when it loads, a no-op without a `document`: dialogs and menus
// then never open. It gets React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
})

const now = Date.now()
const ago = (ms: number) => new Date(now - ms).toISOString()
/** Production's time as the list says it. */
const NOW = new Date(now).toISOString()

const ada = {
  id: "usr_ada",
  email: "ada@northline.test",
  displayName: "Ada Laurent",
  groupIds: ["developers"],
}

function branch(overrides: Partial<Branch> = {}): Branch {
  return {
    name: "feature/route-planner",
    wanted: "running",
    state: "ready",
    createdBy: ada.id,
    generation: 3,
    commit: "a".repeat(40),
    error: null,
    remoteError: null,
    remoteCommit: "a".repeat(40),
    attachment: null,
    revokedAttachment: null,
    previewUrl: null,
    notices: [],
    data: { state: "ready", takenAt: ago(2 * 60 * 60_000) },
    // A worker holds a branch its sandbox runs.
    claimed: true,
    openedAt: ago(3 * 60 * 60_000),
    lastSeenAt: ago(5 * 60_000),
    ...overrides,
  }
}

function attachment(userId = ada.id): NonNullable<Branch["attachment"]> {
  return {
    userId,
    machine: "ada-macbook",
    attachedAt: ago(20 * 60_000),
    expiresAt: ago(-45_000),
  }
}

function answerWith(answer: (request: Request) => Response | Promise<Response>) {
  const seen: Request[] = []
  const api = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    seen.push(request.clone())
    return answer(request)
  }
  client.setConfig({ fetch: Object.assign(api, { preconnect: fetch.preconnect }) })
  return seen
}

/** The list as the page reads it: its branches may carry what a newer server sends. */
type BranchList = Omit<ListBranchesResponse, "branches"> & { readonly branches: readonly Branch[] }

/** The list production answers with these branches, everything set up unless it says. */
function listOf(branches: readonly Branch[], overrides: Partial<BranchList> = {}): BranchList {
  return { branches, unavailable: null, sandboxUnavailable: null, now: NOW, ...overrides }
}

function renderPage(
  list: BranchList | null,
  path = "/console/branches",
  access: { readonly branches: boolean } = { branches: true }
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), {
    authenticated: true,
    user: ada,
    access: {
      members: false,
      serviceAccounts: false,
      usage: false,
      activity: false,
      console: true,
      logs: false,
      branches: access.branches,
    },
    session: { id: "ses_1", expiresAt: ago(-60 * 60_000) },
  })
  if (list) queryClient.setQueryData(listBranchesQueryKey(), list)
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="*" element={<ConsoleBranchesPage />} />
          </Routes>
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
  return { view, queryClient }
}

/** A branch's data on its way from production. */
const COPYING = { state: "copying" } as const

/** What production lacks to run a branch's preview, as the list says it. */
const SANDBOX_UNAVAILABLE = { code: "sandboxes", message: "a sandbox provider" } as const

/** A branch's data production couldn't copy. */
const COPY_FAILED = {
  state: "failed",
  error: 'permission denied for schema "branch_feature_route_planner"',
} as const

describe("a branch's status", () => {
  test("says in plain words what a person can do with it", () => {
    expect(branchStatus(branch())).toBe("ready")
    expect(branchStatus(branch({ state: "stopped" }))).toBe("starting")
    expect(branchStatus(branch({ state: "starting" }))).toBe("starting")
    // A minute on, nothing has picked it up: no worker runs branches.
    expect(
      branchStatus(branch({ state: "stopped", claimed: false, openedAt: ago(WORKER_WAIT_MS + 1) }))
    ).toBe("waiting")
    expect(branchStatus(branch({ wanted: "stopped", state: "stopped", claimed: false }))).toBe(
      "stopped"
    )
    expect(branchStatus(branch({ wanted: "stopped" }))).toBe("stopping")
    expect(branchStatus(branch({ state: "failed" }))).toBe("attention")
    expect(branchStatus(branch({ wanted: "deleted" }))).toBe("deleting")
  })

  // A branch is its data first: a created branch copies production's whether or not its sandbox
  // runs, and a copy no worker took up within a minute waits for one. Red checks: drop the
  // `data.state === "copying"` case from `branchStatus`, and a copying branch reads starting or
  // stopped; drop `!branch.claimed` from `unclaimed`, and a copy a worker holds reads waiting.
  test("copies production's data, and waits a minute on for a worker to take the copy", () => {
    const copying = (overrides: Partial<Branch>) => branch({ data: COPYING, ...overrides })

    expect(branchStatus(copying({ state: "stopped", claimed: false, openedAt: ago(10_000) }))).toBe(
      "copying"
    )
    expect(
      branchStatus(
        copying({ wanted: "stopped", state: "stopped", claimed: false, openedAt: ago(10_000) })
      )
    ).toBe("copying")
    expect(
      branchStatus(copying({ state: "stopped", claimed: false, openedAt: ago(WORKER_WAIT_MS + 1) }))
    ).toBe("waiting")
    // A worker took it up: a long copy is still on its way.
    expect(
      branchStatus(copying({ state: "stopped", claimed: true, openedAt: ago(WORKER_WAIT_MS + 1) }))
    ).toBe("copying")
  })

  // A copy that failed stops nothing else, and nothing comes of it until someone tries again,
  // running or not. Red check: drop the `data.state === "failed"` case from `branchStatus`, and a
  // branch that isn't running reads Not running.
  test("needs attention when production's data couldn't be copied", () => {
    expect(branchStatus(branch({ wanted: "stopped", state: "stopped", data: COPY_FAILED }))).toBe(
      "attention"
    )
    expect(branchStatus(branch({ state: "stopped", data: COPY_FAILED }))).toBe("attention")
  })

  // `sixb dev --branch` holds a branch whose sandbox doesn't run: it once read Not running, with
  // Start, while a computer ran it. Red check: ask for `wanted === "running"` again in the
  // `attachment` case of `branchStatus`.
  test("is on a computer while a machine holds it, whether its sandbox runs or not", () => {
    const held = { state: "stopped", attachment: attachment() } as const

    expect(branchStatus(branch({ ...held }))).toBe("attached")
    expect(branchStatus(branch({ ...held, wanted: "stopped" }))).toBe("attached")
    expect(branchStatus(branch({ ...held, wanted: "stopped", data: COPYING }))).toBe("attached")
  })

  // A refresh revoked the lease of the computer that runs the branch: it runs it until its next
  // renewal, and the new copy waits for it. A stop no longer revokes one, so a revoked lease is a
  // refresh's, sandbox running or not. Red check: answer "stopping" for a revoked lease on a
  // branch not wanted running in `branchStatus`, as before.
  test("waits for the computer a refresh took the branch from", () => {
    const revoked = { state: "stopped", data: COPYING, revokedAttachment: attachment() } as const

    expect(branchStatus(branch({ ...revoked, openedAt: ago(10_000) }))).toBe("releasing")
    expect(branchStatus(branch({ ...revoked, wanted: "stopped" }))).toBe("releasing")
    expect(branchStatus(branch({ ...revoked, wanted: "deleted" }))).toBe("deleting")
  })

  // A branch whose sandbox doesn't run has its data, and no worker to wait for. Red check: drop
  // the `wanted === "stopped"` case from `branchStatus`, and one nothing holds reads waiting.
  test("is not running when its sandbox is stopped and its data ready", () => {
    expect(
      branchStatus(
        branch({ wanted: "stopped", state: "stopped", claimed: false, openedAt: ago(5 * 60_000) })
      )
    ).toBe("stopped")
  })

  // A worker restarting lets its branches go for a moment: one ready in its sandbox stays ready.
  // Red check: answer `unclaimed` before the `state === "ready"` case in `branchStatus`.
  test("is ready while its sandbox runs it, whether a worker holds it this moment or not", () => {
    expect(branchStatus(branch({ claimed: true }))).toBe("ready")
    expect(branchStatus(branch({ claimed: false, openedAt: ago(5 * 60_000) }))).toBe("ready")
  })

  // The steps are those of a sandbox on its way up: a branch only copying its data takes none.
  // Red checks: drop the `wanted !== "running"` line from `branchStep`, and a copy alone shows the
  // sandbox's steps; drop its `data.state === "copying"` case, and a copy reads as a machine
  // being prepared.
  test("walks the steps of a branch on its way up in its sandbox, and only then", () => {
    expect(branchStep(branch({ state: "stopped", data: COPYING }))).toBe("copying")
    expect(branchStep(branch({ state: "stopped" }))).toBe("preparing")
    expect(branchStep(branch({ state: "starting" }))).toBe("starting")
    expect(branchStep(branch())).toBeNull()

    expect(branchStep(branch({ wanted: "stopped", state: "stopped", data: COPYING }))).toBeNull()
  })

  test("names what is wrong with a branch name", () => {
    expect(branchNameProblem("feature/route-planner")).toBeNull()
    expect(branchNameProblem("route planner")).toBe("spaces")
    expect(branchNameProblem("feature/")).toBe("invalid")
    expect(branchNameProblem("fix..hours")).toBe("invalid")
  })

  // Removal proof: return the settled interval always, and a starting branch waits 15 s a step.
  test("is read again every 2 s while a branch moves, every 15 s otherwise", () => {
    expect(branchesPollInterval([branch(), branch({ state: "starting" })])).toBe(
      BRANCHES_POLL_MS.moving
    )
    expect(branchesPollInterval([branch({ wanted: "stopped", data: COPYING })])).toBe(
      BRANCHES_POLL_MS.moving
    )
    expect(branchesPollInterval([branch(), branch({ state: "failed" })])).toBe(
      BRANCHES_POLL_MS.settled
    )
    expect(branchesPollInterval([branch({ state: "stopped", attachment: attachment() })])).toBe(
      BRANCHES_POLL_MS.settled
    )
    expect(branchesPollInterval([branch({ wanted: "stopped", state: "stopped" })])).toBe(
      BRANCHES_POLL_MS.settled
    )
  })
})

describe("Console › Branches", () => {
  test("says what a branch is and the one next step when there is none", () => {
    const { view } = renderPage(listOf([]))

    expect(view.getByText("No branches yet")).toBeDefined()
    expect(view.getByRole("button", { name: "New branch" })).toBeDefined()
  })

  test("says what production lacks, and how to add it, before branches can run", () => {
    const { view } = renderPage(
      listOf([], { unavailable: { code: "source", message: "the project's repository" } })
    )

    expect(view.getByText("Branches aren't set up yet")).toBeDefined()
    expect(view.getByText('source: { repository: "your-org/your-repo" },')).toBeDefined()
    expect(view.getByRole("link", { name: "Setup guide" }).getAttribute("href")).toBe(
      "https://docs.sixb.ai/deployment/branches"
    )
    expect(view.queryByRole("button", { name: "New branch" })).toBeNull()
  })

  // A branch's copy of production's objects is a schema of production's database, which a role of
  // its own reads: production's login must be allowed to create it. Guard check: drop CREATEROLE
  // from the `storage` line of `setup` (`messages.ts`).
  test("asks for PostgreSQL with a login that may create roles", () => {
    const { view } = renderPage(
      listOf([], {
        unavailable: { code: "storage", message: "production's storage to branch its objects" },
      })
    )

    expect(
      view.getByText(/signed in with a login that may create roles \(CREATEROLE\)/)
    ).toBeDefined()
    expect(
      view.getByText(
        "storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),"
      )
    ).toBeDefined()
  })

  // smolvm serves branches on production's loopback: Open would lead nowhere. Red check: drop the
  // `preview-domain` case from `branchesUnavailable` (`core/branches/hosting.ts`), and the worker
  // test that asks for it fails; drop its line from `setup`, and this one does.
  test("asks for a preview domain when the machines can't be reached", () => {
    const { view } = renderPage(
      listOf([], { unavailable: { code: "preview-domain", message: "a preview domain" } })
    )

    expect(
      view.getByText(
        "These machines can only be reached from production's own server. Give branches a web address of their own in sixb.config.ts:"
      )
    ).toBeDefined()
    expect(
      view.getByText(
        'source: { repository: "your-org/your-repo", previewDomain: "your-preview.dev" },'
      )
    ).toBeDefined()
  })

  // A provider that cannot run branches once read "Add one in sixb.config.ts", as if none were
  // there. Guard check: answer `sandboxes` for it in `branchesUnavailable`
  // (`core/branches/hosting.ts`), and the worker's tests fail; drop its line from `setup`, and
  // this one does.
  test("says the machine provider configured can't run branches, and which can", () => {
    const { view } = renderPage(
      listOf([], {
        unavailable: { code: "sandbox-provider", message: "a sandbox provider that runs branches" },
      })
    )

    expect(
      view.getByText(
        "The machine provider in sixb.config.ts can't run branches: use @sixb/sandboxes-vercel, or @sixb/sandboxes-smolvm for a public repository."
      )
    ).toBeDefined()
    expect(view.getByText("sandboxes: new VercelSandboxFactory({ credentials }),")).toBeDefined()
  })

  // Hiding the page protects no data: the page says why there is nothing, rather than leave.
  test("tells someone without the grant that they don't have access", () => {
    const { view } = renderPage(listOf([branch()]), "/console/branches", {
      branches: false,
    })

    expect(view.getByText("You don't have access to Branches. Ask a project admin.")).toBeDefined()
    expect(view.queryByText("feature/route-planner")).toBeNull()
  })

  // A refusal is no outage: nothing to try again.
  test("offers to try again after a failure, never after a refusal", async () => {
    answerWith(() => Response.json({ error: "Forbidden" }, { status: 403 }))
    const denied = renderPage(null)
    expect(
      await denied.view.findByText("You don't have access to Branches. Ask a project admin.")
    ).toBeDefined()
    expect(denied.view.queryByRole("button", { name: "Try again" })).toBeNull()
    denied.view.unmount()

    answerWith(() =>
      Response.json({ error: "The database didn't answer in time." }, { status: 500 })
    )
    const failed = renderPage(null)
    expect(await failed.view.findByText("The database didn't answer in time.")).toBeDefined()
    expect(failed.view.getByRole("button", { name: "Try again" })).toBeDefined()
  })

  test("lists each branch with its status, data age and who opened it", () => {
    const { view } = renderPage(
      listOf([branch(), branch({ name: "fix/driver-hours", wanted: "stopped", state: "stopped" })])
    )

    // The pill is drawn twice, beside the name and, on a phone, before the facts: CSS shows one.
    const ready = within(rowOf(view, "feature/route-planner"))
    expect(ready.getAllByText("Ready")).toHaveLength(2)
    expect(ready.getByText("Production data from 2 hours ago")).toBeDefined()
    expect(ready.getAllByText("Created by you").length).toBeGreaterThan(0)
    expect(ready.getByText("Last opened 5 minutes ago")).toBeDefined()
    // A fact that doesn't fit on a wide screen drops out whole: the tooltip keeps them all.
    expect(
      rowOf(view, "feature/route-planner")
        .querySelector("[title*='Last opened']")
        ?.getAttribute("title")
    ).toBe("Production data from 2 hours ago · Created by you · Last opened 5 minutes ago")
    expect(ready.getByRole("button", { name: "Open" })).toBeDefined()

    // Its data is there: only its sandbox doesn't run. Red check: put "Stopped" back as
    // `status.stopped` (`messages.ts`).
    const stopped = within(rowOf(view, "fix/driver-hours"))
    expect(stopped.getAllByText("Not running")).toHaveLength(2)
    expect(stopped.getByText("Production data from 2 hours ago")).toBeDefined()
    expect(stopped.queryByText(/Last opened/)).toBeNull()
    expect(stopped.getByRole("button", { name: "Start" })).toBeDefined()
  })

  // `sixb dev --branch` runs it on someone's computer: nothing to open here meanwhile.
  // Red check: drop the `attached` case from `branchStatus`.
  test("says whose computer runs a branch, and offers nothing to open meanwhile", async () => {
    answerWith((request) =>
      request.url.includes("usr_sam")
        ? Response.json({
            id: "usr_sam",
            email: "sam@northline.test",
            displayName: "Sam Ortiz",
            status: "active",
          })
        : Response.json(listOf([]))
    )
    const { view } = renderPage(
      listOf([
        branch({ state: "stopped", attachment: attachment("usr_sam") }),
        branch({ name: "fix/driver-hours", state: "stopped", attachment: attachment() }),
      ])
    )

    const sams = within(rowOf(view, "feature/route-planner"))
    expect(await sams.findAllByText("On Sam Ortiz's computer")).toHaveLength(2)
    expect(
      sams.getByText(
        "Sam Ortiz is running this branch on their computer. Its preview comes back when they stop."
      )
    ).toBeDefined()
    expect(sams.queryByRole("button", { name: "Open" })).toBeNull()
    expect(sams.queryByRole("button", { name: "Start" })).toBeNull()

    const mine = within(rowOf(view, "fix/driver-hours"))
    expect(mine.getAllByText("On your computer")).toHaveLength(2)
    expect(
      mine.getByText(
        "You're running this branch on your computer (ada-macbook). Its preview comes back when you stop."
      )
    ).toBeDefined()

    // The Console can't reach a computer: `sixb preview` signs its owner in there. Nobody else
    // can reach it, so only the owner is told. Red check: drop `holder.mine` from the condition
    // in `BranchRow`, and Sam's row offers Ada a command that opens nothing.
    expect(mine.getByText("To open it, run this in the project on your computer:")).toBeDefined()
    expect(mine.getByText("sixb preview fix/driver-hours")).toBeDefined()
    expect(sams.queryByText(/sixb preview/)).toBeNull()
  })

  // Managing branches doesn't take the member directory: someone who can't read Sam's name read
  // their user id instead. Red check: fall back to `userId` in `useAttachedBy`.
  test("names the machine where the directory gives no name for its person", async () => {
    answerWith((request) =>
      request.url.includes("usr_sam")
        ? Response.json({ error: "Forbidden" }, { status: 403 })
        : Response.json(listOf([]))
    )
    const { view } = renderPage(
      listOf([
        branch({ state: "stopped", attachment: { ...attachment("usr_sam"), machine: "sam-mbp" } }),
      ])
    )

    const sams = within(rowOf(view, "feature/route-planner"))
    expect(await sams.findAllByText("On sam-mbp")).toHaveLength(2)
    expect(
      sams.getByText("This branch is running on sam-mbp. Its preview comes back when they stop.")
    ).toBeDefined()
    expect(sams.queryByText(/usr_sam/)).toBeNull()
  })

  // Right after Refresh, the pill still named the computer: the click seemed to do nothing. Red
  // check: read `holder.pill` for "releasing" too in `BranchRow`'s `label`. Or read
  // `branch.attachment` alone for `lease`: the row names no one's computer.
  test("says a refresh is pending, and whose computer it waits for", async () => {
    answerWith((request) =>
      request.url.includes("usr_sam")
        ? Response.json({
            id: "usr_sam",
            email: "sam@northline.test",
            displayName: "Sam Ortiz",
            status: "active",
          })
        : Response.json(listOf([]))
    )
    const refreshed = { state: "stopped", data: COPYING, openedAt: ago(5_000) } as const
    const { view } = renderPage(
      listOf([
        branch({ ...refreshed, revokedAttachment: attachment("usr_sam") }),
        branch({ ...refreshed, name: "fix/driver-hours", revokedAttachment: attachment() }),
      ])
    )

    const sams = within(rowOf(view, "feature/route-planner"))
    expect(
      await sams.findByText(
        "The refresh waits for Sam Ortiz's computer to stop running this branch, within a minute."
      )
    ).toBeDefined()
    expect(sams.getAllByText("Refresh pending")).toHaveLength(2)
    expect(sams.queryByText("On Sam Ortiz's computer")).toBeNull()
    expect(sams.queryByText("Not running")).toBeNull()
    expect(sams.queryByRole("button", { name: "Start" })).toBeNull()
    expect(sams.queryByRole("button", { name: "Open" })).toBeNull()

    const mine = within(rowOf(view, "fix/driver-hours"))
    expect(mine.getAllByText("Refresh pending")).toHaveLength(2)
    expect(
      mine.getByText(
        "The refresh waits for your computer (ada-macbook) to stop running this branch, within a minute."
      )
    ).toBeDefined()
  })

  // A stop asks the sandbox to stop, and leaves a computer that runs the branch alone: nothing is
  // lost, so nothing asks first. Red check: open a dialog in `onStop` while `branch.attachment` is
  // set, as before, and the stop never goes out.
  test("stops a branch at once, even while a computer runs it", async () => {
    const seen = answerWith((request) =>
      request.method === "POST"
        ? Response.json(branch({ wanted: "stopped", attachment: attachment() }), { status: 202 })
        : Response.json(listOf([]))
    )
    const { view } = renderPage(listOf([branch({ state: "stopped", attachment: attachment() })]))

    fireEvent.pointerDown(view.getByRole("button", { name: "More for feature/route-planner" }), {
      button: 0,
      ctrlKey: false,
    })
    fireEvent.click(await view.findByRole("menuitem", { name: "Stop" }))

    await waitFor(() => expect(asked(seen)).toEqual(["/api/branches/stop"]))
    expect(await seen.find((request) => request.method === "POST")!.json()).toEqual({
      name: "feature/route-planner",
    })
    expect(view.queryByRole("alertdialog")).toBeNull()
  })

  test("shows the steps of a branch starting, the current one marked", () => {
    const { view } = renderPage(
      listOf([
        branch({ state: "stopped", data: COPYING, openedAt: ago(10_000) }),
        branch({ name: "fix/driver-hours", wanted: "stopped", state: "stopped", data: COPYING }),
      ])
    )

    const starting = within(rowOf(view, "feature/route-planner"))
    const steps = starting.getByRole("list", { name: "Progress" })
    expect(
      within(steps)
        .getAllByRole("listitem")
        .map((item) => item.textContent)
    ).toEqual([
      "Copying data(In progress)",
      "Preparing machine(Not started)",
      "Starting the app(Not started)",
    ])
    expect(starting.getByText("Copying production's data…")).toBeDefined()
    // Nothing to open yet: the steps say how far it is.
    expect(starting.queryByRole("button", { name: "Open" })).toBeNull()

    // Its data alone is on its way: no sandbox steps to walk.
    const copying = within(rowOf(view, "fix/driver-hours"))
    expect(copying.getByText("Copying production's data…")).toBeDefined()
    expect(copying.queryByRole("list", { name: "Progress" })).toBeNull()
  })

  // A branch nothing picks up would otherwise spin forever. Its worker may be busy, restarting or
  // missing: the page says what it knows, a wait, and what to check. Removal proof: drop
  // "waiting" from `branchStatus`, and the page spins on with no word on why.
  test("says a branch waits for a free worker, and what to check if it lasts", () => {
    const { view } = renderPage(
      listOf([
        branch({ state: "stopped", data: COPYING, claimed: false, openedAt: ago(5 * 60_000) }),
      ])
    )

    expect(view.getAllByText("Waiting")).toHaveLength(2)
    expect(
      view.getByText(
        "Waiting for a free worker: the branch carries on as soon as one is free. If it keeps waiting, ask a developer to check the branch worker:"
      )
    ).toBeDefined()
    expect(view.getByText("sixb serve worker --branches")).toBeDefined()
    expect(view.container.querySelector("[class*='animate-spin']")).toBeNull()
  })

  // Production wrote the branch's times on its own clock: a browser five minutes ahead once said a
  // branch opened 10 s before was waiting. Red check: read `Date.now()` rather than the list's
  // `now` in `ConsoleBranchesPage`.
  test("measures a wait on production's clock, not the browser's", () => {
    const openedAt = ago(5 * 60_000)
    const { view } = renderPage(
      listOf([branch({ state: "stopped", claimed: false, openedAt })], {
        now: new Date(Date.parse(openedAt) + 10_000).toISOString(),
      })
    )

    expect(view.getAllByText("Starting")).toHaveLength(2)
    expect(view.queryByText("Waiting")).toBeNull()
  })

  // The worker's last read of the repository failed: someone has to act, and nothing is on its
  // way. The row says so at once, as needing attention, rather than wait a minute and blame a
  // worker. Red check: drop the `remoteError` case from `branchStatus` (`branches.tsx`).
  test("says at once when production can't read the repository, and that the branch waits", () => {
    const { view } = renderPage(
      listOf([
        branch({
          state: "stopped",
          openedAt: ago(5_000),
          remoteError: "fatal: could not read Username for 'https://github.com'",
        }),
      ])
    )

    expect(view.getAllByText("Needs attention")).toHaveLength(2)
    expect(view.getByText("Production can't read the git repository.")).toBeDefined()
    // It stays wanted: the next read that succeeds starts it, with nothing to press meanwhile.
    expect(
      view.getByText(
        "Check that production may read it. The branch starts by itself as soon as it can."
      )
    ).toBeDefined()
    expect(view.queryByRole("button", { name: "Try again" })).toBeNull()
    expect(view.queryByRole("list", { name: "Progress" })).toBeNull()
    expect(view.queryByText("sixb serve worker --branches")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Details" }))
    expect(view.getByText("fatal: could not read Username for 'https://github.com'")).toBeDefined()
  })

  // Five branches waiting once said the same thing five times. Red check: show the callout under
  // every waiting row (`workerHint` in `ConsoleBranchesPage`).
  test("says once, above the list, that several branches wait for a free worker", () => {
    const waiting = (name: string) =>
      branch({ name, state: "stopped", data: COPYING, claimed: false, openedAt: ago(5 * 60_000) })
    const { view } = renderPage(listOf([waiting("feature/a"), waiting("feature/b")]))

    expect(view.getAllByText(/waiting for a free worker/)).toHaveLength(1)
    expect(view.getByText(/^2 branches are waiting for a free worker/)).toBeDefined()
    expect(view.getAllByText("sixb serve worker --branches")).toHaveLength(1)
  })

  // A branch stopped at its time limit keeps its data: Start comes first, and Refresh waits in the
  // menu.
  test("offers Start on a branch that stopped at its time limit, saying so", async () => {
    const { view } = renderPage(
      listOf([
        branch({
          wanted: "stopped",
          state: "stopped",
          // As production words it: the Console says it in its own words.
          notices: [{ code: "machine-ended", message: "The branch's sandbox reached its limit." }],
        }),
      ])
    )

    expect(
      view.getByText("This branch stopped at its time limit. Start it to keep going.")
    ).toBeDefined()
    expect(view.getByRole("button", { name: "Start" })).toBeDefined()

    await act(async () => {
      fireEvent.pointerDown(view.getByRole("button", { name: "More for feature/route-planner" }), {
        button: 0,
        ctrlKey: false,
        pointerType: "mouse",
      })
    })
    expect(view.getByRole("menuitem", { name: "Refresh from production…" })).toBeDefined()
  })

  // Removal proof: drop the toast from the status effect, and a branch turns ready unseen.
  test("says when a branch it was watching is ready, and offers to open it", async () => {
    const starting = branch({ state: "starting", openedAt: ago(10_000) })
    const { view, queryClient } = renderPage(listOf([starting]))

    act(() => {
      queryClient.setQueryData(listBranchesQueryKey(), listOf([{ ...starting, state: "ready" }]))
    })

    expect(await view.findByText("feature/route-planner: Ready")).toBeDefined()
    expect(await view.findByText("feature/route-planner is ready")).toBeDefined()
  })

  test("says what needs attention first, with the error folded under Details", () => {
    const { view } = renderPage(
      listOf([
        branch({
          state: "failed",
          error: { message: "SyntaxError: Unexpected token '}'", file: "ontology/route.ts" },
        }),
      ])
    )

    expect(view.getAllByText("Needs attention")).toHaveLength(2)
    expect(view.getByText("The branch's code didn't start.")).toBeDefined()
    expect(view.getByText("ontology/route.ts")).toBeDefined()
    expect(view.queryByText("SyntaxError: Unexpected token '}'")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Details" }))
    expect(view.getByText("SyntaxError: Unexpected token '}'")).toBeDefined()
  })

  // The banner of a branch's app links here: the page asks, rather than refreshing on a link.
  test("asks before a refresh, saying what is lost, and refreshes once confirmed", async () => {
    const seen = answerWith((request) =>
      request.method === "POST"
        ? Response.json(branch({ data: COPYING, openedAt: ago(0) }), { status: 202 })
        : Response.json(listOf([branch()]))
    )
    const { view } = renderPage(
      listOf([branch()]),
      "/console/branches?branch=feature%2Froute-planner&refresh=1"
    )

    const dialog = await view.findByRole("alertdialog")
    expect(within(dialog).getByRole("heading").textContent).toBe(
      "Refresh feature/route-planner from production?"
    )
    expect(
      within(dialog).getByText(
        "The branch gets production's data as it is now. Changes made on this branch's data are lost. The git branch and its code aren't touched."
      )
    ).toBeDefined()

    fireEvent.click(within(dialog).getByRole("button", { name: "Refresh" }))
    await waitFor(() =>
      expect(seen.some((request) => request.url.endsWith("/api/branches/refresh"))).toBe(true)
    )
    const refresh = seen.find((request) => request.url.endsWith("/api/branches/refresh"))!
    expect(await refresh.json()).toEqual({ name: "feature/route-planner" })
  })

  // The remote never had it: production failed it before any worker took it up. Try again starts
  // it once it is pushed. Red check: drop the `neverPushed` case from `NeedsAttention`, and the
  // row only says the branch couldn't start.
  test("says a branch the repository doesn't have yet is to be pushed, then tried again", () => {
    const { view } = renderPage(
      listOf([
        branch({
          wanted: "stopped",
          state: "failed",
          remoteCommit: null,
          error: { message: "There is no branch 'feature/route-planner' on the repository." },
        }),
      ])
    )

    expect(view.getByText("This branch isn't in the git repository yet.")).toBeDefined()
    expect(view.getByText("Push it, then try again.")).toBeDefined()
    expect(view.getByRole("button", { name: "Try again" })).toBeDefined()
  })

  // Production couldn't branch its data: nothing runs on it until the copy is asked again, which
  // creating the branch again does, sandbox or not. Red check: drop the `data.state === "failed"`
  // button from `BranchRow`, and Try again starts the branch, which leaves its copy failed.
  test("says production's data couldn't be copied, and asks for the copy again", async () => {
    const failed = branch({ wanted: "stopped", state: "stopped", data: COPY_FAILED })
    const seen = answerWith((request) =>
      request.method === "POST"
        ? Response.json(branch({ wanted: "stopped", state: "stopped", data: COPYING }), {
            status: 202,
          })
        : Response.json(listOf([failed]))
    )
    const { view } = renderPage(listOf([failed]))

    expect(view.getAllByText("Needs attention")).toHaveLength(2)
    expect(view.getByText("Production's data couldn't be copied.")).toBeDefined()
    expect(view.getByText("Try again. If it fails again, the details say why.")).toBeDefined()
    expect(view.getByText("No data yet")).toBeDefined()

    fireEvent.click(view.getByRole("button", { name: "Details" }))
    expect(view.getByText(COPY_FAILED.error)).toBeDefined()

    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(asked(seen)).toEqual(["/api/branches"]))
    expect(await seen.find((request) => request.method === "POST")!.json()).toEqual({
      name: "feature/route-planner",
    })
  })

  // The worker deletes a branch nobody used for 14 days, data and all: counted from its last use,
  // which may come long after it was last started. Red check: read `openedAt` rather than
  // `lastSeenAt` in `useExpiry`.
  test("says when a branch nobody uses is deleted", () => {
    const { view } = renderPage(
      listOf([
        branch({
          wanted: "stopped",
          state: "stopped",
          openedAt: ago(20 * 24 * 60 * 60_000),
          lastSeenAt: ago(4 * 24 * 60 * 60_000),
        }),
        branch({
          name: "fix/driver-hours",
          wanted: "stopped",
          state: "stopped",
          openedAt: ago(20 * 24 * 60 * 60_000),
          lastSeenAt: ago(BRANCH_UNUSED_MS),
        }),
        branch({ name: "feature/ready" }),
      ])
    )

    expect(
      within(rowOf(view, "feature/route-planner")).getByText(
        "It's deleted in 10 days unless someone uses it."
      )
    ).toBeDefined()
    expect(
      within(rowOf(view, "fix/driver-hours")).getByText("It's deleted soon unless someone uses it.")
    ).toBeDefined()
    expect(rowOf(view, "feature/ready").textContent).not.toContain("It's deleted")
  })

  // A branch is its data first: creating one branches production's data, and its preview starts
  // after, unless asked not to. Red checks: start the checkbox unticked in `NewBranchDialog` (its
  // initial state and its reset), and a new branch no longer starts by default; start whatever it
  // says in `onSubmit` (`ConsoleBranchesPage`), and an unticked one starts too.
  test("creates a branch, then starts its preview unless asked not to", async () => {
    const seen = answerWith(created)
    const { view } = renderPage(listOf([]))

    const first = await newBranchDialog(view, "feature/route-planner")
    const start = first.getByRole("checkbox", { name: /Start its preview/ })
    expect(start.getAttribute("aria-checked")).toBe("true")
    await createBranch(view)
    expect(asked(seen)).toEqual(["/api/branches", "/api/branches/start"])
    for (const request of seen.filter((request) => request.method === "POST")) {
      expect(await request.json()).toEqual({ name: "feature/route-planner" })
    }

    seen.length = 0
    const second = await newBranchDialog(view, "fix/driver-hours")
    fireEvent.click(second.getByRole("checkbox", { name: /Start its preview/ }))
    expect(
      second.getByRole("checkbox", { name: /Start its preview/ }).getAttribute("aria-checked")
    ).toBe("false")
    await createBranch(view)
    expect(asked(seen)).toEqual(["/api/branches"])
  })

  // Without a sandbox a branch runs on a computer only: there is no preview to start, and asking
  // for one would be refused. The page says so before its first branch too. Red checks: pass
  // `canStart` as true to `NewBranchDialog`; show `SandboxNeeded` above a list with branches only.
  test("only creates a branch where production can't run its preview", async () => {
    const seen = answerWith(created)
    const { view } = renderPage(listOf([], { sandboxUnavailable: SANDBOX_UNAVAILABLE }))
    expect(view.getAllByText("Previews aren't set up")).toHaveLength(1)

    const dialog = await newBranchDialog(view, "feature/route-planner")
    expect(dialog.queryByRole("checkbox")).toBeNull()
    await createBranch(view)
    expect(asked(seen)).toEqual(["/api/branches"])
  })

  // A branch still runs on a computer when production has no sandbox for it: the page says how,
  // once above the list, and offers no Start production would refuse. Red checks: drop
  // `SandboxNeeded` from `ConsoleBranchesPage`; pass `canStart` as true to `BranchRow`.
  test("says previews aren't set up, above the list, and offers no Start", () => {
    const { view } = renderPage(
      listOf(
        [
          branch({ wanted: "stopped", state: "stopped" }),
          branch({ name: "fix/driver-hours", wanted: "stopped", state: "stopped" }),
        ],
        { sandboxUnavailable: SANDBOX_UNAVAILABLE }
      )
    )

    const text = view.container.textContent ?? ""
    expect(view.getAllByText("Previews aren't set up")).toHaveLength(1)
    expect(text.indexOf("Previews aren't set up")).toBeLessThan(
      text.indexOf("feature/route-planner")
    )
    expect(
      view.getByText("Each branch runs on a machine of its own. Add one in sixb.config.ts:")
    ).toBeDefined()
    expect(view.getByText("sandboxes: new VercelSandboxFactory({ credentials }),")).toBeDefined()
    expect(
      view.getByText("Meanwhile, run a branch on your computer with sixb dev --branch.")
    ).toBeDefined()

    expect(view.getAllByText("Not running")).toHaveLength(4)
    expect(view.queryByRole("button", { name: "Start" })).toBeNull()
  })

  // The tab opens on the click, or the browser blocks it, and only then is the person signed in.
  // The branch's page gets no handle on the Console's tab. Removal proof: open the tab after the
  // sign-in answers, and `window.open` is called outside the click.
  test("opens a ready branch in a new tab, signed in through production", async () => {
    let answer!: (response: Response) => void
    const signedIn = new Promise<Response>((resolve) => {
      answer = resolve
    })
    const seen = answerWith((request) =>
      request.url.endsWith("/api/branches/sign-in") ? signedIn : Response.json({})
    )
    const tab = {
      opener: {} as unknown,
      closed: false,
      document: browser.document,
      location: { replace: mock((_url: string) => {}) },
      close: mock(() => {}),
      matchMedia: () => ({ matches: false }),
    }
    const open = mock(() => tab)
    const original = browser.open
    ;(browser as unknown as { open: typeof open }).open = open
    try {
      const { view } = renderPage(listOf([branch()]))
      fireEvent.click(view.getByRole("button", { name: "Open" }))
      expect(open).toHaveBeenCalledTimes(1)

      await act(async () => {
        answer(Response.json({ url: "https://feature-route-planner.northline-preview.test/x" }))
      })
      await waitFor(() => expect(tab.location.replace).toHaveBeenCalled())
      expect(tab.location.replace.mock.calls[0]?.[0]).toBe(
        "https://feature-route-planner.northline-preview.test/x"
      )
      expect(tab.opener).toBeNull()
      expect(await seen[0]?.json()).toEqual({ name: "feature/route-planner" })
    } finally {
      ;(browser as unknown as { open: typeof original }).open = original
    }
  })
})

describe("the branch bar", () => {
  function renderBanner(
    project: unknown,
    access: { readonly branches: boolean } = { branches: true }
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
    })
    queryClient.setQueryData(getProjectInfoQueryKey(), project)
    queryClient.setQueryData(getAuthSessionQueryKey(), {
      authenticated: true,
      user: ada,
      access: {
        members: false,
        serviceAccounts: false,
        usage: false,
        activity: false,
        console: true,
        logs: false,
        branches: access.branches,
      },
      session: { id: "ses_1", expiresAt: ago(-60 * 60_000) },
    })
    return render(
      <QueryClientProvider client={queryClient}>
        <BranchBanner />
      </QueryClientProvider>
    )
  }

  test("draws nothing in production", () => {
    const view = renderBanner({ id: "northline", locale: "en", timeZone: "UTC" })
    expect(view.container.innerHTML).toBe("")
  })

  test("names the branch and its data's age, with Refresh and the way back to production", () => {
    const view = renderBanner({
      id: "northline",
      locale: "en",
      timeZone: "UTC",
      branch: {
        name: "feature/route-planner",
        dataTakenAt: ago(2 * 60 * 60_000),
        productionUrl: "https://app.northline.test",
        onThisComputer: false,
      },
    })

    const bar = view.getByRole("complementary", { name: "Branch feature/route-planner" })
    expect(within(bar).getByText("Production data from 2 hours ago")).toBeDefined()
    // A phone's bar says it shorter.
    expect(within(bar).getByTitle("Production data from 2 hours ago").textContent).toBe(
      "Data 2 h ago"
    )
    expect(
      within(bar)
        .getByRole("link", { name: "Refresh feature/route-planner from production" })
        .getAttribute("href")
    ).toBe("https://app.northline.test/console/branches?branch=feature%2Froute-planner&refresh=1")
    expect(within(bar).getByRole("link", { name: "Back to production" }).getAttribute("href")).toBe(
      "https://app.northline.test"
    )
  })

  // Refreshing takes the grant in production: the bar offers it to those who hold it alone.
  // Removal proof: drop `canRefresh` from `refreshUrl` (`branch-banner.tsx`).
  test("offers Refresh only to those who may refresh the branch", () => {
    const view = renderBanner(
      {
        id: "northline",
        locale: "en",
        timeZone: "UTC",
        branch: {
          name: "feature/route-planner",
          dataTakenAt: ago(2 * 60 * 60_000),
          productionUrl: "https://app.northline.test",
          onThisComputer: false,
        },
      },
      { branches: false }
    )

    expect(view.queryByRole("link", { name: /Refresh/ })).toBeNull()
    expect(view.getByRole("link", { name: "Back to production" })).toBeDefined()
  })

  // A branch on a computer knows no production app: it says where it runs, and hands over the
  // command that refreshes it. Red check: drop the `onThisComputer` cases from `BranchBar`.
  test("on a computer, says so, and how to refresh it from the project", async () => {
    const view = renderBanner({
      id: "northline",
      locale: "en",
      timeZone: "UTC",
      branch: {
        name: "feature/route-planner",
        dataTakenAt: null,
        productionUrl: null,
        onThisComputer: true,
      },
    })

    const bar = view.getByRole("complementary", { name: "Branch feature/route-planner" })
    expect(within(bar).getByText("On this computer")).toBeDefined()
    expect(view.queryAllByRole("link")).toEqual([])

    await act(async () => {
      fireEvent.click(
        within(bar).getByRole("button", { name: "Refresh feature/route-planner from production" })
      )
    })
    expect(await view.findByText("sixb branches refresh feature/route-planner")).toBeDefined()
  })

  // A hosted branch whose deployment doesn't say where production is: no way there, and no
  // command, which the person on it has no project to run in.
  test("on a branch production runs without its address, offers no way to production", () => {
    const view = renderBanner({
      id: "northline",
      locale: "en",
      timeZone: "UTC",
      branch: {
        name: "feature/route-planner",
        dataTakenAt: null,
        productionUrl: null,
        onThisComputer: false,
      },
    })

    expect(view.getAllByText("feature/route-planner").length).toBeGreaterThan(0)
    expect(view.queryByText("On this computer")).toBeNull()
    expect(view.queryAllByRole("link")).toEqual([])
    expect(view.queryByRole("button", { name: /Refresh/ })).toBeNull()
  })

  // Folded, a wide screen's tab sits at the end of the document: over the agent's and artifacts'
  // full-screen pages, which painted over it when it came before them. A phone's strip stays in
  // the page's flow, which starts below it rather than under it. Red check: return the tab in
  // place rather than through `createPortal` (`branch-banner.tsx`), or portal the strip too.
  test("folded, stays above every page, full-screen ones included", () => {
    const view = renderBanner({
      id: "northline",
      locale: "en",
      timeZone: "UTC",
      branch: {
        name: "feature/route-planner",
        dataTakenAt: null,
        productionUrl: null,
        onThisComputer: false,
      },
    })
    fireEvent.click(view.getByRole("button", { name: "Hide the branch bar" }))

    const [strip, tab] = view.getAllByRole("button", {
      name: "Show the bar of branch feature/route-planner",
    })
    expect(view.container.contains(strip ?? null)).toBe(true)
    expect(view.container.contains(tab ?? null)).toBe(false)
    expect(tab?.parentElement?.parentElement === view.baseElement).toBe(true)

    fireEvent.click(tab!)
  })

  test("folds away into a button, and stays folded for this branch", () => {
    const project = {
      id: "northline",
      locale: "en",
      timeZone: "UTC",
      branch: {
        name: "feature/route-planner",
        dataTakenAt: null,
        productionUrl: null,
        onThisComputer: false,
      },
    }
    const view = renderBanner(project)
    fireEvent.click(view.getByRole("button", { name: "Hide the branch bar" }))
    expect(view.queryByRole("complementary")).toBeNull()
    view.unmount()

    const again = renderBanner(project)
    const [show] = again.getAllByRole("button", {
      name: "Show the bar of branch feature/route-planner",
    })
    fireEvent.click(show!)
    expect(again.getByRole("complementary")).toBeDefined()
  })
})

describe("a branch's app signed out", () => {
  const signedOut = (branch: Parameters<typeof BranchSignedOut>[0]["branch"], locale = "en") =>
    render(
      <LocaleProvider locale={locale}>
        <BranchSignedOut branch={branch} />
      </LocaleProvider>
    )

  // Its supervisor's link signed one browser in, once: `sixb preview` hands another.
  test("tells the developer on a computer's branch to run sixb preview", () => {
    const view = signedOut({
      name: "feature/route-planner",
      onThisComputer: true,
      productionUrl: null,
    })

    expect(view.getByRole("heading").textContent).toBe("You're signed out of feature/route-planner")
    expect(view.getByText(/You need a new sign-in link/)).toBeDefined()
    expect(view.getByText("sixb preview feature/route-planner")).toBeDefined()
    expect(view.getByRole("button", { name: "Copy" })).toBeDefined()
    expect(view.queryByRole("link")).toBeNull()
  })

  // It renders before the app's shell: without its own theme it was light on a dark app. Red
  // check: drop the `ThemeProvider` from `BranchSignedOut`.
  test("follows the theme the app keeps", () => {
    browser.localStorage.setItem("sixb-theme", "dark")
    try {
      signedOut({ name: "feature/route-planner", onThisComputer: true, productionUrl: null })
      expect(browser.document.documentElement.classList.contains("dark")).toBe(true)
    } finally {
      browser.localStorage.removeItem("sixb-theme")
      browser.document.documentElement.classList.remove("dark", "light")
    }
  })

  test("sends a hosted branch's visitor to production's Console", () => {
    const view = signedOut({
      name: "feature/route-planner",
      onThisComputer: false,
      productionUrl: "https://app.northline.test",
    })

    expect(view.queryByText(/sixb preview/)).toBeNull()
    expect(view.getByRole("link", { name: "Open production's Console" }).getAttribute("href")).toBe(
      "https://app.northline.test/console/branches?branch=feature%2Froute-planner"
    )
  })

  test("speaks French", () => {
    const view = signedOut(
      { name: "feature/route-planner", onThisComputer: true, productionUrl: null },
      "fr"
    )

    expect(view.getByRole("heading").textContent).toBe(
      "Votre session sur feature/route-planner a pris fin"
    )
  })
})

/** Production's answers to a new branch: created, then started, then the list read again. */
function created(request: Request): Response {
  if (request.method !== "POST") return Response.json(listOf([]))

  const copying = { state: "stopped", data: COPYING } as const
  return request.url.endsWith("/api/branches/start")
    ? Response.json(branch(copying), { status: 202 })
    : Response.json(branch({ ...copying, wanted: "stopped" }), { status: 202 })
}

/** Opens New branch and names the git branch: the rest is the test's. */
async function newBranchDialog(view: ReturnType<typeof render>, name: string) {
  fireEvent.click(view.getByRole("button", { name: "New branch" }))
  const dialog = within(await view.findByRole("dialog"))
  const field = dialog.getByLabelText("Git branch")
  // React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in
  // the field that has focus.
  fireEvent.focusIn(field)
  fireEvent.input(field, { target: { value: name } })
  fireEvent.keyUp(field, { key: name.at(-1) })
  return dialog
}

/**
 * Submits New branch and waits for it to close. A start follows the create in the same callback
 * that closes it, and goes out before the next turn: what was asked is all there after it.
 */
async function createBranch(view: ReturnType<typeof render>) {
  const dialog = view.getByRole("dialog")
  fireEvent.click(within(dialog).getByRole("button", { name: "Create branch" }))
  await waitFor(() => expect(dialog.isConnected).toBe(false))
  await act(() => Bun.sleep(0))
}

/** The paths of what the page asked production to do, in order. */
function asked(seen: readonly Request[]): string[] {
  return seen
    .filter((request) => request.method === "POST")
    .map((request) => new URL(request.url).pathname)
}

function rowOf(view: ReturnType<typeof render>, name: string): HTMLElement {
  const label = view.getByText(name)
  const row = label.closest<HTMLElement>("[data-branch]")
  if (!row) throw new Error(`No row for ${name}`)
  return row
}
