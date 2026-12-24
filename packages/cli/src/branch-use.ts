import { branchRunningHere } from "./branch-here"
import { type BranchesApi, machineName, productionBranches } from "./branches"
import { CliError, EXIT_API, fail } from "./output"
import {
  type ProfileBranch,
  type ProfileStoreOptions,
  requireProfile,
  resolveProfile,
  selectInstance,
  updateConfig,
} from "./profiles"
import { createInstanceApiClient } from "./run"

// `sixb use <branch>`: the CLI's instance commands go to a branch production runs instead of
// production, until `sixb use production`. The choice is the profile's, never git's. The branch
// is reached on its own origin with a branch CLI token, which production hands over for the person
// signed in, and which the CLI asks for again once it expires or the branch refuses it; or, while
// `sixb dev --branch` runs it on this computer, on the local runtime, which needs none.

/** How long before its end a token is asked for again, so a command never starts on a dying one. */
const RENEW_BEFORE_MS = 60_000

/** How long the branch has to trade a code for a token. */
const TOKEN_TIMEOUT_MS = 15_000

/** Where the branch trades a code for a branch CLI token (`BRANCH_HANDOVER_TOKEN_PATH`). */
const TOKEN_PATH = "/api/branch-handover/token"

/** Where an instance command sends its requests. */
export type InstanceTarget =
  | {
      readonly kind: "production"
      readonly baseUrl: string
      readonly token?: string
      /** The sign-in's next token, once production refused this one. */
      readonly renewToken?: (refused: string) => Promise<string>
    }
  | {
      readonly kind: "here"
      readonly branch: string
      readonly baseUrl: string
      /** The token `sixb dev --branch` signed you in with; none while it starts. */
      readonly token?: string
    }
  | {
      readonly kind: "branch"
      readonly branch: string
      readonly baseUrl: string
      readonly token: string
      /** A new token, once the branch refused this one. */
      readonly renewToken: () => Promise<string>
    }

/**
 * What an instance command is pointed at: production's address and sign-in, or the branch its
 * profile uses, whose sign-in is the branch's own.
 */
export interface CommandConnection {
  readonly apiUrl: string
  readonly token?: string
  readonly renewToken?: (refused: string) => Promise<string>
  readonly profile?: string
  readonly branch?: ProfileBranch
}

/** What the CLI needs of production and of the branch: the network by default. */
export interface BranchUseDependencies {
  readonly production?: (profile: string) => Promise<BranchesApi>
  readonly exchange?: typeof exchangeCode
  readonly store?: ProfileStoreOptions
}

/**
 * Where an instance command goes for `resolved`: production, unless its profile uses a branch.
 * A branch this computer runs is reached here; otherwise a token that ends within the minute is
 * asked for again first.
 */
export async function instanceTarget(
  resolved: CommandConnection,
  dependencies: BranchUseDependencies = {}
): Promise<InstanceTarget> {
  const branch = resolved.branch
  const profile = resolved.profile
  if (!branch || !profile) {
    return {
      kind: "production",
      baseUrl: resolved.apiUrl,
      ...(resolved.token ? { token: resolved.token } : {}),
      ...(resolved.renewToken ? { renewToken: resolved.renewToken } : {}),
    }
  }

  const here = await branchRunningHere(resolved.apiUrl, branch.name, dependencies.store)
  if (here) {
    return {
      kind: "here",
      branch: branch.name,
      baseUrl: here.apiOrigin,
      ...(here.token ? { token: here.token.value } : {}),
    }
  }

  const renewToken = async () => {
    const token = await mintBranchToken(profile, branch.name, dependencies)
    return token.value
  }
  const fresh =
    branch.token && Date.parse(branch.token.expiresAt) - Date.now() > RENEW_BEFORE_MS
      ? branch.token
      : await mintBranchToken(profile, branch.name, dependencies)

  return {
    kind: "branch",
    branch: branch.name,
    baseUrl: fresh.origin,
    token: fresh.value,
    renewToken,
  }
}

