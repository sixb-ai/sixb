import { type GetAuthSessionResponse, signOut } from "@sixb/client"
import { getAuthSessionOptions } from "@sixb/client/hooks"
import { type CurrentUser, createCurrentUser } from "@sixb/core/current-user"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useMemo } from "react"
import { forgetStoredPanels } from "./agent/panel-storage"
import { forgetRecentContext } from "./agent/utils/recent-context"

export type { CurrentUser }

/** Which Settings pages about the project the signed-in person may open. */
export type SessionAccess = Extract<
  GetAuthSessionResponse,
  { readonly authenticated: true }
>["access"]

/**
 * The signed-in person, or `null` when auth is off or nobody is signed in. An action's handler
 * receives the same object as `user`, so both can call one rule.
 *
 * The app loads the session before its first render and keeps it in the query cache, so inside a
 * Sixb app this returns at once instead of fetching the session again.
 */
export function useCurrentUser(): CurrentUser | null {
  const { data } = useQuery({ ...getAuthSessionOptions(), staleTime: Number.POSITIVE_INFINITY })
  const user = data?.authenticated ? data.user : null

  // Not in the query's `select`, which keeps the user it gave before when both have the same id:
  // a new name or picture would never show.
  return useMemo(() => user && createCurrentUser(user), [user])
}

/** What the signed-in person may open, or `null` when nobody is signed in. */
export function useSessionAccess(): SessionAccess | null {
  const { data } = useQuery({ ...getAuthSessionOptions(), staleTime: Number.POSITIVE_INFINITY })
  return data?.authenticated ? data.access : null
}

/**
 * Returns a function that signs out and reloads, which sends the browser to sign in again. The
 * promise rejects when the API refuses, so a button can recover.
 */
export function useSignOut(): () => Promise<void> {
  return useCallback(async () => {
    await signOut({ throwOnError: true })
    // The objects they picked with `@`, and what they had open beside their conversations, are kept
    // in this browser: the next person does not see them.
    forgetRecentContext()
    forgetStoredPanels()
    window.location.reload()
  }, [])
}
