import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import {
  client,
  type GetAuthMembershipOptionsResponse,
  type GetAuthSessionResponse,
  type ListAuthInvitationsResponse,
  type ListAuthMembersResponse,
} from "@sixb/client"
import {
  getAuthInvitationOptionsQueryKey,
  getAuthMembershipOptionsQueryKey,
  getAuthSessionQueryKey,
  listAuthInvitationsQueryKey,
  listAuthMembersQueryKey,
  listAuthServiceAccountsQueryKey,
} from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { SectionsProvider, SettingsMembersPage } from "../src/pages"
import { installDom } from "./helpers/dom"
import { stubWebSockets } from "./helpers/offline-sockets"

installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLFormElement",
  "HTMLSelectElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "DOMRect",
  "MutationObserver",
  "ResizeObserver",
  "DocumentFragment",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
])
const originalConfig = client.getConfig()
let sockets: ReturnType<typeof stubWebSockets> | undefined
client.setConfig({ baseUrl: "https://api.sixb.test" })

// Radix picks its layout effect when it loads, a no-op without a `document`, and its menus and
// dialogs then never mount. It is given React's own for this file, and its own back after.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

beforeAll(() => {
  sockets = stubWebSockets()
})

afterEach(async () => {
  // A dialog's focus scope lets go a tick after it unmounts: unmount while the window is there.
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  sockets?.restore()
})

type Member = ListAuthMembersResponse["members"][number]

const session: GetAuthSessionResponse = {
  authenticated: true,
  user: { id: "usr_ava", email: "ava@example.com", displayName: "Ava Stone", groupIds: [] },
  access: {
    console: true,
    logs: true,
    members: true,
    serviceAccounts: false,
    usage: false,
    activity: false,
    branches: false,
  },
  session: { id: "session-1", expiresAt: "2099-10-15T00:00:00.000Z" },
}

const ava: Member = {
  user: {
    id: "usr_ava",
    email: "ava@example.com",
    displayName: "Ava Stone",
    status: "active",
    attributes: {},
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  },
  groupIds: ["staff"],
  managedGroupIds: [],
  managedAttributeIds: [],
  capabilities: {
    editProfile: true,
    changeEmail: false,
    assignGroups: true,
    suspend: false,
    reactivate: false,
  },
}

/** The project added Dana, and knows her job. */
const dana: Member = {
  ...ava,
  user: {
    ...ava.user,
    id: "usr_dana",
    email: "dana@example.com",
    displayName: "Dana Wu",
    status: "pending",
    attributes: { jobTitle: "Estimator" },
  },
  groupIds: [],
  managedAttributeIds: ["office"],
  capabilities: { ...ava.capabilities, changeEmail: true },
}

/** Cleo is invited, and will join the staff. This admin manages some groups, not all of them. */
const cleo: Member = {
  ...dana,
  user: { ...dana.user, id: "usr_cleo", email: "cleo@example.com", displayName: "Cleo Park" },
  capabilities: { ...dana.capabilities, changeEmail: false },
}

const groups = [{ id: "staff", label: "Staff" }]
const options: GetAuthMembershipOptionsResponse = {
  groups,
  serviceAccountGroups: [],
  userAttributes: [
    { id: "jobTitle", schema: "string", label: "Job title" },
    { id: "office", schema: "string", label: "Office" },
  ],
  capabilities: {
    invite: true,
    editProfiles: true,
    assignGroups: true,
    suspend: true,
    serviceAccounts: false,
  },
}
const invitations: ListAuthInvitationsResponse = {
  invitations: [
    {
      id: "inv_cleo",
      email: "cleo@example.com",
      groupIds: ["staff"],
      status: "pending",
      createdAt: "2026-10-29T00:00:00.000Z",
      updatedAt: "2026-10-29T00:00:00.000Z",
      expiresAt: "2099-11-05T00:00:00.000Z",
    },
  ],
  hasMore: false,
  total: 1,
}

function renderMembers(path = "/settings/members") {
  // Cached answers never go stale, so the page only fetches what a test changes.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  })
  queryClient.setQueryData(getAuthSessionQueryKey(), session)
  queryClient.setQueryData(getAuthMembershipOptionsQueryKey(), options)
  queryClient.setQueryData(listAuthMembersQueryKey({ query: { order: "asc", limit: "100" } }), {
    members: [dana, ava, cleo],
    hasMore: false,
    total: 3,
  })
  queryClient.setQueryData(
    listAuthInvitationsQueryKey({ query: { order: "desc", limit: "100" } }),
    invitations
  )
  queryClient.setQueryData(getAuthInvitationOptionsQueryKey(), {
    groups,
    canInviteWithoutGroups: false,
    capabilities: { createInvitation: { state: "enabled" } },
  })
  queryClient.setQueryData(listAuthServiceAccountsQueryKey(), { serviceAccounts: [] })

  return render(
    <QueryClientProvider client={queryClient}>
      <SectionsProvider>
        <MemoryRouter initialEntries={[path]}>
          <SettingsMembersPage />
        </MemoryRouter>
      </SectionsProvider>
    </QueryClientProvider>
  )
}

