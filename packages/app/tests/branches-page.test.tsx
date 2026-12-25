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
  BRANCHES_POLL_MS,
  type Branch,
  type BranchCopy,
  branchesPollInterval,
  COPY_UNUSED_MS,
  copyExpiry,
  copyWaits,
  EXPIRY_NOTICE_MS,
  sortBranches,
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
  // The bar measures itself, and its popover.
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

const DAY_MS = 24 * 60 * 60_000
const COMMIT = "9f2c1ab4".repeat(5)
const PREVIEW_URL = "https://feature-route-planner.northline-preview.test"

/** What the project's CI deployed, twenty minutes ago. */
const DEPLOYMENT: Branch["deployment"] = {
  commit: COMMIT,
  deployedAt: ago(20 * 60_000),
  deployedBy: { type: "serviceAccount", id: "sa_ci" },
}

/** A branch with its preview deployed, at the last push. */
function branch(overrides: Partial<Branch> = {}): Branch {
  return {
    name: "feature/route-planner",
    createdBy: { type: "user", id: ada.id },
    remoteCommit: COMMIT,
    deployment: DEPLOYMENT,
    previewUrl: PREVIEW_URL,
    copies: [previewCopy()],
    ...overrides,
  }
}

/** A branch people run on their computers, with no preview. */
function branchWithout(copies: readonly BranchCopy[], overrides: Partial<Branch> = {}): Branch {
  return branch({
    remoteCommit: null,
    deployment: null,
    previewUrl: null,
    copies: [...copies],
    ...overrides,
  })
}

/** The preview's copy of production, there since two hours unless it says. */
function previewCopy(
  data: BranchCopy["data"] = { state: "ready", takenAt: ago(2 * 60 * 60_000) },
  overrides: Partial<BranchCopy> = {}
): BranchCopy {
  return {
    name: "feature/route-planner@1a2b3c4d",
    branch: "feature/route-planner",
    holder: { kind: "preview" },
    requestedBy: { type: "user", id: ada.id },
    data,
    sizeBytes: null,
    runtime: null,
    createdAt: ago(3 * 60 * 60_000),
    lastUsedAt: ago(10_000),
    ...overrides,
  }
}

/** A person's copy, or their agent's: Ada's own unless it says. */
function copyOf(
  userId: string = ada.id,
  overrides: Partial<BranchCopy> & { readonly threadId?: string } = {}
): BranchCopy {
  const { threadId, ...rest } = overrides
  return {
    ...previewCopy(),
    name: `feature/route-planner@${threadId ?? userId}`,
    holder: threadId ? { kind: "agent", threadId } : { kind: "person", userId },
    requestedBy: { type: "user", id: userId },
    ...rest,
  }
}

/** Where a copy runs now. */
function runtimeOn(machine: string, userId: string = ada.id): BranchCopy["runtime"] {
  return { userId, machine, openedAt: ago(20 * 60_000) }
}

/** The member directory's answer for Sam, and an empty list for anything else. */
function directory(request: Request): Response {
  return request.url.includes("usr_sam")
    ? Response.json({
        id: "usr_sam",
        email: "sam@northline.test",
        displayName: "Sam Ortiz",
        status: "active",
      })
    : Response.json(listOf([]))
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
  return { branches, unavailable: null, now: NOW, ...overrides }
}

function renderPage(
  list: BranchList | null,
  path = "/console/branches",
  access: { readonly branches: boolean } = { branches: true },
  locale = "en"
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
      <LocaleProvider locale={locale}>
        <SectionsProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="*" element={<ConsoleBranchesPage />} />
            </Routes>
          </MemoryRouter>
        </SectionsProvider>
      </LocaleProvider>
    </QueryClientProvider>
  )
  return { view, queryClient }
}

/** A copy on its way from production, which no worker took up yet. */
const COPYING = { state: "copying", startedAt: null } as const

/** A copy a worker is making. */
const COPY_STARTED = { state: "copying", startedAt: ago(5_000) } as const

/** A copy production couldn't make. */
const COPY_FAILED = {
  state: "failed",
  error: 'permission denied for schema "branch_feature_route_planner"',
} as const

