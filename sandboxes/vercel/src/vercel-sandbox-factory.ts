import { randomUUID } from "node:crypto"
import {
  type CreateSandboxOptions,
  type ResumeSandboxOptions,
  type Sandbox,
  SandboxError,
  type SandboxFactory,
  type SandboxNetworkPolicy,
  type SandboxSessionOptions,
} from "@sixb/core"
import {
  initializeSandboxEnvironment,
  type ParamsConfig,
  type SandboxConfig,
  sandboxConfig,
  sandboxCreationEnvironment,
} from "@sixb/core/sandboxes"
import { Sandbox as VercelSdkSandbox } from "@vercel/sandbox"
import { toVercelNetworkPolicy, withRequestCredentials } from "./network"
import {
  assertPersistentName,
  assertStoppedPersistent,
  bindPersistentSandbox,
  persistentSandboxError,
  type VercelPersistenceOperations,
  vercelPersistenceOperations,
  type VercelPersistentClient,
} from "./vercel-persistence"
import {
  type VercelCommandFinishedClient,
  VercelSandbox,
  type VercelSandboxClient,
} from "./vercel-sandbox"
import { sessionExpiry, sessionRunCommand } from "./vercel-session"

export type VercelSandboxRuntime = "node26" | "node24" | "node22" | "python3.13"

export const DEFAULT_VERCEL_SANDBOX_RUNTIME: VercelSandboxRuntime = "node24"

export interface VercelSandboxCredentials {
  readonly token: string
  readonly teamId: string
  readonly projectId: string
}

export interface VercelSnapshotRetentionPolicy {
  readonly count: number
  readonly expiration?: number
  readonly deleteEvicted?: boolean
}

export interface VercelSandboxFactoryOptions<
  in out TParams extends ParamsConfig = ParamsConfig,
> extends SandboxConfig<TParams> {
  /** Stock Vercel runtime. Ignored with `image`/`snapshotId`. Sixb explicitly defaults to node24. */
  readonly runtime?: VercelSandboxRuntime | (string & {})
  /** VCR image reference; agent images need the worker's CLI runtime and shell utilities. */
  readonly image?: string
  /** Existing snapshot; agent snapshots need the same tools. Exclusive with image/runtime. */
  readonly snapshotId?: string
  /** vCPU allocation; memory is 2048 MB per vCPU. */
  readonly resources?: { readonly vcpus: number }
  /** Ports to expose through Vercel sandbox domains. */
  readonly ports?: readonly number[]
  /** Vercel session lifetime in milliseconds. Separate from Sixb's per-command `timeout`. */
  readonly sessionTimeoutMs?: number
  /** Timeout used only for provider bootstrap commands, such as creating a custom cwd. */
  readonly setupTimeoutMs?: number
  readonly snapshotExpiration?: number
  readonly keepLastSnapshots?: VercelSnapshotRetentionPolicy
  readonly tags?: Readonly<Record<string, string>>
  /** Prefix for generated Vercel sandbox names. */
  readonly namePrefix?: string
  /** Explicit Vercel API credentials. If omitted, the SDK resolves OIDC/env credentials. */
  readonly credentials?: VercelSandboxCredentials
  /** Default env merged into every sandbox the factory creates. */
  readonly env?: Readonly<Record<string, string>>
  /** Default per-command timeout in milliseconds. */
  readonly timeout?: number
  /** Default network policy. Overridable per-create. Defaults to deny-all. */
  readonly network?: SandboxNetworkPolicy
}

type VercelCreateSandboxParams = NonNullable<Parameters<typeof VercelSdkSandbox.create>[0]>
export type VercelCreateSandbox = (
  params: VercelCreateSandboxParams
) => Promise<VercelSandboxClient>

const DEFAULT_NAME_PREFIX = "sixb-"
const DEFAULT_SETUP_TIMEOUT_MS = 30_000

