import type { AgentWorkspacePromptContext } from "@sixb/agent"
import type {
  AuthorizablePrincipal,
  ConnectorConnectionSelector,
  ConnectorTokenSource,
  Sandbox,
  SandboxConnectionTokenResolver,
  SandboxEnvironment,
  SandboxFactory,
  SandboxOAuthConnector,
  SandboxRequestCredential,
  SandboxSessionOptions,
  SandboxSourceAuth,
  SandboxSourceAuthInput,
} from "@sixb/core"
import { sandboxCredentialIssue } from "@sixb/core/internal/agents"
import type { SandboxConnectionTokenAccess } from "@sixb/core/internal/connector-connections"
import { createSixbError } from "@sixb/core/internal/errors"
import type { SandboxNetworkPolicy } from "@sixb/core/sandboxes"
import { WorkspaceAuthSession, type WorkspaceGrant } from "./workspace-auth"
import { workspaceNetwork } from "./workspace-network"

interface WorkspaceAccessInput {
  readonly recipe: SandboxEnvironment
  readonly requestedBy?: AuthorizablePrincipal
  readonly sandboxConnectionTokens?: SandboxConnectionTokenAccess
  readonly factory: Pick<SandboxFactory, "supportsRequestCredentials">
  readonly apiOrigin: string
  /** The run's credential for the Sixb API, added outside the guest. */
  readonly apiCredential: SandboxRequestCredential
  readonly signal: AbortSignal
  readonly assertOwner: () => Promise<void>
  readonly onAuthFailure: (error: Error) => void
}

/**
 * One run's access to a recipe's source: the session network, the guest environment and the
 * host-side credentials, the run's own for the Sixb API among them. It owns the session's whole
 * credential list, so a renewal of the source's never drops the run's. Credentials never enter
 * workspace state, guest files or env.
 */
export class WorkspaceAccess {
  readonly sourceUrl: URL | undefined
  /** What the provider clones: the recipe's source without its auth, which stays on the host. */
  readonly source: SandboxSourceAuthInput["source"] | undefined
  private readonly sourceAuth: SandboxSourceAuth | undefined
  private credentialOrigins: readonly string[] = []
  private network: SandboxNetworkPolicy
  private env: Readonly<Record<string, string>> | undefined
  private auth: WorkspaceAuthSession | undefined
  private credentials: readonly SandboxRequestCredential[] | undefined

  constructor(private readonly input: WorkspaceAccessInput) {
    if (input.recipe.source) {
      const { auth, ...source } = input.recipe.source
      this.source = source
      this.sourceAuth = auth
      this.sourceUrl = new URL(source.url)
    }
    this.env = input.recipe.env

    // Reject an unusable policy before any token is issued. Authorization only adds credential
    // origins to the network, so it cannot make this check pass or fail.
    this.network = this.resolveNetwork()
  }

  /** Session defaults for creation and resume. */
  get sessionOptions(): SandboxSessionOptions {
    return { env: this.env, network: this.network }
  }

  /** The run's API credential and the first grant's requests. */
  get requestCredentials(): readonly SandboxRequestCredential[] {
    return [this.input.apiCredential, ...(this.credentials ?? [])]
  }

  /**
   * Issue the first grant when the source is authenticated, after checking the recipe by the
   * rule `SixbHost` applies to a static one at startup. A worker host is structural and need not
   * come from `SixbHost`, and `resolve` returns recipes startup never saw.
   */
  async authorize(): Promise<void> {
    const {
      recipe,
      requestedBy,
      sandboxConnectionTokens,
      factory,
      signal,
      assertOwner,
      onAuthFailure,
    } = this.input
    const issue = sandboxCredentialIssue({
      supportsRequestCredentials: factory.supportsRequestCredentials,
      source: recipe.source,
    })
    if (issue) throw createSixbError("agent.execution_failed", `[SixbAgentWorker] ${issue}`)
    if (!this.source || !this.sourceAuth) return

    const connectionToken = sandboxConnectionTokens
      ? createSessionConnectionTokenResolver(sandboxConnectionTokens, requestedBy)
      : undefined

    this.auth = new WorkspaceAuthSession({
      auth: this.sourceAuth,
      source: this.source,
      ...(requestedBy === undefined ? {} : { requestedBy }),
      ...(connectionToken === undefined ? {} : { connectionToken }),
      alongside: [this.input.apiCredential],
      signal,
      assertOwner,
      onFailure: onAuthFailure,
    })
    let grant: WorkspaceGrant
    try {
      grant = await this.auth.prepare()
    } catch (error) {
      await this.closeAfterFailure("before acquisition")
      throw error
    }

    // Credential origins are known only now; the network opens every one of them, so the
    // provider receives the grant's requests as issued.
    this.credentialOrigins = grant.requests.map((request) => request.origin)
    this.network = this.resolveNetwork()
    this.env = { ...grant.env, ...recipe.env }
    this.credentials = grant.requests
  }

  /** Start renewing on the session the provider applied the first grant to. */
  attach(session: Sandbox): void {
    this.auth?.attach(session)
  }

  /** Remove injection and revoke every grant. Memoized; rejects when either is unconfirmed. */
  async close(): Promise<void> {
    await this.auth?.close()
  }

  /** Whether no grant issued for this access is still valid. */
  get revoked(): boolean {
    return this.auth?.revoked ?? true
  }

  /** Close on a path that already fails; the original error is the one to report. */
  async closeAfterFailure(phase: string): Promise<void> {
    try {
      await this.close()
    } catch {
      console.error(`[SixbAgentWorker] Sandbox authentication cleanup failed ${phase}.`)
    }
  }

  /** Only non-secret facts about the prepared session, for the system prompt. */
  promptContext(
    session: Sandbox,
    retention: AgentWorkspacePromptContext["retention"]
  ): AgentWorkspacePromptContext {
    const { source } = this.input.recipe
    return {
      workingDirectory: session.workingDirectory,
      retention,
      ...(source && this.sourceUrl
        ? {
            source: {
              type: source.type,
              url: this.sourceUrl.href,
              ...(this.auth ? { authenticatedAccess: source.access ?? "read" } : {}),
            },
          }
        : {}),
    }
  }

  private resolveNetwork(): SandboxNetworkPolicy {
    return workspaceNetwork(
      this.input.recipe.network,
      this.input.apiOrigin,
      this.sourceUrl?.origin,
      this.credentialOrigins
    )
  }
}

function createSessionConnectionTokenResolver(
  access: SandboxConnectionTokenAccess,
  requestedBy: AuthorizablePrincipal | undefined
): SandboxConnectionTokenResolver {
  const sources = new WeakMap<SandboxOAuthConnector, Map<string, ConnectorTokenSource>>()

  return async (connector: SandboxOAuthConnector, selector: ConnectorConnectionSelector) => {
    let bySelector = sources.get(connector)
    if (!bySelector) {
      bySelector = new Map()
      sources.set(connector, bySelector)
    }
    const key = JSON.stringify([
      selector.owner?.type,
      selector.owner?.type === "user" ? selector.owner.id : "",
      selector.slot,
    ])
    let source = bySelector.get(key)
    if (!source) {
      source = access({
        connector,
        selector,
        ...(requestedBy === undefined ? {} : { requestedBy }),
      })
      bySelector.set(key, source)
    }
    return source.get()
  }
}
