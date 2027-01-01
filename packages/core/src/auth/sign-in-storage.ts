import { writeWithEvents } from "../events/log-entries"
import type { Storage } from "../storage"
import {
  type AuthStorage,
  AuthStorageError,
  type AuthStorageErrorCode,
  type CompleteSignInResult,
  type UserAttributeChanges,
} from "../storage/auth"
import type { UserProfileOf } from "../users"
import { signInEvents } from "./member-events"

/** Refusals that use up the link or the attempt they refuse, which stays used. */
const REFUSALS: ReadonlySet<AuthStorageErrorCode> = new Set([
  "missing_user",
  "suspended_user",
  "user_creation_not_allowed",
])

/**
 * The auth storage a strategy completes a sign-in on. It sets the attributes the claims fill, and
 * logs what the sign-in tells the project in the transaction that completes it: a strategy need not
 * know of either.
 */
export function signInAuthStorage(
  host: {
    readonly projectId: string
    readonly storage: Pick<Storage, "transaction">
    /** The attributes an identity provider's claims fill. */
    readonly providerAttributes: (claims: Readonly<Record<string, unknown>>) => UserAttributeChanges
    readonly profileOf: UserProfileOf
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
        completed instanceof AuthStorageError ? [] : signInEvents(completed, host.profileOf)
    )

    if (result instanceof AuthStorageError) throw result
    return result
  }

  const completions: Pick<AuthStorage, "completeMagicLinkSignIn" | "completeOidcSignIn"> = {
    completeMagicLinkSignIn: (input) => complete((tx) => tx.completeMagicLinkSignIn(input)),
    completeOidcSignIn: (input) => {
      const attributes = host.providerAttributes(input.claims ?? {})
      return complete((tx) => tx.completeOidcSignIn({ ...input, attributes }))
    },
  }

  return new Proxy(auth, {
    get: (target, name) => Reflect.get(name in completions ? completions : target, name),
  })
}

function refusal(error: unknown): AuthStorageError {
  if (error instanceof AuthStorageError && REFUSALS.has(error.code)) return error
  throw error
}
