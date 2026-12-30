import { resolve } from "node:path"
import type { ActionDefinition } from "../actions"
import type { ActivityOptions } from "../activity/service"
import type { AgentToolDefinition } from "../agents"
import { assertNoAgentDefinitions } from "../agents/retired-config"
import type { AgentOptions } from "../agents/step-limits"
import type { SixbAuthConfig } from "../auth"
import type { BlobStorage } from "../blob-storage"
import {
  discoverAgentSkills,
  discoverOntologyFiles,
  discoverProjectInstructions,
} from "../bootstrap/agent-context"
import { discoverOntologySources, discoverProjectDefinitions } from "../bootstrap/discovery"
import { hostBranch, hostBranchLogin, openOnBranch } from "../branch-mode"
import { branchHandoverAuth } from "../branches/handover"
import { PREVIEW_DOMAIN_ENV } from "../branches/preview"
import { attachBranchRuntime, branchRuntimeFromEnv } from "../branches/runtime"
import type { ProjectSource } from "../branches/source"
import type { Broker } from "../broker"
import type { ConnectorConnectionOptions, ConnectorDefinition } from "../connectors/types"
import type { DatasetDefinition } from "../datasets"
import type { SixbErrorHandler } from "../error-reporting/types"
import type { LakeStorage } from "../lake-storage"
import type { LoggerProvider } from "../logging"
import type { ObservabilityOptions } from "../logging/service"
import type { OntologyMaintenanceOptions } from "../maintenance"
import type { LakeMaintenanceOptions } from "../maintenance/lake-retention"
import type { MigrationDefinition } from "../migrations"
import type { ModelCatalogInput } from "../models"
import type { PipelineDefinition } from "../pipelines/types"
import type { ProjectionDefinition } from "../projections/types"
import type { SandboxFactory } from "../sandboxes"
import type { ScheduleDefinition } from "../schedules"
import type {
  GroupDefinition,
  MarkingDefinition,
  MembershipPolicyDefinition,
  RoleDefinition,
} from "../security"
import type { ParamsConfig } from "../shared/params/types"
import type { ShareDefinition } from "../shares"
import type { Storage } from "../storage"
import type { SyncDefinition } from "../syncs"
import type { UsersOptions } from "../users"
import type { WorkflowDefinition } from "../workflows"
import { RuntimeError } from "./errors"
import { SixbHost } from "./host"
import type { OntologySource } from "./types"

export interface CreateSixbOptions<in out TParams extends ParamsConfig = ParamsConfig> {
  id?: string
  /** BCP 47 language of the project, such as `"fr-FR"`. Defaults to `"en"`. */
  locale?: string
  /**
   * IANA time zone of the project, such as `"Europe/Paris"`. Defaults to `"UTC"`. Cron schedules
   * without their own time zone and agent runs use it.
   */
  timeZone?: string
  /**
   * What carries the agent's live text and shared editing between the project's processes. Defaults
   * to an `InMemoryBroker`, which reaches this process alone.
   */
  broker?: Broker
  storage: Storage
  lakeStorage: LakeStorage
  /** Automatic retention of replaced dataset versions and their files. On by default. */
  lakeMaintenance?: LakeMaintenanceOptions
  blobStorage: BlobStorage
  sandboxes?: SandboxFactory<TParams>
  /** Optional process-level output provider. What runs log is kept in storage with or without it. */
  logger?: LoggerProvider
  /** Log capture controls, independent from the output provider. */
  observability?: ObservabilityOptions
  /** Records visits and page views in the project's app. Off by default. */
  activity?: ActivityOptions
  /** Observes runtime failures without changing their outcome. */
  onError?: SixbErrorHandler
  /** Recovery and retention settings. The runtime constructor never starts maintenance timers. */
  ontologyMaintenance?: OntologyMaintenanceOptions
  ontologies?: readonly OntologySource[]
  actions?: readonly ActionDefinition[]
  /** Models this project allows Sixb to use. The first of each kind is the default. */
  models?: ModelCatalogInput
  /** Project tools available to Agent runtimes. */
  tools?: readonly AgentToolDefinition[]
  /** How the project's Agent runs: how many steps a turn or a sub-agent may take, its web tools. */
  agent?: AgentOptions
  datasets?: readonly DatasetDefinition[]
  /** Connector definitions to register in addition to auto-discovered `connectors/` exports. */
  connectors?: readonly ConnectorDefinition[]
  /** Required to protect OAuth credentials when connector connection storage is durable. */
  connectorConnections?: ConnectorConnectionOptions
  schedules?: readonly ScheduleDefinition[]
  syncs?: readonly SyncDefinition[]
  pipelines?: readonly PipelineDefinition[]
  projections?: readonly ProjectionDefinition[]
  workflows?: readonly WorkflowDefinition[]
  markings?: readonly MarkingDefinition[]
  groups?: readonly GroupDefinition[]
  roles?: readonly RoleDefinition[]
  membershipPolicies?: readonly MembershipPolicyDefinition[]
  /** Share definitions to register in addition to auto-discovered `shares/` exports. */
  shares?: readonly ShareDefinition[]
  /** Migrations to register in addition to auto-discovered `migrations/` exports. */
  migrations?: readonly MigrationDefinition[]
  auth?: SixbAuthConfig
  /** What the project knows about its members, such as their job title or their manager. */
  users?: UsersOptions
  /**
   * Where the project's code lives, such as `{ repository: "acme/operations" }`: production follows
   * its git branches there. It says when a push is not deployed yet, and drops a deleted branch's
   * copies. A private repository takes an `auth`, such as `githubApp(...)`.
   */
  source?: ProjectSource
  projectRoot?: string
}