/**
 * A branch's failure in words about the branch: its preview's own answer while it starts
 * or is stopped, a branch gone, or the `sixb dev --branch` here not answering yet.
 */
export function branchFailure(error: unknown, target: InstanceTarget): unknown {
  if (target.kind === "production" || !(error instanceof CliError)) return error

  const { body } = error
  const back = "Run 'sixb use production' to work on production meanwhile."

  if (target.kind === "here" && body.code === "api_unreachable") {
    return new CliError(
      {
        code: "branch_unavailable",
        message: `${target.branch} runs on this computer, but its 'sixb dev --branch' doesn't answer at ${target.baseUrl}.`,
        hint: "Wait until it says it is ready, or stop it: commands then reach the branch's preview.",
      },
      EXIT_API
    )
  }
  // It answers before it signed `sixb use` in, and refuses a command that carries no token.
  if (target.kind === "here" && !target.token && body.status === 401) {
    return new CliError(
      {
        code: "branch_unavailable",
        message: `${target.branch} is still starting on this computer.`,
        hint: "Wait until its 'sixb dev --branch' says it is ready.",
      },
      EXIT_API
    )
  }
  if (target.kind !== "branch" || body.code !== "http_error") return error

  // Production's answers on the preview host (`branch-preview.ts`), in words about the branch.
  const again = "Try again in a moment: 'sixb branches' says how it stands."
  const said = (message: string, hint: string) =>
    new CliError(
      {
        code: "branch_unavailable",
        ...(body.status ? { status: body.status } : {}),
        message,
        hint,
      },
      EXIT_API
    )

  if (body.status === 404 && body.message === "No branch runs here.") {
    return said(
      `${target.branch} is no longer next to production.`,
      `Run 'sixb branches create ${target.branch}' to create it again. ${back}`
    )
  }
  if (body.status === 503 && body.message.startsWith("This branch isn't running")) {
    return said(
      `${target.branch} isn't running in its sandbox.`,
      `Run 'sixb branches start ${target.branch}' to start it. ${back}`
    )
  }
  if (body.status === 503 && body.message.startsWith("This branch's copy")) {
    return said(
      `Production could not copy its data for ${target.branch}'s preview.`,
      `Run 'sixb branches start ${target.branch}' to have it copied again. ${back}`
    )
  }
  if (body.status === 503 && body.message.startsWith("The branch is starting")) {
    return said(`${target.branch} is starting in production.`, again)
  }
  if (body.status === 502 || body.status === 504) {
    return said(`${target.branch} did not answer.`, again)
  }
  return error
}

/** What `sixb use` answers. */
export type UseResult =
  | { readonly using: "production"; readonly profile: string }
  | {
      readonly using: "branch"
      readonly profile: string
      readonly branch: string
      /** Where commands go: this computer's runtime, or the branch's origin. */
      readonly reached: "here" | "origin"
      /** Null until production says where the branch's origin is, at the next command. */
      readonly url: string | null
      readonly tokenExpiresAt: string | null
    }

/**
 * `sixb use <name>`: the profile's instance commands go to the branch from now on. A branch this
 * computer runs needs nothing more; any other is signed into now, so a refusal says so at once.
 */
export async function selectBranch(
  input: { readonly name: string; readonly profile?: string },
  dependencies: BranchUseDependencies = {}
): Promise<UseResult> {
  const resolved = await profileOf(input.profile, dependencies.store)
  const profile = resolved.profile
  const previous = resolved.branch

  const here = await branchRunningHere(resolved.apiUrl, input.name, dependencies.store)
  if (here) {
    await saveBranch(profile, { name: input.name }, dependencies.store)
    if (previous) await signOutOfBranch(previous)
    return {
      using: "branch",
      profile,
      branch: input.name,
      reached: "here",
      url: here.apiOrigin,
      tokenExpiresAt: null,
    }
  }

  // Kept only once it holds a token: a refused branch leaves the profile as it was.
  const token = await mintBranchToken(profile, input.name, dependencies, { save: false })
  await saveBranch(profile, { name: input.name, token }, dependencies.store)
  if (previous && previous.token?.value !== token.value) await signOutOfBranch(previous)

  return {
    using: "branch",
    profile,
    branch: input.name,
    reached: "origin",
    url: token.origin,
    tokenExpiresAt: token.expiresAt,
  }
}

