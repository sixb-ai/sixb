import { writeWithEvents } from "../events/log-entries"
import type { Storage } from "../storage"
import {
  type AuthStorage,
  AuthStorageError,
  type AuthStorageErrorCode,
  type CompleteSignInResult,
} from "../storage/auth"
import { signInEvents } from "./member-events"

/** Refusals that use up the link or the attempt they refuse, which stays used. */
const REFUSALS: ReadonlySet<AuthStorageErrorCode> = new Set([
  "missing_user",
  "suspended_user",
  "user_creation_not_allowed",
])

/**
 * The auth storage a strategy completes a sign-in on: what the sign-in tells the project is logged
 * in the transaction that completes it, and a strategy need not know.
 */
export function signInAuthStorage(
  host: {
    readonly projectId: string
    readonly storage: Pick<Storage, "transaction">
    readonly apiPublicOrigin: () => string | undefined
  },
  auth: AuthStorage
): AuthStorage {
  const complete = async (
    signIn: (auth: AuthStorage) => Promise<CompleteSignInResult>
  ): Promise<CompleteSignInResult> => {
    const result = await writeWithEvents(
      host,
      async (tx) => {
        if (!tx.auth) throw new Error("[Sixb] Auth storage is not configured.")
        // A refusal is not a failure: thrown here, it would give back what it used up.
        return signIn(tx.auth).catch(refusal)
      },
      (completed) =>
        completed instanceof AuthStorageError ? [] : signInEvents(completed, host.apiPublicOrigin())
    )

    if (result instanceof AuthStorageError) throw result
    return result
  }

  const completions: Pick<AuthStorage, "completeMagicLinkSignIn" | "completeOidcSignIn"> = {
    completeMagicLinkSignIn: (input) => complete((tx) => tx.completeMagicLinkSignIn(input)),
    completeOidcSignIn: (input) => complete((tx) => tx.completeOidcSignIn(input)),
  }

  return new Proxy(auth, {
    get: (target, name) => Reflect.get(name in completions ? completions : target, name),
  })
}

function refusal(error: unknown): AuthStorageError {
  if (error instanceof AuthStorageError && REFUSALS.has(error.code)) return error
  throw error
}
