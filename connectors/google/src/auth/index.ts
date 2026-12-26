import { GoogleAuthError } from "../errors"
import {
  type ApplicationDefaultClientLoader,
  createApplicationDefaultTokenSource,
} from "./application-default"
import {
  assertServiceAccountKey,
  createServiceAccountTokenSource,
  type ServiceAccountTokenSourceDeps,
} from "./service-account"
import type { GoogleAuthOptions, TokenSource } from "./types"

export type {
  GoogleAuthOptions,
  GoogleOAuthOptions,
  ServiceAccountKey,
  TokenSource,
} from "./types"

/** Test seams for credential discovery, time, and token exchange. */
interface TokenSourceDeps extends ServiceAccountTokenSourceDeps {
  readonly loadApplicationDefaultClient?: ApplicationDefaultClientLoader
}

export function createTokenSource(
  auth: GoogleAuthOptions,
  deps: TokenSourceDeps = {}
): TokenSource {
  if ("token" in auth) {
    return createResolverTokenSource(auth.token)
  }

  if ("applicationDefault" in auth) {
    if (auth.applicationDefault !== true) {
      throw new GoogleAuthError("applicationDefault must be true when ADC auth is selected.")
    }
    validateScopes(auth.scopes, "application-default")
    return createApplicationDefaultTokenSource(auth.scopes, deps.loadApplicationDefaultClient)
  }

  validateScopes(auth.scopes, "service-account")
  return createServiceAccountTokenSource(auth.serviceAccountKey, auth.scopes, auth.subject, deps)
}

/** Checked when connecting: the transport would retry a request whose token cannot be minted. */
export function assertCredentials(auth: GoogleAuthOptions): void {
  if ("serviceAccountKey" in auth) assertServiceAccountKey(auth.serviceAccountKey)
}

function createResolverTokenSource(resolve: () => string | Promise<string>): TokenSource {
  const get = async (): Promise<string> => {
    const token = await resolve()
    if (!token?.trim()) throw new GoogleAuthError("auth.token must not resolve to an empty value.")
    return token
  }
  return {
    get,
    async getRequestHeaders() {
      return new Headers({ Authorization: `Bearer ${await get()}` })
    },
    invalidate() {},
  }
}

function validateScopes(scopes: readonly string[], mode: string): void {
  if (scopes.length === 0 || scopes.some((scope) => !scope.trim())) {
    throw new GoogleAuthError(`at least one non-empty scope is required for ${mode} auth.`)
  }
}