/** `sixb use production`: back to production, the branch's token signed out. */
export async function selectProduction(
  input: { readonly profile?: string },
  dependencies: BranchUseDependencies = {}
): Promise<UseResult> {
  const resolved = await profileOf(input.profile, dependencies.store)

  await updateConfig((config) => {
    const { branch: _left, ...stored } = requireProfile(config, resolved.profile)
    return { ...config, profiles: { ...config.profiles, [resolved.profile]: stored } }
  }, dependencies.store)
  if (resolved.branch) await signOutOfBranch(resolved.branch)

  return { using: "production", profile: resolved.profile }
}

/** `sixb use`: where the profile's instance commands go now. */
export async function branchInUse(
  input: { readonly profile?: string },
  dependencies: BranchUseDependencies = {}
): Promise<UseResult> {
  const resolved = await profileOf(input.profile, dependencies.store)
  const branch = resolved.branch
  if (!branch) return { using: "production", profile: resolved.profile }

  const here = await branchRunningHere(resolved.apiUrl, branch.name, dependencies.store)
  if (here) {
    return {
      using: "branch",
      profile: resolved.profile,
      branch: branch.name,
      reached: "here",
      url: here.apiOrigin,
      tokenExpiresAt: null,
    }
  }

  // A token that ended, or none yet: the next command signs in.
  const token =
    branch.token && Date.parse(branch.token.expiresAt) > Date.now() ? branch.token : null
  return {
    using: "branch",
    profile: resolved.profile,
    branch: branch.name,
    reached: "origin",
    url: token?.origin ?? null,
    tokenExpiresAt: token?.expiresAt ?? null,
  }
}

/** The profile `sixb use` keeps its choice on, its production's address, and the branch it uses. */
interface UsedProfile {
  readonly profile: string
  readonly apiUrl: string
  readonly branch?: ProfileBranch
}

/**
 * The profile `sixb use` keeps its choice on: the one instance commands resolve, which `sixb login`
 * saved. An address given by flag or environment uses no profile, and so no branch. Its sign-in
 * is neither read nor refreshed.
 */
async function profileOf(
  profile: string | undefined,
  store: ProfileStoreOptions | undefined
): Promise<UsedProfile> {
  const selected = await selectInstance({ ...store, ...(profile ? { profile } : {}) })
  if (selected?.profile) {
    const { name, stored } = selected.profile
    return {
      profile: name,
      apiUrl: stored.apiUrl,
      ...(stored.branch ? { branch: stored.branch } : {}),
    }
  }

  const fromEnvironment = selected?.source === "environment"
  const where = fromEnvironment
    ? "SIXB_API_URL chooses where commands go here"
    : "no profile is signed in"
  fail(
    `'sixb use' keeps its choice on a profile, and ${where}.`,
    "profile_required",
    fromEnvironment
      ? "Unset SIXB_API_URL, or pass --profile <name>."
      : "Run 'sixb login <production api url>' first."
  )
}

/**
 * A new branch CLI token for the profile's person: production hands over a code with the profile's
 * own sign-in, and the branch trades it, on its own origin, for the token. Saved on the profile
 * unless `save` is false, and only while the profile still uses that branch.
 */