/** Pluggable factory for Vercel Sandbox-backed Sixb sandboxes. */
export class VercelSandboxFactory<
  const TParams extends ParamsConfig = Record<never, never>,
> implements SandboxFactory<TParams> {
  readonly configuration: SandboxConfig<TParams>
  readonly supportsRequestCredentials = true
  constructor(
    private readonly defaults: VercelSandboxFactoryOptions<TParams> = {},
    private readonly createRemote: VercelCreateSandbox = createVercelSandbox,
    private readonly persistentRemote: VercelPersistenceOperations = vercelPersistenceOperations
  ) {
    assertNoLegacyPersistence(defaults)
    this.configuration = sandboxConfig<TParams>(defaults)
  }

  async create(options: CreateSandboxOptions = {}): Promise<Sandbox> {
    const environment = sandboxCreationEnvironment(this.configuration, options)
    assertNoLegacyPersistence(this.defaults)
    assertNoLegacyPersistence(options)
    validateSourceOptions(this.defaults)
    const resolved = this.runtimeOptions(options)
    if (options.persistence !== undefined) {
      if (
        options.persistence === null ||
        typeof options.persistence !== "object" ||
        Object.keys(options.persistence).some((key) => key !== "name")
      ) {
        throw new SandboxError("[Sandbox] persistence must contain only a sandbox name.")
      }
      return this.createPersistent(options.persistence.name, resolved, environment, options.signal)
    }
    const { env = {}, network = { mode: "none" }, requestCredentials = [] } = resolved

    // Reject disallowed targets before provisioning. Secrets reach only the session, never the
    // creation defaults Vercel reapplies to later sessions and keeps until deletion.
    withRequestCredentials(network, requestCredentials)
    const params = buildCreateParams({
      defaults: this.defaults,
      env,
      network,
      name: `${this.defaults.namePrefix ?? DEFAULT_NAME_PREFIX}${randomUUID()}`,
      persistent: false,
    })

    let client: VercelSandboxClient | undefined
    try {
      client = await this.createRemote(params)
      const sandbox = new VercelSandbox({
        client,
        env,
        network,
        timeout: options.timeout ?? this.defaults.timeout,
        workingDirectory: options.workingDirectory,
      })

      // Inject before any setup command so the source clone already authenticates host-side.
      if (requestCredentials.length > 0) {
        if (sandbox.setRequestCredentials === undefined) {
          throw new SandboxError(
            "[Sandbox] Vercel sandbox client cannot inject request credentials."
          )
        }
        await sandbox.setRequestCredentials(requestCredentials)
      }

      await ensureWorkingDirectory({
        client,
        workingDirectory: sandbox.workingDirectory,
        setupTimeoutMs: this.defaults.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
      })
      return await initializeSandboxEnvironment(sandbox, environment, options.signal)
    } catch (error) {
      await client?.delete().catch(() => {})
      if (error instanceof SandboxError) {
        throw error
      }
      throw new SandboxError(`[Sandbox] vercel create failed: ${errorMessage(error)}`)
    }
  }

  async resume(name: string, options: ResumeSandboxOptions = {}): Promise<Sandbox> {
    // Whether what `resolve` returns has an `auth` is known to the run alone.
    const { source, resolve } = this.configuration
    const mayNeedCredentials = resolve !== undefined || source?.auth !== undefined
    if (mayNeedCredentials && options.requestCredentials === undefined) {
      throw new SandboxError(
        "[Sandbox] resume needs execution-prepared `requestCredentials`, as the sandbox's source may have an `auth`. When it has none, pass `requestCredentials: []`."
      )
    }
    assertNoLegacyPersistence(this.defaults)
    assertNoLegacyPersistence(options)
    if (
      Object.keys(options).some(
        (key) =>
          !["workingDirectory", "env", "timeout", "network", "requestCredentials"].includes(key)
      )
    ) {
      throw new SandboxError(
        "[Sandbox] resume accepts only session options (workingDirectory, env, timeout, network, requestCredentials); pass the existing name separately."
      )
    }
    assertPersistentName(name)
    const resolved = this.runtimeOptions(options)
    withRequestCredentials(resolved.network, resolved.requestCredentials ?? [])
    const params = { ...resolveCredentials(this.defaults.credentials), name }
    let client: VercelPersistentClient | undefined
    let operation: "resume" | "configure" = "resume"
    try {
      const existing = await this.persistentRemote.get({ ...params, resume: false })
      assertStoppedPersistent(existing)
      client = await this.persistentRemote.get({ ...params, resume: true })
      operation = "configure"
      return await bindPersistentSandbox(client, resolved)
    } catch (error) {
      await stopFailedPersistentSession(client)
      throw persistentSandboxError(error, operation)
    }
  }

  private runtimeOptions(options: SandboxSessionOptions): SandboxSessionOptions {
    return {
      workingDirectory: options.workingDirectory,
      env: { ...this.configuration.env, ...options.env },
      timeout: options.timeout ?? this.defaults.timeout,
      network: options.network ?? this.configuration.network ?? { mode: "none" },
      requestCredentials: options.requestCredentials,
    }
  }

  private async createPersistent(
    name: string,
    options: SandboxSessionOptions,
    environment: NonNullable<CreateSandboxOptions["environment"]>,
    signal?: AbortSignal
  ): Promise<Sandbox> {
    assertPersistentName(name)
    // Persistent VM defaults contain no run env or authority.
    withRequestCredentials(options.network, options.requestCredentials ?? [])
    const params = buildCreateParams({
      defaults: this.defaults,
      env: {},
      network: { mode: "none" },
      name,
      persistent: true,
    })
    let client: VercelPersistentClient | undefined
    try {
      client = await this.persistentRemote.create(params)
      const sandbox = await bindPersistentSandbox(client, options)
      if (options.workingDirectory !== undefined) {
        const result = await sandbox.runCommand("mkdir", ["-p", sandbox.workingDirectory], {
          cwd: "/",
          timeout: this.defaults.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
        })
        if (result.exitCode !== 0) {
          throw new SandboxError("[Sandbox] Vercel persistent working directory setup failed.")
        }
      }
      return await initializeSandboxEnvironment(sandbox, environment, signal)
    } catch (error) {
      // A failed/uncertain request must never delete a name that another attempt may own.
      await stopFailedPersistentSession(client)
      throw persistentSandboxError(error, "create")
    }
  }
}