/**
 * Create a SixbHost using convention-based discovery.
 *
 * The host auto-discovers exported definitions from `ontology/`, `actions/`, `datasets/`,
 * `connectors/`, `syncs/`, `schedules/`, `pipelines/`, `projections/`,
 * `workflows/`, `shares/`, `migrations/`, and `security/{groups,roles,policies}/`
 * relative to `projectRoot`, along with the Agent's `skills/`, `SIXB.md`, and the docs and scripts
 * under `ontology/`.
 */
export async function createSixb<const TParams extends ParamsConfig = ParamsConfig>(
  options: CreateSixbOptions<TParams>
): Promise<SixbHost<TParams>> {
  assertNoAgentDefinitions(options)
  const projectRoot = resolve(options.projectRoot ?? process.cwd())

  const discoveredOntology = await discoverOntologySources(projectRoot)
  const allSources = [...(options.ontologies ?? []), ...discoveredOntology.sources]

  if (allSources.length === 0) {
    throw new RuntimeError(
      "No ontology found. Create an 'ontology/' folder or pass 'ontologies' to createSixb()."
    )
  }

  const definitions = await discoverProjectDefinitions(projectRoot)
  const skills = await discoverAgentSkills(projectRoot)
  const instructions = await discoverProjectInstructions(projectRoot)
  const ontologyFiles = await discoverOntologyFiles(projectRoot)
  const { maxSteps, subagentMaxSteps, web } = options.agent ?? {}

  // On a branch, the project's providers hold production's data: each is opened on the branch
  // before the host, or anything else, uses it, and a broker kept in the storage goes with it.
  // People sign in only through the handover.
  const branch = hostBranch()
  const runtime = branch && branchRuntimeFromEnv(process.env)
  const providers = branch ? await openOnBranch(branch, options, hostBranchLogin()) : options
  const auth = runtime
    ? branchHandoverAuth(options.auth, runtime.origin ?? undefined)
    : options.auth

  // Explicit definitions come first so local setup can override ordering while duplicate ids are
  // still rejected by the SixbHost constructor. Every family merges — `actions` and `projections`
  // used to *replace* discovery instead, silently and undocumented.
  const host = new SixbHost<TParams>({
    id: options.id,
    locale: options.locale,
    timeZone: options.timeZone,
    ontology: allSources,
    broker: (branch && options.broker?.withStorage?.(providers.storage)) || options.broker,
    storage: providers.storage,
    lakeStorage: providers.lakeStorage,
    lakeMaintenance: options.lakeMaintenance,
    blobStorage: providers.blobStorage,
    sandboxes: options.sandboxes,
    logger: options.logger,
    observability: options.observability,
    activity: options.activity,
    onError: options.onError,
    ontologyMaintenance: options.ontologyMaintenance,
    projectRoot,
    actions: [...(options.actions ?? []), ...definitions.actions],
    datasets: [...(options.datasets ?? []), ...definitions.datasets],
    connectors: [...(options.connectors ?? []), ...definitions.connectors],
    connectorConnections: options.connectorConnections,
    schedules: [...(options.schedules ?? []), ...definitions.schedules],
    syncs: [...(options.syncs ?? []), ...definitions.syncs],
    pipelines: [...(options.pipelines ?? []), ...definitions.pipelines],
    projections: [...(options.projections ?? []), ...definitions.projections],
    workflows: [...(options.workflows ?? []), ...definitions.workflows],
    markings: [...(options.markings ?? []), ...definitions.markings],
    groups: [...(options.groups ?? []), ...definitions.groups],
    roles: [...(options.roles ?? []), ...definitions.roles],
    membershipPolicies: [...(options.membershipPolicies ?? []), ...definitions.membershipPolicies],
    models: options.models,
    tools: options.tools,
    agent: {
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(subagentMaxSteps === undefined ? {} : { subagentMaxSteps }),
      ...(web === undefined ? {} : { web }),
      skills,
      ...(instructions === undefined ? {} : { instructions }),
      ontologyDocs: { modules: discoveredOntology.modules, ...ontologyFiles },
    },
    shares: [...(options.shares ?? []), ...definitions.shares],
    migrations: [...(options.migrations ?? []), ...definitions.migrations],
    definitionFolders: { ...definitions.folders, objectTypes: discoveredOntology.folders },
    auth,
    users: options.users,
    source: options.source,
    // Previews are production's to open, never another branch's.
    previewDomain: branch ? undefined : process.env[PREVIEW_DOMAIN_ENV] || undefined,
  })
  if (runtime) attachBranchRuntime(host, runtime)

  return host
}