async function mintBranchToken(
  profile: string,
  branch: string,
  dependencies: BranchUseDependencies,
  options: { readonly save?: boolean } = {}
): Promise<NonNullable<ProfileBranch["token"]>> {
  const production = await (
    dependencies.production ?? ((name) => signedInProduction(name, dependencies.store))
  )(profile)
  const { origin, code } = await production.signInCli(branch)
  const token = await (dependencies.exchange ?? exchangeCode)({ origin, code, branch })

  if (options.save === false) return token

  let kept = false
  await updateConfig((config) => {
    const stored = requireProfile(config, profile)
    kept = stored.branch?.name === branch
    if (!kept) return config
    return {
      ...config,
      profiles: { ...config.profiles, [profile]: { ...stored, branch: { name: branch, token } } },
    }
  }, dependencies.store)

  // `sixb use` chose elsewhere meanwhile: this token serves nobody.
  if (!kept) {
    await signOutOfBranch({ name: branch, token })
    throw new CliError(
      {
        code: "branch_unavailable",
        message: `'sixb use' left ${branch} as this command ran.`,
        hint: "Run the command again: it goes where 'sixb use' now says.",
      },
      EXIT_API
    )
  }
  return token
}

/** Production's branches, signed in as the profile's person. */
async function signedInProduction(
  profile: string,
  store: ProfileStoreOptions | undefined
): Promise<BranchesApi> {
  const resolved = await resolveProfile({ ...store, profile })
  return productionBranches(
    createInstanceApiClient({
      baseUrl: resolved.apiUrl,
      ...(resolved.token ? { token: resolved.token } : {}),
      ...(resolved.renewToken ? { renewToken: resolved.renewToken } : {}),
    })
  )
}

/**
 * Trades a one-time code on the branch's origin for a branch CLI token. Nothing of production's
 * goes with it: the code is the credential.
 */
export async function exchangeCode(input: {
  readonly origin: string
  readonly code: string
  readonly branch: string
}): Promise<NonNullable<ProfileBranch["token"]>> {
  const response = await fetch(new URL(TOKEN_PATH, input.origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: input.code, clientName: `sixb use on ${machineName()}` }),
    // The origin is the branch's: it answers itself, or not at all.
    redirect: "error",
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  }).catch((error: unknown) => {
    throw new CliError(
      {
        code: "branch_unavailable",
        message: `${input.branch} did not answer at ${input.origin}: ${errorText(error)}`,
        hint: "Check that this computer reaches the branch's preview, then try again.",
      },
      EXIT_API
    )
  })

  const text = await response.text()
  const answer = parseJson(text) as { token?: unknown; expiresAt?: unknown; error?: unknown }
  if (!response.ok || typeof answer.token !== "string" || typeof answer.expiresAt !== "string") {
    // The preview's own words, when it gave some: "The branch is starting. Reload in a moment."
    // Never an answer that went through: it may hold a token.
    const words = response.ok ? "" : text.trim().slice(0, 300)
    const reason = typeof answer.error === "string" ? answer.error : words
    throw new CliError(
      {
        code: "branch_unavailable",
        status: response.status,
        message: `${input.branch} did not let this computer's commands in: ${reason || `HTTP ${response.status}`}`,
        hint: `Run 'sixb use ${input.branch}' again in a moment.`,
      },
      EXIT_API
    )
  }

  return { value: answer.token, origin: input.origin, expiresAt: answer.expiresAt }
}

/** Ends a branch's token on the branch, when it can: it ends within 4 hours anyway. */
export async function signOutOfBranch(branch: ProfileBranch): Promise<void> {
  const token = branch.token
  if (!token || Date.parse(token.expiresAt) <= Date.now()) return

  await fetch(new URL("/api/auth/sign-out", token.origin), {
    method: "POST",
    headers: { authorization: `Bearer ${token.value}` },
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  })
    .then((response) => response.body?.cancel())
    .catch(() => {})
}

async function saveBranch(
  profile: string,
  branch: ProfileBranch,
  store: ProfileStoreOptions | undefined
): Promise<void> {
  await updateConfig((config) => {
    const stored = requireProfile(config, profile)
    return { ...config, profiles: { ...config.profiles, [profile]: { ...stored, branch } } }
  }, store)
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