describe("a branch's copies", () => {
  // Guard checks: drop `!copy.data.startedAt` from `copyWaits` (`branches.tsx`), and a copy a worker
  // makes waits for one; read `createdAt` rather than `lastUsedAt` there, and one just asked for
  // again does.
  test("wait for a worker once none took them up for a minute", () => {
    const waits = (data: BranchCopy["data"], askedAt: string) =>
      copyWaits(previewCopy(data, { lastUsedAt: askedAt }), now)

    expect(waits(COPYING, ago(10_000))).toBe(false)
    expect(waits(COPYING, ago(WORKER_WAIT_MS + 1))).toBe(true)
    // A worker took it up: a long copy is still on its way.
    expect(waits(COPY_STARTED, ago(WORKER_WAIT_MS + 1))).toBe(false)
    expect(waits(COPY_FAILED, ago(WORKER_WAIT_MS + 1))).toBe(false)
  })

  // Guard checks: drop the deployment from `inUse` in `copyExpiry` (`branches.tsx`), and a deployed
  // preview's copy goes; read `COPY_UNUSED_MS.person` for every holder, and an agent's stays longer.
  test("are deleted when nobody runs them, a deployed preview's never", () => {
    const closeTo = (kind: keyof typeof COPY_UNUSED_MS) =>
      ago(COPY_UNUSED_MS[kind] - EXPIRY_NOTICE_MS + 60_000)
    const deletedAt = (at: Branch, copy: BranchCopy) => {
      const expiry = copyExpiry(at, copy, now)
      return expiry === null ? null : expiry - Date.parse(copy.lastUsedAt)
    }

    const alone = branchWithout([])
    const person = copyOf(ada.id, { lastUsedAt: closeTo("person") })
    const agent = copyOf(ada.id, { threadId: "thr_1", lastUsedAt: closeTo("agent") })
    const preview = previewCopy(undefined, { lastUsedAt: closeTo("preview") })
    expect(deletedAt(alone, person)).toBe(COPY_UNUSED_MS.person)
    expect(deletedAt(alone, agent)).toBe(COPY_UNUSED_MS.agent)
    expect(deletedAt(alone, preview)).toBe(COPY_UNUSED_MS.preview)

    expect(deletedAt(branch(), preview)).toBeNull()
    expect(deletedAt(alone, { ...person, runtime: runtimeOn("ada-macbook") })).toBeNull()
    expect(deletedAt(alone, { ...person, data: COPYING })).toBeNull()
    // Used this week: too far off to say.
    expect(deletedAt(alone, copyOf(ada.id, { lastUsedAt: ago(3 * DAY_MS) }))).toBeNull()
  })

  // Guard checks: return the settled interval always from `branchesPollInterval`, and a copy on its
  // way waits 15 s; drop `isLeaving(branch)` there, and a branch with no copy left stays that long.
  test("are read again every 2 s while one moves, every 15 s otherwise", () => {
    const person = (data: BranchCopy["data"]) => branchWithout([copyOf("usr_sam", { data })])

    for (const moving of [
      person(COPYING),
      person(COPY_STARTED),
      person({ state: "deleting", error: null }),
      branchWithout([]),
    ]) {
      expect(branchesPollInterval([branch(), moving])).toBe(BRANCHES_POLL_MS.moving)
    }

    for (const settled of [
      branch(),
      person(COPY_FAILED),
      branchWithout([copyOf(ada.id, { runtime: runtimeOn("ada-macbook") })]),
    ]) {
      expect(branchesPollInterval([branch(), settled])).toBe(BRANCHES_POLL_MS.settled)
    }
    expect(branchesPollInterval(undefined)).toBe(BRANCHES_POLL_MS.settled)
  })

  // Guard check: sort on `lastUsedAt` in `sortBranches`, and the rows move as people run them.
  test("put the branch someone last took one on first, and keep the order while they run", () => {
    const taken = (name: string, daysAgo: number, lastUsedAt = ago(daysAgo * DAY_MS)) =>
      branchWithout([copyOf(ada.id, { createdAt: ago(daysAgo * DAY_MS), lastUsedAt })], { name })
    const names = (branches: readonly Branch[]) => sortBranches(branches).map(({ name }) => name)

    expect(names([taken("older", 3, NOW), taken("newer", 1), taken("also-newer", 1)])).toEqual([
      "also-newer",
      "newer",
      "older",
    ])
  })
})