function assertNoLegacyPersistence(options: object): void {
  if ("persistent" in options) {
    throw new SandboxError(
      "[Sandbox] persistent is no longer supported. Use create({ persistence: { name } }) or omit it for an ephemeral sandbox."
    )
  }
}

async function stopFailedPersistentSession(
  client: VercelPersistentClient | undefined
): Promise<void> {
  if (client === undefined) return
  try {
    await client.currentSession().stop()
  } catch {
    throw new SandboxError(
      "[Sandbox] Vercel persistent setup failed and its session could not be stopped. Inspect the named sandbox before retrying."
    )
  }
}

function buildCreateParams(input: {
  readonly defaults: Omit<VercelSandboxFactoryOptions, "params" | "resolve">
  readonly env: Readonly<Record<string, string>>
  readonly network: SandboxNetworkPolicy
  readonly name: string
  readonly persistent: boolean
}): VercelCreateSandboxParams {
  const { defaults } = input
  const credentials = resolveCredentials(defaults.credentials)
  const base: Record<string, unknown> = {
    name: input.name,
    env: input.env,
    networkPolicy: toVercelNetworkPolicy(input.network),
    persistent: input.persistent,
    ...(defaults.ports !== undefined ? { ports: [...defaults.ports] } : {}),
    ...(defaults.sessionTimeoutMs !== undefined ? { timeout: defaults.sessionTimeoutMs } : {}),
    ...(defaults.resources !== undefined ? { resources: defaults.resources } : {}),
    ...(defaults.tags !== undefined ? { tags: defaults.tags } : {}),
    ...(defaults.snapshotExpiration !== undefined
      ? { snapshotExpiration: defaults.snapshotExpiration }
      : {}),
    ...(defaults.keepLastSnapshots !== undefined
      ? { keepLastSnapshots: defaults.keepLastSnapshots }
      : {}),
    ...credentials,
  }

  if (defaults.snapshotId !== undefined) {
    return {
      ...base,
      source: { type: "snapshot", snapshotId: defaults.snapshotId },
    } as VercelCreateSandboxParams
  }

  return {
    ...base,
    ...(defaults.image !== undefined
      ? { image: defaults.image }
      : { runtime: defaults.runtime ?? DEFAULT_VERCEL_SANDBOX_RUNTIME }),
  } as VercelCreateSandboxParams
}

