import {
  CliError,
  normalizeApiUrl,
  ProfileUnansweredError,
  profileSessionStore,
  type ResolvedProfile,
  readConfig,
  resolveProfile,
  type SixbConfigFile,
  updateConfig,
} from "@sixb/cli"
import {
  createSixbClient,
  getAuthSession,
  getProjectInfo,
  getSixbSessionAccessToken,
  type SixbClient,
  type SixbSessionTokens,
  startSixbDeviceLogin,
} from "@sixb/client"
import { errorMessage } from "./errors"

/** A project the app talks to, as the person signed in to it. */
export interface Connection {
  readonly apiUrl: string
  readonly client: SixbClient
  readonly project: { readonly id: string }
  /** Who is signed in; absent where the project runs without sign-in. */
  readonly user?: { readonly id: string }
  /** The person's own credential, as an `Authorization` header, read fresh for each use. */
  authorization(): Promise<string>
}

/** Why the app cannot connect yet, and where it would. */
export interface SignedOut {
  readonly apiUrl: string
  readonly profile?: string
  readonly reason: "signed-out" | "session-ended" | "unreachable"
  readonly message?: string
}

/** A client with a profile's credential: a sign-in is refreshed as it goes, a token sent as it is. */
export function clientOf({
  apiUrl,
  profile,
  token,
  tokenSource,
}: ResolvedProfile): Pick<Connection, "client" | "authorization"> {
  if (tokenSource === "session" && profile !== undefined) {
    const store = profileSessionStore(profile)
    return {
      client: createSixbClient({ baseUrl: apiUrl, auth: { kind: "session", store } }),
      authorization: async () => {
        const access = await getSixbSessionAccessToken({ baseUrl: apiUrl, store })
        return access ? `Bearer ${access}` : ""
      },
    }
  }

  return {
    client: createSixbClient({
      baseUrl: apiUrl,
      auth: token ? { kind: "bearer", token } : { kind: "none" },
    }),
    authorization: async () => (token ? `Bearer ${token}` : ""),
  }
}

/**
 * A client with the CLI's credential, a sign-in or a token. Nobody is asked who they are first, which
 * only a sign-in answers: each route says whom it refuses.
 */
export async function signedInClient(
  input: { readonly apiUrl?: string; readonly profile?: string; readonly token?: string },
  signInFirst: (apiUrl: string, reason?: string) => Error
): Promise<Pick<Connection, "apiUrl" | "client">> {
  const resolved = await resolveProfile(input).catch((error: unknown) => {
    if (!(error instanceof CliError)) throw error
    throw signInFirst(input.apiUrl ?? "", error.message)
  })
  if (!resolved.token) throw signInFirst(resolved.source === "default" ? "" : resolved.apiUrl)

  return { apiUrl: resolved.apiUrl, client: clientOf(resolved).client }
}

/** Connect as the CLI's current profile, as every `sixb` command does. */
export async function connect(input: {
  readonly apiUrl?: string
  readonly profile?: string
  readonly token?: string
}): Promise<Connection | SignedOut> {
  let resolved: ResolvedProfile
  try {
    resolved = await resolveProfile(input)
  } catch (error) {
    if (error instanceof ProfileUnansweredError) {
      return { apiUrl: error.apiUrl, reason: "unreachable", message: error.message }
    }
    // A profile that doesn't exist, or a config nobody can read, is not a sign-in that ended.
    if (!(error instanceof CliError) || error.body.code !== "signed_out") throw error
    return { apiUrl: input.apiUrl ?? "", reason: "session-ended", message: error.message }
  }
  // Outside a project, with no instance named: there is nowhere to connect before signing in.
  if (!resolved.apiUrl) return { apiUrl: "", reason: "signed-out" }

  const profile = resolved.profile
  const { client, authorization } = clientOf(resolved)

  try {
    const [project, session] = await Promise.all([
      getProjectInfo({ client, throwOnError: true }),
      getAuthSession({ client, throwOnError: true }),
    ])
    const signedIn = session.data.authenticated ? session.data.user : undefined
    if (!session.data.authenticated && session.data.authEnabled) {
      return {
        apiUrl: resolved.apiUrl,
        ...(profile === undefined ? {} : { profile }),
        reason: "signed-out",
      }
    }
    return {
      apiUrl: resolved.apiUrl,
      client,
      project: { id: project.data.id },
      ...(signedIn ? { user: { id: signedIn.id } } : {}),
      authorization,
    }
  } catch (error) {
    const status = (error as { status?: unknown }).status
    return {
      apiUrl: resolved.apiUrl,
      ...(profile === undefined ? {} : { profile }),
      reason: status === 401 || status === 403 ? "signed-out" : "unreachable",
      message: errorMessage(error),
    }
  }
}

/**
 * The profiles signed in to `apiUrl`: the CLI's own sign-in there serves a program beside it. The one
 * `sixb` is using comes first.
 */
export async function profilesSignedInTo(apiUrl: string): Promise<readonly string[]> {
  const baseUrl = normalizeApiUrl(apiUrl)
  const { profiles, currentProfile } = await readConfig()
  return Object.entries(profiles)
    .filter(([, profile]) => profile.apiUrl === baseUrl && (profile.session || profile.token))
    .map(([name]) => name)
    .sort((a, b) => Number(b === currentProfile) - Number(a === currentProfile))
}

/** A sign-in in progress: show the code, open the page, then wait for the person to approve it. */
export interface PendingSignIn {
  readonly apiUrl: string
  readonly userCode: string
  readonly url: string
  complete(signal: AbortSignal): Promise<void>
}

/**
 * Sign this computer in to `apiUrl` with the device flow, for a program beside `sixb`, such as the
 * desktop app: the profile `sixb` is using stays as it was, and so does a profile of the same name
 * for another address.
 */
export async function startSignInBeside(
  apiUrl: string,
  clientName: string
): Promise<PendingSignIn> {
  const baseUrl = normalizeApiUrl(apiUrl)
  const login = await startSixbDeviceLogin({ baseUrl, clientName })
  return pendingSignIn(baseUrl, login, async (project, session) => {
    const nameIn = ({ profiles }: SixbConfigFile) => {
      const taken = profiles[project]
      return taken && taken.apiUrl !== baseUrl
        ? `${project}-${new URL(baseUrl).host.replace(":", "-")}`
        : project
    }
    await profileSessionStore(nameIn(await readConfig())).exclusive(() =>
      updateConfig((config) => ({
        ...config,
        profiles: {
          ...config.profiles,
          [nameIn(config)]: { apiUrl: baseUrl, projectId: project, session },
        },
      }))
    )
  })
}

function pendingSignIn(
  baseUrl: string,
  login: Awaited<ReturnType<typeof startSixbDeviceLogin>>,
  keep: (project: string, session: SixbSessionTokens) => Promise<void>
): PendingSignIn {
  return {
    apiUrl: baseUrl,
    userCode: login.userCode,
    url: login.verificationUriComplete,
    async complete(signal) {
      const session: SixbSessionTokens = await login.complete({ signal })
      const client = createSixbClient({
        baseUrl,
        auth: { kind: "bearer", token: session.accessToken },
      })
      const { data: project } = await getProjectInfo({ client, throwOnError: true })
      await keep(project.id, session)
    },
  }
}
