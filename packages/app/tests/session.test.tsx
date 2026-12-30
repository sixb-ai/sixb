import { expect, test } from "bun:test"
import type { GetAuthSessionResponse } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { userRef } from "@sixb/core/ontology"
import { defineGroup } from "@sixb/core/security"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render } from "@testing-library/react"
import type { ComponentType } from "react"
import { useCurrentUser } from "../src/session"
import { installDom } from "./helpers/dom"

installDom(["document", "navigator", "Node", "Element", "HTMLElement", "Event", "MutationObserver"])

const signedIn: GetAuthSessionResponse = {
  authenticated: true,
  csrfToken: "csrf",
  user: {
    id: "user-1",
    email: "alex@example.com",
    displayName: "Alex Rivera",
    groupIds: ["admins"],
  },
  access: {
    console: true,
    logs: true,
    members: true,
    serviceAccounts: true,
    usage: true,
    activity: true,
    branches: false,
  },
  session: { id: "session-1", expiresAt: "2026-10-15T00:00:00.000Z" },
}

function Who() {
  const user = useCurrentUser()
  return (
    <output data-testid="who">{user ? `${user.displayName}|${user.groupIds}` : "nobody"}</output>
  )
}

function renderWithSession(session: GetAuthSessionResponse, Page: ComponentType = Who) {
  const queryClient = new QueryClient()
  // The generated app seeds the session it loaded before the first render the same way.
  queryClient.setQueryData(getAuthSessionQueryKey(), session)
  const fetches: string[] = []
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch")
      fetches.push(event.query.queryHash)
  })
  const page = () => (
    <QueryClientProvider client={queryClient}>
      <Page />
    </QueryClientProvider>
  )
  const view = render(page())
  return { view, fetches, rerender: () => view.rerender(page()) }
}

// Regression proof: drop `staleTime` from useCurrentUser and the mount refetches the session. The
// refetch starts in the mount effect, which render() flushes, so nothing has to wait for it.
test("useCurrentUser reads the session the app already loaded, without fetching it again", () => {
  const { view, fetches } = renderWithSession(signedIn)

  expect(view.getByTestId("who").textContent).toBe("Alex Rivera|admins")
  expect(fetches).toEqual([])
})

test("useCurrentUser answers what an action's rule asks about them", () => {
  const rules: Record<string, boolean | undefined> = {}
  function Rules() {
    const user = useCurrentUser()
    rules.self = user?.is([userRef("user-2"), userRef("user-1")])
    rules.someoneElse = user?.is(userRef("user-2"))
    rules.admins = user?.inGroup(defineGroup("admins"))
    rules.auditors = user?.inGroup(defineGroup("auditors"))
    return null
  }

  renderWithSession(signedIn, Rules)

  expect(rules).toEqual({ self: true, someoneElse: false, admins: true, auditors: false })
})

// Regression proof: drop `useMemo` from useCurrentUser, and each render returns another object,
// which reruns every effect that depends on it.
test("useCurrentUser keeps the same object from one render to the next", () => {
  const seen: unknown[] = []
  function Same() {
    seen.push(useCurrentUser())
    return null
  }

  const { rerender } = renderWithSession(signedIn, Same)
  rerender()

  expect(seen).toHaveLength(2)
  expect(seen[1]).toBe(seen[0])
})

test("useCurrentUser is null when nobody is signed in", () => {
  const { view } = renderWithSession({ authenticated: false, authEnabled: false })

  expect(view.getByTestId("who").textContent).toBe("nobody")
})