function validateSourceOptions(
  options: Omit<VercelSandboxFactoryOptions, "params" | "resolve">
): void {
  if (options.snapshotId === undefined) {
    return
  }
  const conflicts = [
    options.image !== undefined ? "image" : undefined,
    options.runtime !== undefined ? "runtime" : undefined,
  ].filter((value): value is string => value !== undefined)
  if (conflicts.length > 0) {
    throw new SandboxError(
      `[Sandbox] Vercel snapshotId cannot be combined with ${conflicts.join(", ")}.`
    )
  }
}

function resolveCredentials(
  credentials: VercelSandboxCredentials | undefined
): Partial<VercelSandboxCredentials> {
  if (credentials === undefined) {
    return {}
  }
  if (!credentials.token || !credentials.teamId || !credentials.projectId) {
    throw new SandboxError(
      "[Sandbox] Vercel sandbox credentials require token, teamId, and projectId. Omit credentials to let the Vercel SDK resolve OIDC/env credentials."
    )
  }
  return credentials
}

async function ensureWorkingDirectory(input: {
  readonly client: VercelSandboxClient
  readonly workingDirectory: string
  readonly setupTimeoutMs: number
}): Promise<void> {
  const defaultCwd = input.client.cwd ?? "/vercel/sandbox"
  if (input.workingDirectory === defaultCwd) {
    return
  }

  const finished = await input.client.runCommand({
    cmd: "mkdir",
    args: ["-p", input.workingDirectory],
    cwd: "/",
    env: {},
    timeoutMs: input.setupTimeoutMs,
  })
  if (finished.exitCode !== 0) {
    throw new SandboxError(
      `[Sandbox] vercel working directory setup failed: ${await safeStderr(finished)}`
    )
  }
}

async function safeStderr(finished: VercelCommandFinishedClient): Promise<string> {
  try {
    const stderr = await finished.stderr()
    return stderr.trim() || `exit ${finished.exitCode}`
  } catch {
    return `exit ${finished.exitCode}`
  }
}

/** Bind every operation to the created session, never the SDK's automatically-resuming handle. */
export async function createVercelSandbox(
  params: VercelCreateSandboxParams
): Promise<VercelSandboxClient> {
  const sandbox = await VercelSdkSandbox.create(params)
  const session = sandbox.currentSession()

  return {
    name: sandbox.name,
    cwd: session.cwd,
    get status() {
      return session.status
    },
    get expiresAt() {
      return sessionExpiry(session)
    },
    extendTimeout: (durationMs) => session.extendTimeout(durationMs),
    runCommand: sessionRunCommand(session),
    readFile: (file, opts) => session.readFile(file, opts),
    writeFiles: (files, opts) => session.writeFiles([...files], opts),
    stop: (opts) => session.stop(opts),
    updateNetworkPolicy: (policy) => session.update({ networkPolicy: policy }),
    delete: (opts) => sandbox.delete(opts),
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