describe("Console › Branches", () => {
  // Branches are made from a terminal or the project's CI: the page hands over both commands.
  test("says what a branch is, and the command for each way to make one, when there is none", () => {
    const { view } = renderPage(listOf([]))

    expect(view.getByText("No branches yet")).toBeDefined()
    expect(view.getByText("sixb dev --branch")).toBeDefined()
    expect(view.getByText("sixb deploy --preview <branch>")).toBeDefined()
  })

  // A branch's copy of production's objects is a schema of production's database, which a role of
  // its own reads: production's login must be allowed to create it. Guard check: drop CREATEROLE
  // from the `storage` line of `setup` (`messages.ts`).
  test("asks for PostgreSQL with a login that may create roles, before branches can run", () => {
    const { view } = renderPage(
      listOf([], {
        unavailable: { code: "storage", message: "production's storage to branch its objects" },
      })
    )

    expect(view.getByText("Branches aren't set up yet")).toBeDefined()
    expect(
      view.getByText(/signed in with a login that may create roles \(CREATEROLE\)/)
    ).toBeDefined()
    expect(
      view.getByText(
        "storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),"
      )
    ).toBeDefined()
    expect(view.getByRole("link", { name: "Setup guide" }).getAttribute("href")).toBe(
      "https://docs.sixb.ai/deployment/branches"
    )
    expect(view.queryByText("sixb dev --branch")).toBeNull()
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

  // Guard checks: drop `deployed` from `PreviewRow`'s facts (`branches.tsx`), and nothing says what
  // the preview runs; drop the `copy.runtime` pill from `Row`, and nothing says where a copy does.
  test("lists a branch's preview, then each copy: whose, how old and where it runs", async () => {
    answerWith(directory)
    const { view } = renderPage(
      listOf([
        branch({
          copies: [
            copyOf(ada.id, { runtime: runtimeOn("ada-macbook"), sizeBytes: 8.25 * 1024 ** 3 }),
            copyOf(ada.id, { threadId: "thr_1", data: COPYING }),
            previewCopy(),
            copyOf("usr_sam", { data: { state: "ready", takenAt: ago(3 * DAY_MS) } }),
            copyOf("usr_sam", { threadId: "thr_2", data: { state: "deleting", error: null } }),
          ],
        }),
      ])
    )

    const list = copiesOf(view)
    expect(await within(list).findByText("Sam Ortiz's copy")).toBeDefined()
    expect(copyRows(list)).toEqual([
      "Preview · 9f2c1ab deployed 20 minutes ago · Production data from 2 hours ago · Open",
      "Your copy · On ada-macbook · Production data from 2 hours ago · 8.3 GB",
      "Your agent's copy (thr_1) · Copying production's data…",
      "Sam Ortiz's copy · Production data from 3 days ago",
      "Sam Ortiz's agent's copy (thr_2) · Deleting",
    ])
    expect(within(rowOf(view, "feature/route-planner")).getByText("Created by you")).toBeDefined()

    // One on its way out is not deleted twice.
    const deleted = (name: string) =>
      within(list).getByRole("button", { name }).hasAttribute("disabled")
    expect(deleted("Delete “Your copy”")).toBe(false)
    expect(deleted("Delete “Sam Ortiz's agent's copy (thr_2)”")).toBe(true)
  })

  // The preview is what others open: the row says when it isn't the branch's last push. Guard check:
  // drop the `behind` note from `PreviewRow` (`branches.tsx`).
  test("says a push is not deployed yet", () => {
    const { view } = renderPage(
      listOf([
        branch({ remoteCommit: "b".repeat(40) }),
        branch({ name: "fix/driver-hours", copies: [previewCopy()] }),
      ])
    )

    expect(copyRows(copiesOf(view))[0]).toContain("The last push, bbbbbbb, isn't deployed.")
    expect(copiesOf(view, "fix/driver-hours").textContent).not.toContain("isn't deployed")
  })

  // Only `sixb deploy --preview` asks for the preview's copy again: the row hands it over. The error
  // is folded, for whoever looks into it.
  test("says production's data couldn't be copied, and what asks for the copy again", () => {
    const { view } = renderPage(listOf([branchWithout([previewCopy(COPY_FAILED)])]))

    const list = copiesOf(view)
    expect(copyRows(list)).toEqual([
      "Preview · Needs attention · Not deployed · No data yet · Production's data couldn't be copied. Run · sixb deploy --preview feature/route-planner · to try again. · Details",
    ])
    expect(within(list).queryByRole("button", { name: "Open" })).toBeNull()

    fireEvent.click(within(list).getByRole("button", { name: "Details" }))
    expect(within(list).getByText(COPY_FAILED.error)).toBeDefined()
  })

  // A preview goes with its branch, or with `sixb deploy --destroy-preview`, which takes it off its
  // server too: its copy alone is not deleted here, or a deployed preview would lose its data.
  test("deletes a person's copy from its row, never the preview's", () => {
    const { view } = renderPage(listOf([branch({ copies: [previewCopy(), copyOf()] })]))

    expect(
      within(copiesOf(view))
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent)
    ).toEqual(["Open", "Delete “Your copy”"])
  })

  // Managing branches doesn't take the member directory: someone who can't read Sam's name once
  // read their user id instead. Red check: fall back to `userId` for `name` in `useCopyName`.
  test("names nobody where the directory gives no name for a copy's person", async () => {
    const seen = answerWith((request) =>
      request.url.includes("usr_sam")
        ? Response.json({ error: "Forbidden" }, { status: 403 })
        : Response.json(listOf([]))
    )
    const { view } = renderPage(
      listOf([
        branchWithout(
          [
            copyOf("usr_sam", { runtime: runtimeOn("sam-mbp", "usr_sam") }),
            copyOf("usr_sam", { threadId: "thr_2" }),
          ],
          { createdBy: { type: "user", id: "usr_sam" } }
        ),
      ])
    )
    await waitFor(() => expect(seen.some((request) => request.url.includes("usr_sam"))).toBe(true))
    await act(() => Bun.sleep(0))

    const list = copiesOf(view)
    expect(copyRows(list)).toEqual([
      "Someone's copy · On sam-mbp · Production data from 2 hours ago",
      "An agent's copy (thr_2) · Production data from 2 hours ago",
    ])
    expect(view.getByText("Created by someone else")).toBeDefined()
    expect(view.container.innerHTML).not.toContain("usr_sam")
  })

  // Production tries again every two minutes, so a copy it can't drop reads "Deleting" for as long
  // as that lasts. Guard check: read the error of a failed copy alone in `Row` (`branches.tsx`).
  test("says why a copy is still there after it was deleted", () => {
    const data = { state: "deleting", error: "The lake is out of reach." } as const
    const { view } = renderPage(listOf([branchWithout([copyOf(ada.id, { data })])]))

    const list = copiesOf(view)
    expect(copyRows(list)).toEqual(["Your copy · Needs attention · Deleting · Details"])
    fireEvent.click(within(list).getByRole("button", { name: "Details" }))
    expect(within(list).getByText(data.error)).toBeDefined()
  })

  // A copy nothing picks up would otherwise read as being copied forever. Its worker may be busy,
  // restarting or missing: the page says what it knows, a wait, and what to check, once however many
  // wait. Guard checks: drop `copyWaits` from `Row`, and the row says it is being copied; show
  // `WaitingForWorker` in each `BranchGroup`, and it is said twice.
  test("says copies wait for a free worker, and once what to check if it lasts", () => {
    const waiting = copyOf(ada.id, { data: COPYING, lastUsedAt: ago(5 * 60_000) })
    const { view } = renderPage(
      listOf([branchWithout([waiting]), branchWithout([waiting], { name: "fix/driver-hours" })])
    )

    expect(copyRows(copiesOf(view))).toEqual(["Your copy · Waiting for a free worker"])
    expect(
      view.getAllByText(/^Waiting for a free worker: production's data is copied/)
    ).toHaveLength(1)
    expect(view.getAllByText("sixb serve worker branches")).toHaveLength(1)
  })

  // Production wrote the copy's times on its own clock: a browser five minutes ahead once said one
  // asked for 10 s before was waiting. Guard check: read `Date.now()` rather than the list's `now`
  // in `ConsoleBranchesPage`.
  test("measures a wait on production's clock, not the browser's", () => {
    const askedAt = ago(5 * 60_000)
    const { view } = renderPage(
      listOf([branchWithout([copyOf(ada.id, { data: COPYING, lastUsedAt: askedAt })])], {
        now: new Date(Date.parse(askedAt) + 10_000).toISOString(),
      })
    )

    expect(copyRows(copiesOf(view))).toEqual(["Your copy · Copying production's data…"])
    expect(view.queryByText("sixb serve worker branches")).toBeNull()
  })

  test("says when a copy nobody runs is deleted", () => {
    const { view } = renderPage(
      listOf([
        branchWithout([copyOf(ada.id, { lastUsedAt: ago(6.5 * DAY_MS) })]),
        branchWithout([copyOf(ada.id, { lastUsedAt: ago(COPY_UNUSED_MS.person) })], {
          name: "fix/driver-hours",
        }),
      ])
    )

    expect(copyRows(copiesOf(view))[0]).toContain(
      "It's deleted in 12 hours unless someone runs it."
    )
    expect(copyRows(copiesOf(view, "fix/driver-hours"))[0]).toContain(
      "It's deleted soon unless someone runs it."
    )
  })

  // What a copy holds goes with it, and a runtime on it stops: it asks first. Guard checks: call
  // `deleteCopyMutation` from `onDelete` at once; drop `stops` from `DeleteDialog`'s description.
  test("asks before deleting a copy, naming the machine it stops, and deletes that copy alone", async () => {
    const seen = answerWith((request) =>
      request.method === "DELETE"
        ? Response.json({ deleted: true }, { status: 202 })
        : directory(request)
    )
    const sams = copyOf("usr_sam", { runtime: runtimeOn("sam-mbp", "usr_sam") })
    const { view } = renderPage(
      listOf([
        branch({
          copies: [previewCopy(), copyOf(ada.id, { runtime: runtimeOn("ada-macbook") }), sams],
        }),
      ])
    )

    fireEvent.click(await view.findByRole("button", { name: "Delete “Sam Ortiz's copy”" }))
    const dialog = within(await view.findByRole("alertdialog"))
    expect(dialog.getByRole("heading").textContent).toBe(
      "Delete “Sam Ortiz's copy” on feature/route-planner?"
    )
    expect(
      dialog.getByText(
        "Changes made on this copy's data are lost. The other copies aren't touched. The branch stops running on sam-mbp."
      )
    ).toBeDefined()
    expect(deletes(seen)).toEqual([])

    fireEvent.click(dialog.getByRole("button", { name: "Delete copy" }))
    await waitFor(() => expect(deletes(seen)).toHaveLength(1))
    const url = new URL(deletes(seen)[0] ?? "")
    expect(url.pathname).toBe("/api/branches/copies")
    expect(url.searchParams.get("copy")).toBe(sams.name)
    expect(await view.findByText("Deleting the copy")).toBeDefined()
  })

  // Deleting the branch takes everyone's copies, its preview's too: the dialog says a deployed one
  // stops, and names every computer someone works on. Guard check: drop `remove.deployed` from
  // `DeleteDialog`'s description.
  test("asks before deleting a branch, naming what it stops", async () => {
    const copies = [
      previewCopy(),
      copyOf(ada.id, { runtime: runtimeOn("ada-macbook") }),
      copyOf("usr_sam", { runtime: runtimeOn("sam-mbp", "usr_sam") }),
      copyOf(ada.id, { threadId: "thr_1" }),
    ]
    const seen = answerWith((request) =>
      request.method === "DELETE"
        ? Response.json({ deleted: true }, { status: 202 })
        : directory(request)
    )
    const { view } = renderPage(listOf([branch({ copies })]))

    fireEvent.click(view.getByRole("button", { name: "Delete feature/route-planner" }))
    const dialog = within(await view.findByRole("alertdialog"))
    expect(dialog.getByRole("heading").textContent).toBe("Delete feature/route-planner?")
    expect(
      dialog.getByText(
        "Everyone's copies on it are deleted, with the changes made on their data. The git branch and its code aren't touched. Its deployed preview stops working. The branch stops running on ada-macbook, sam-mbp."
      )
    ).toBeDefined()
    expect(deletes(seen)).toEqual([])

    fireEvent.click(dialog.getByRole("button", { name: "Delete branch" }))
    await waitFor(() => expect(deletes(seen)).toHaveLength(1))
    const url = new URL(deletes(seen)[0] ?? "")
    expect(url.pathname).toBe("/api/branches")
    expect(url.searchParams.get("name")).toBe("feature/route-planner")
  })

  test("says whose copy is whose in French", async () => {
    answerWith(directory)
    const { view } = renderPage(
      listOf([
        branch({
          copies: [
            previewCopy(),
            copyOf(ada.id, { runtime: runtimeOn("ada-macbook") }),
            copyOf("usr_sam", { threadId: "thr_2" }),
          ],
        }),
      ]),
      "/console/branches",
      { branches: true },
      "fr"
    )

    const list = view.getByRole("list", { name: "Copies sur feature/route-planner" })
    expect(await within(list).findByText("Copie de l’agent de Sam Ortiz (thr_2)")).toBeDefined()
    expect(copyRows(list)).toEqual([
      "Aperçu · 9f2c1ab déployé il y a 20 minutes · Données de production d’il y a 2 heures · Ouvrir",
      "Votre copie · Sur ada-macbook · Données de production d’il y a 2 heures",
      "Copie de l’agent de Sam Ortiz (thr_2) · Données de production d’il y a 2 heures",
    ])

    fireEvent.click(within(list).getByRole("button", { name: "Supprimer « Votre copie »" }))
    const dialog = within(await view.findByRole("alertdialog"))
    expect(dialog.getByRole("heading").textContent).toBe(
      "Supprimer « Votre copie » sur feature/route-planner ?"
    )
    expect(
      dialog.getByText(
        "Les modifications faites sur les données de cette copie sont perdues. Les autres copies ne sont pas touchées. La branche s’arrêtera sur ada-macbook."
      )
    ).toBeDefined()
  })

  // The tab opens on the click, or the browser blocks it, and only then is the person signed in.
  // The preview gets no handle on the Console's tab. Guard check: open the tab after the
  // sign-in answers, and `window.open` is called outside the click.
  test("opens a deployed preview in a new tab, signed in through production", async () => {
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
        answer(Response.json({ url: `${PREVIEW_URL}/x` }))
      })
      await waitFor(() => expect(tab.location.replace).toHaveBeenCalled())
      expect(tab.location.replace.mock.calls[0]?.[0]).toBe(`${PREVIEW_URL}/x`)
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

  test("on a deployed preview, says its data's age, how to refresh it and the way back", async () => {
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
    expect(within(bar).getByRole("link", { name: "Back to production" }).getAttribute("href")).toBe(
      "https://app.northline.test"
    )

    // Its project deploys it: the bar hands over the command.
    await act(async () => {
      fireEvent.click(
        within(bar).getByRole("button", { name: "Refresh feature/route-planner from production" })
      )
    })
    expect(
      await view.findByText("sixb deploy --preview feature/route-planner --refresh")
    ).toBeDefined()
  })

  // Refreshing takes the grant in production: the bar offers it to those who hold it alone.
  // Guard check: drop `canRefresh` from `BranchBar` (`branch-banner.tsx`).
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

    expect(view.queryByRole("button", { name: /Refresh/ })).toBeNull()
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
    expect(await view.findByText("sixb dev --branch feature/route-planner --refresh")).toBeDefined()
  })

  // A preview whose production has no app of its own has no address to go back to.
  test("on a preview that knows no address of production's, offers no way there", () => {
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

  // Its supervisor's link signed one browser in, once: `sixb preview --local` hands another. Without
  // `--local` the command opens the preview production runs: another copy, and the code last pushed.
  test("tells the developer on a computer's branch to run sixb preview --local", () => {
    const view = signedOut({
      name: "feature/route-planner",
      onThisComputer: true,
      productionUrl: null,
    })

    expect(view.getByRole("heading").textContent).toBe("You're signed out of feature/route-planner")
    expect(view.getByText(/You need a new sign-in link/)).toBeDefined()
    expect(view.getByText("sixb preview feature/route-planner --local")).toBeDefined()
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

  test("sends a preview's visitor to production's Console", () => {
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

/** The list of a branch's copies: the one every test names, unless it says. */
function copiesOf(view: ReturnType<typeof render>, name = "feature/route-planner"): HTMLElement {
  return view.getByRole("list", { name: `Copies on ${name}` })
}

/** Each copy's row as it reads: its facts, in order, without the separators between them. */
function copyRows(list: HTMLElement): string[] {
  return within(list)
    .getAllByRole("listitem")
    .map((item) => textsOf(item).join(" · "))
}

/** The text of each node that holds some, in the order it is read. */
function textsOf(node: Node): string[] {
  if (node.nodeType === 3)
    return [node.textContent?.trim() ?? ""].filter((text) => text && text !== "·")
  return [...node.childNodes].flatMap(textsOf)
}

/** The URLs of what the page asked production to delete, in order. */
function deletes(seen: readonly Request[]): string[] {
  return seen.filter((request) => request.method === "DELETE").map((request) => request.url)
}

function rowOf(view: ReturnType<typeof render>, name: string): HTMLElement {
  const label = view.getByText(name)
  const row = label.closest<HTMLElement>("[data-branch]")
  if (!row) throw new Error(`No row for ${name}`)
  return row
}