const names = (view: ReturnType<typeof renderMembers>) =>
  [...(view.container.textContent ?? "").matchAll(/Ava Stone|Dana Wu|Cleo Park/g)].map(
    ([name]) => name
  )
const input = (element: HTMLElement) => element as HTMLInputElement

// React loaded without a `document`, so it reads a field on the key that follows a change.
function type(field: HTMLElement, value: string) {
  field.focus()
  fireEvent.input(field, { target: { value } })
  fireEvent.keyUp(field, { key: "a" })
}

describe("members who have not signed in", () => {
  // Removal proof: keep every pending invitation in `visibleInvitations`; "Copy new link" then
  // shows twice, on Cleo and on her invitation.
  test("are one row each, after those who have, with what to do next", () => {
    const view = renderMembers()

    expect(names(view)).toEqual(["Ava Stone", "Dana Wu", "Cleo Park"])
    expect(view.getAllByRole("button", { name: "Copy new link" })).toHaveLength(1)

    fireEvent.click(view.getByRole("button", { name: "Invite" }))
    expect(input(view.getByLabelText("Email address")).value).toBe("dana@example.com")
  })

  // Removal proof: filter on `member.groupIds` alone.
  test("show under the groups their invitation will give them", () => {
    expect(names(renderMembers("/settings/members?tab=people&group=staff"))).toEqual([
      "Ava Stone",
      "Cleo Park",
    ])
  })
})

describe("editing a profile", () => {
  // Removal proof: submit every field in `EditProfileForm`; the server refuses the office, which
  // the identity provider sets.
  test("sends only what changed, and clears what was emptied", async () => {
    const sent: unknown[] = []
    client.setConfig({
      fetch: (async (request: Request) => {
        if (request.method !== "PATCH") return Response.json({ error: "unused" }, { status: 500 })
        sent.push([new URL(request.url).pathname, await request.json()])
        return Response.json({ member: dana })
      }) as typeof fetch,
    })
    const view = renderMembers()

    fireEvent.click(view.getByText("Dana Wu").closest("button") as HTMLElement)
    const sheet = within(view.getByRole("dialog"))
    expect(sheet.getByText("Not signed in yet")).toBeDefined()
    expect(sheet.getByText("Estimator")).toBeDefined()
    fireEvent.click(sheet.getAllByRole("button", { name: "Edit" })[0] as HTMLElement)

    expect(input(view.getByLabelText("Office")).disabled).toBe(true)
    const save = view.getByRole("button", { name: "Save profile" })
    expect(input(save).disabled).toBe(true)

    type(view.getByLabelText("Name"), "Dana Wood")
    type(view.getByLabelText("Job title"), " ")
    expect(input(save).disabled).toBe(false)
    fireEvent.submit(save.closest("form") as HTMLElement)

    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent).toEqual([
      ["/api/auth/members/usr_dana", { displayName: "Dana Wood", attributes: { jobTitle: null } }],
    ])
  })

  // Removal proof: leave the email editable in `EditProfileForm`; the server then refuses it.
  test("shows the email to an admin who cannot change it", () => {
    const view = renderMembers()

    fireEvent.click(view.getByText("Cleo Park").closest("button") as HTMLElement)
    const sheet = within(view.getByRole("dialog"))
    fireEvent.click(sheet.getAllByRole("button", { name: "Edit" })[0] as HTMLElement)

    expect(input(view.getByLabelText("Name")).disabled).toBe(false)
    expect(input(view.getByLabelText("Email address")).disabled).toBe(true)
    expect(view.getByText("Only an admin who manages every group can change it.")).toBeDefined()
  })

  test("leaves the name and email of someone who signed in to them", () => {
    const view = renderMembers()

    fireEvent.click(view.getByText("Ava Stone").closest("button") as HTMLElement)
    const sheet = within(view.getByRole("dialog"))
    fireEvent.click(sheet.getAllByRole("button", { name: "Edit" })[0] as HTMLElement)

    expect(view.getByLabelText("Job title")).toBeDefined()
    expect(view.queryByLabelText("Name") === null).toBe(true)
    expect(view.queryByLabelText("Email address") === null).toBe(true)
  })
})
