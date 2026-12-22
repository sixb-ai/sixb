import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { withFileLock } from "./file-lock"
import { CliError, EXIT_API, fail } from "./output"
import { findProjectRoot } from "./project"
import {
  getSessionAccessToken,
  normalizeApiUrl,
  renewSessionAccessToken,
  SixbSessionEndedError,
  type SixbSessionStore,
  type SixbSessionTokens,
} from "./session"

const CONFIG_DIRECTORY_MODE = 0o700
const CONFIG_FILE_MODE = 0o600
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Where `sixb dev` serves the project's API unless told otherwise. */
const LOCAL_DEV_API_URL = "http://localhost:3000"

export interface SixbProfile {
  readonly apiUrl: string
  readonly projectId: string
  /** A personal access token, for scripts and CI (`sixb login --token-stdin`). */
  readonly token?: string
  /** The browser-approved session saved by `sixb login`. */
  readonly session?: SixbSessionTokens
  /** The branch `sixb use` sends instance commands to, instead of production. */
  readonly branch?: ProfileBranch
}

/** A branch of the profile's production, in use, and the branch CLI token it holds there. */
export interface ProfileBranch {
  readonly name: string
  /** Absent until production hands one over: a computer running the branch itself needs none. */
  readonly token?: {
    readonly value: string
    /** The branch's own origin, which the token is for. */
    readonly origin: string
    readonly expiresAt: string
  }
}

export interface SixbConfigFile {
  readonly version: 1
  readonly currentProfile?: string
  readonly profiles: Readonly<Record<string, SixbProfile>>
}

export interface ProfileStoreOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDirectory?: string
}

export interface ResolveProfileInput extends ProfileStoreOptions {
  readonly apiUrl?: string
  readonly token?: string
  readonly profile?: string
  /** The folder the command runs in, which decides the instance when nothing names one. */
  readonly cwd?: string
}

export interface ResolvedProfile {
  readonly apiUrl: string
  readonly token?: string
  readonly runId?: string
  readonly profile?: string
  readonly source:
    | "api-url-flag"
    | "profile-flag"
    | "environment"
    | "profile-environment"
    | "current-profile"
    | "default"
  readonly tokenSource?: "--token" | "SIXB_API_TOKEN" | "profile" | "session"
  /** A sign-in's next access token, once the API refused `refused`. */
  readonly renewToken?: (refused: string) => Promise<string>
}

export function resolveConfigPath(options: ProfileStoreOptions = {}): string {
  const env = options.env ?? process.env
  const configuredRoot = nonblank(env.XDG_CONFIG_HOME)
  if (configuredRoot && !isAbsolute(configuredRoot)) {
    fail("XDG_CONFIG_HOME must be an absolute path.", "invalid_config")
  }
  const root = configuredRoot ?? join(options.homeDirectory ?? homedir(), ".config")
  return join(root, "sixb", "config.json")
}

export async function readConfig(options: ProfileStoreOptions = {}): Promise<SixbConfigFile> {
  const path = resolveConfigPath(options)
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if (isFileError(error, "ENOENT")) return emptyConfig()
    throw error
  }

  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    fail(`Profile config '${path}' is not valid JSON.`, "invalid_config")
  }
  return parseConfig(value, path)
}

/**
 * Rewrites the config with what `update` makes of it. Commands take turns, so none loses what
 * another saved between its read and its write.
 */
export async function updateConfig(
  update: (config: SixbConfigFile) => SixbConfigFile,
  options: ProfileStoreOptions = {}
): Promise<SixbConfigFile> {
  const path = resolveConfigPath(options)
  const directory = dirname(path)
  await ensureConfigDirectory(directory)

  return withFileLock(`${path}.lock`, async () => {
    const config = parseConfig(update(await readConfig(options)), path)
    await writeConfig(path, config)
    return config
  })
}

async function ensureConfigDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: CONFIG_DIRECTORY_MODE })
  await chmod(directory, CONFIG_DIRECTORY_MODE)
}

/** Replaces the file whole, so a command reading it meanwhile never sees half of it. */
async function writeConfig(path: string, config: SixbConfigFile): Promise<void> {
  const temporary = join(dirname(path), `.config-${process.pid}-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: CONFIG_FILE_MODE,
    })
    await rename(temporary, path)
    await chmod(path, CONFIG_FILE_MODE)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** The instance a command talks to, before any credential is read. */
export interface SelectedInstance {
  readonly apiUrl: string
  readonly source: Exclude<ResolvedProfile["source"], "default">
  readonly profile?: { readonly name: string; readonly stored: SixbProfile }
}

/**
 * The one order every `sixb` command picks its instance in. Null when nothing names one.
 * 1. Explicit `--api-url` or `--profile`
 * 2. `SIXB_API_URL`. Not `SIXB_PUBLIC_ORIGIN`, a server setting a project's `.env` holds, which
 *    Bun loads into every command run there.
 * 3. `SIXB_PROFILE`, or the saved `currentProfile` in `~/.config/sixb/config.json`
 */
export async function selectInstance(
  input: ProfileStoreOptions & { readonly apiUrl?: string; readonly profile?: string } = {}
): Promise<SelectedInstance | null> {
  const env = input.env ?? process.env
  const saved = async (name: string, source: SelectedInstance["source"]) => {
    const stored = requireProfile(await readConfig(input), name)
    return { apiUrl: stored.apiUrl, source, profile: { name, stored } }
  }

  const apiUrlFlag = nonblank(input.apiUrl)
  if (apiUrlFlag) return { apiUrl: normalizeApiUrl(apiUrlFlag), source: "api-url-flag" }
  const profileFlag = nonblank(input.profile)
  if (profileFlag) return saved(profileFlag, "profile-flag")

  const envApiUrl = nonblank(env.SIXB_API_URL)
  if (envApiUrl) return { apiUrl: normalizeApiUrl(envApiUrl), source: "environment" }
  const envProfile = nonblank(env.SIXB_PROFILE)
  if (envProfile) return saved(envProfile, "profile-environment")

  const { currentProfile } = await readConfig(input)
  return currentProfile ? saved(currentProfile, "current-profile") : null
}

/**
 * The instance, and the credential for it: `--token`, else the profile's own, else `SIXB_API_TOKEN`
 * beside `SIXB_API_URL`. `SIXB_RUN_ID` names the acting run.
 *
 * With nothing naming an instance, a command in a Sixb project talks to that project's `sixb dev`.
 * Elsewhere it has none, and a command that needs one says how to name it.
 */
export async function resolveProfile(input: ResolveProfileInput = {}): Promise<ResolvedProfile> {
  const env = input.env ?? process.env
  const runId = nonblank(env.SIXB_RUN_ID)
  const selected = await selectInstance(input)
  const base = {
    apiUrl: selected?.apiUrl ?? (findProjectRoot(input.cwd) ? LOCAL_DEV_API_URL : ""),
    source: selected?.source ?? ("default" as const),
    ...(selected?.profile ? { profile: selected.profile.name } : {}),
    ...(runId ? { runId } : {}),
  }

  const explicitToken = nonblank(input.token)
  if (explicitToken) return { ...base, token: explicitToken, tokenSource: "--token" }
  if (selected?.profile) {
    return { ...base, ...(await profileToken(selected.profile, input)) }
  }
  const envToken = nonblank(env.SIXB_API_TOKEN)
  if (selected?.source === "environment" && envToken) {
    return { ...base, token: envToken, tokenSource: "SIXB_API_TOKEN" }
  }
  return base
}

export function requireProfile(config: SixbConfigFile, name: string): SixbProfile {
  assertProfileName(name)
  const profile = config.profiles[name]
  if (!profile) {
    fail(`Profile '${name}' does not exist.`, "profile_not_found", "sixb profile list")
  }
  return profile
}

export function assertProfileName(name: string): void {
  if (!PROFILE_NAME_PATTERN.test(name)) {
    fail("Profile names must be 1-64 characters using letters, numbers, '.', '_', or '-'.")
  }
}

export class ProfileUnansweredError extends Error {
  constructor(
    readonly apiUrl: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = "ProfileUnansweredError"
  }
}

/** The API needs a sign-in the profile no longer has, or never had, and how to sign in. */
export function signedOutOf(
  profile: string,
  apiUrl: string,
  message = `Profile '${profile}' is not signed in.`
): CliError {
  return new CliError(
    {
      code: "signed_out",
      message,
      hint: `sixb login ${apiUrl} --profile ${profile}`,
    },
    EXIT_API
  )
}

async function profileToken(
  { name, stored }: { readonly name: string; readonly stored: SixbProfile },
  options: ProfileStoreOptions
): Promise<Pick<ResolvedProfile, "token" | "tokenSource" | "renewToken">> {
  if (!stored.session) {
    return stored.token ? { token: stored.token, tokenSource: "profile" } : {}
  }
  const session = { baseUrl: stored.apiUrl, store: profileSessionStore(name, options) }
  const signedIn = async (asked: Promise<string | null>): Promise<string> => {
    const token = await asked.catch((error: unknown) => {
      if (!(error instanceof SixbSessionEndedError)) {
        throw new ProfileUnansweredError(stored.apiUrl, error)
      }
      return null
    })
    if (token) return token
    throw signedOutOf(name, stored.apiUrl, `The sign-in for profile '${name}' has ended.`)
  }
  return {
    token: await signedIn(getSessionAccessToken(session)),
    tokenSource: "session",
    renewToken: (refused) => signedIn(renewSessionAccessToken({ ...session, replacing: refused })),
  }
}

/**
 * The profile's sign-in, as every `sixb` on this computer shares it. A new sign-in is saved in
 * `exclusive` too: a refresh of the one it replaces would otherwise save its tokens over it.
 */
export function profileSessionStore(
  profile: string,
  options: ProfileStoreOptions = {}
): SixbSessionStore {
  // It names the lock's file, and may be a project ID as an API gave it.
  assertProfileName(profile)
  const update = (change: (stored: SixbProfile) => SixbProfile) =>
    updateConfig(
      (config) => ({
        ...config,
        profiles: { ...config.profiles, [profile]: change(requireProfile(config, profile)) },
      }),
      options
    )
  return {
    load: async () => requireProfile(await readConfig(options), profile).session ?? null,
    save: async (session) => void (await update((stored) => ({ ...stored, session }))),
    clear: async () => void (await update(({ session: _ended, ...stored }) => stored)),
    // Its own lock, not the config's: a refresh waits on the network, and other profiles must not.
    exclusive: async (work, waitMs) => {
      const directory = dirname(resolveConfigPath(options))
      await ensureConfigDirectory(directory)
      return withFileLock(join(directory, `session-${profile}.lock`), work, waitMs)
    },
  }
}

function emptyConfig(): SixbConfigFile {
  return { version: 1, profiles: {} }
}

function parseConfig(value: unknown, path: string): SixbConfigFile {
  const record = asRecord(value)
  if (record.version !== 1 || !isRecord(record.profiles)) {
    failInvalidConfig(path)
  }

  const profiles: Record<string, SixbProfile> = {}
  for (const [name, rawProfile] of Object.entries(record.profiles)) {
    assertProfileName(name)
    const profile = asRecord(rawProfile)
    const apiUrl = nonblankString(profile.apiUrl)
    const projectId = nonblankString(profile.projectId)
    const token = profile.token === undefined ? undefined : nonblankString(profile.token)
    const session = profile.session === undefined ? undefined : parseStoredSession(profile.session)
    const branch = profile.branch === undefined ? undefined : parseProfileBranch(profile.branch)
    if (
      !apiUrl ||
      !projectId ||
      (profile.token !== undefined && !token) ||
      (profile.session !== undefined && !session) ||
      (profile.branch !== undefined && !branch) ||
      (token && session)
    ) {
      failInvalidConfig(path)
    }
    profiles[name] = {
      apiUrl: normalizeApiUrl(apiUrl),
      projectId,
      ...(token ? { token } : {}),
      ...(session ? { session } : {}),
      ...(branch ? { branch } : {}),
    }
  }

  const currentProfile =
    record.currentProfile === undefined ? undefined : nonblankString(record.currentProfile)
  if (
    (record.currentProfile !== undefined && !currentProfile) ||
    (currentProfile && !profiles[currentProfile])
  ) {
    failInvalidConfig(path)
  }

  return {
    version: 1,
    ...(currentProfile ? { currentProfile } : {}),
    profiles,
  }
}

function parseStoredSession(value: unknown): SixbSessionTokens | undefined {
  const record = asRecord(value)
  const accessToken = nonblankString(record.accessToken)
  const refreshToken = nonblankString(record.refreshToken)
  const accessExpiresAt = nonblankString(record.accessExpiresAt)
  if (
    !accessToken ||
    !refreshToken ||
    !accessExpiresAt ||
    Number.isNaN(Date.parse(accessExpiresAt))
  ) {
    return undefined
  }
  return { accessToken, refreshToken, accessExpiresAt }
}

function parseProfileBranch(value: unknown): ProfileBranch | undefined {
  const record = asRecord(value)
  const name = nonblankString(record.name)
  if (!name) return undefined
  if (record.token === undefined) return { name }

  const token = asRecord(record.token)
  const tokenValue = nonblankString(token.value)
  const origin = nonblankString(token.origin)
  const expiresAt = nonblankString(token.expiresAt)
  if (!tokenValue || !origin || !URL.canParse(origin) || !expiresAt) return undefined
  if (Number.isNaN(Date.parse(expiresAt))) return undefined

  return { name, token: { value: tokenValue, origin, expiresAt } }
}

function failInvalidConfig(path: string): never {
  fail(`Profile config '${path}' has an invalid shape.`, "invalid_config")
}

function nonblank(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function nonblankString(value: unknown): string | undefined {
  return typeof value === "string" ? nonblank(value) : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFileError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code
}
