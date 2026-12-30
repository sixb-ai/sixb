// The API reference's tags. Every operation takes exactly one. `group` places a tag in the
// reference's sidebar (`x-tagGroups`), and the order here is the sidebar's order.

type OpenApiTagGroup =
  "Project" | "Access" | "Ontology" | "Data" | "Automation" | "Agent" | "Content" | "AI" | "Streams"

interface OpenApiTag {
  readonly name: string
  readonly group: OpenApiTagGroup
  readonly description: string
}

export const OPENAPI_TAGS = {
  overview: {
    name: "Overview",
    group: "Project",
    description: "The project this API serves, and whether its runtime is up",
  },
  branches: {
    name: "Branches",
    group: "Project",
    description: "Git branches production runs next to itself, on a copy of its data",
  },
  users: {
    name: "Users",
    group: "Project",
    description: "The project's members, as anyone in it sees them",
  },
  activity: {
    name: "Activity",
    group: "Project",
    description: "Visits and page views in the project's app and its shared links",
  },

  sessions: {
    name: "Sessions",
    group: "Access",
    description: "Signing in and out: browser sessions, device login, and token refresh",
  },
  profile: {
    name: "Profile",
    group: "Access",
    description: "The signed-in user's own name and picture",
  },
  accessTokens: {
    name: "Access Tokens",
    group: "Access",
    description: "Personal access tokens, for scripts that act as you",
  },
  serviceAccounts: {
    name: "Service Accounts",
    group: "Access",
    description: "Service accounts and their access tokens, for services that act as themselves",
  },
  membership: {
    name: "Membership",
    group: "Access",
    description: "Managing members: their groups, suspension, and reactivation",
  },
  invitations: {
    name: "Invitations",
    group: "Access",
    description: "Inviting people into the project",
  },
  sharedAccess: {
    name: "Shared Access",
    group: "Access",
    description: "Links that open one thing to people outside the project, and their sessions",
  },

  objectTypes: {
    name: "Object Types",
    group: "Ontology",
    description: "The ontology's object types and their properties",
  },
  objects: {
    name: "Objects",
    group: "Ontology",
    description: "Reading, querying, and searching objects, and the files they hold",
  },
  links: {
    name: "Links",
    group: "Ontology",
    description: "Relationships between objects",
  },
  telemetry: {
    name: "Telemetry",
    group: "Ontology",
    description: "Time series recorded on object properties",
  },
  actions: {
    name: "Actions",
    group: "Ontology",
    description: "The actions objects offer, and requesting one",
  },
  actionRuns: {
    name: "Action Runs",
    group: "Ontology",
    description: "What requested actions did, and the files they wrote",
  },

  connectors: {
    name: "Connectors",
    group: "Data",
    description: "The external systems the project connects to",
  },
  connections: {
    name: "Connections",
    group: "Data",
    description: "Connected accounts of each connector",
  },
  connectionRuns: {
    name: "Connection Runs",
    group: "Data",
    description: "Connecting an account interactively, through the provider's sign-in",
  },
  datasets: {
    name: "Datasets",
    group: "Data",
    description: "Datasets, their rows, and how the lake stores them",
  },
  datasetVersions: {
    name: "Dataset Versions",
    group: "Data",
    description: "Each dataset's versions and what they were computed from",
  },
  syncs: {
    name: "Syncs",
    group: "Data",
    description: "Syncs that copy external data into datasets",
  },
  syncRuns: {
    name: "Sync Runs",
    group: "Data",
    description: "Sync run history, and requesting a run",
  },
  pipelines: {
    name: "Pipelines",
    group: "Data",
    description: "Pipelines that compute datasets from other datasets",
  },
  pipelineRuns: {
    name: "Pipeline Runs",
    group: "Data",
    description: "Pipeline run history, and requesting a run",
  },
  projections: {
    name: "Projections",
    group: "Data",
    description: "Projections that turn datasets into objects, links, and telemetry",
  },
  projectionRuns: {
    name: "Projection Runs",
    group: "Data",
    description: "Projection run history",
  },

  workflows: {
    name: "Workflows",
    group: "Automation",
    description: "Workflows the project defines",
  },
  workflowRuns: {
    name: "Workflow Runs",
    group: "Automation",
    description: "Workflow run history, requesting and cancelling a run, and the files runs wrote",
  },
  schedules: {
    name: "Schedules",
    group: "Automation",
    description: "What starts runs, on a clock or on an event, and running a cron schedule now",
  },
  webhooks: {
    name: "Webhooks",
    group: "Automation",
    description: "Webhook run history",
  },

  agentSettings: {
    name: "Agent Settings",
    group: "Agent",
    description: "The project's Agent, and your preferences for it",
  },
  agentThreads: {
    name: "Agent Threads",
    group: "Agent",
    description: "Conversations with the Agent: creating, finding, sharing, and forking them",
  },
  agentMessages: {
    name: "Agent Messages",
    group: "Agent",
    description: "A thread's messages and the files they carry",
  },
  agentInbox: {
    name: "Agent Inbox",
    group: "Agent",
    description: "Messages waiting for the Agent to finish its current turn",
  },
  agentRuns: {
    name: "Agent Runs",
    group: "Agent",
    description: "Each turn the Agent takes: its state, cancelling it, and retrying it",
  },
  agentApprovals: {
    name: "Agent Approvals",
    group: "Agent",
    description: "Calls the Agent holds for your decision, and how it asks",
  },
  subAgents: {
    name: "Sub-agents",
    group: "Agent",
    description: "The sub-agents a thread starts, and the files they write",
  },
  agentComputers: {
    name: "Agent Computers",
    group: "Agent",
    description: "Running a thread on your own computer instead of in the cloud",
  },
  agentMemory: {
    name: "Agent Memory",
    group: "Agent",
    description: "What the Agent remembers across conversations",
  },
  observedAgentThreads: {
    name: "Observed Agent Threads",
    group: "Agent",
    description: "Other users' threads, read-only, for those allowed to observe them",
  },

  files: {
    name: "Files",
    group: "Content",
    description: "Uploading files",
  },
  artifacts: {
    name: "Artifacts",
    group: "Content",
    description: "The project's versioned documents, sheets, slides, pages, and more",
  },
  artifactVersions: {
    name: "Artifact Versions",
    group: "Content",
    description:
      "Reading an artifact's versions and restore points, their files, and their queries, and restoring one",
  },
  artifactRenders: {
    name: "Artifact Renders",
    group: "Content",
    description: "PDFs, videos, stills, posters, and previews made from a version",
  },
  artifactComments: {
    name: "Artifact Comments",
    group: "Content",
    description: "Comments on an artifact",
  },
  artifactState: {
    name: "Artifact State",
    group: "Content",
    description: "Values a page artifact keeps between visits",
  },

  models: {
    name: "Models",
    group: "AI",
    description: "The project's models of every kind, with their options and prices",
  },
  generations: {
    name: "Generations",
    group: "AI",
    description: "Calling a model directly: text, images, video, speech, and transcription",
  },
  aiUsage: {
    name: "AI Usage",
    group: "AI",
    description: "Token use and cost, and each model call with the files it produced",
  },
  aiLimits: {
    name: "AI Limits",
    group: "AI",
    description: "Limits on AI use, and where each stands",
  },

  events: {
    name: "Events",
    group: "Streams",
    description: "The domain event log",
  },
  runs: {
    name: "Runs",
    group: "Streams",
    description: "What runs now, and how the last day went, whatever the kind of definition",
  },
  logs: {
    name: "Logs",
    group: "Streams",
    description: "Run logs",
  },
} as const satisfies Record<string, OpenApiTag>

const tags: readonly OpenApiTag[] = Object.values(OPENAPI_TAGS)

/**
 * The document's `tags`, and the `x-tagGroups` extension that nests them in the reference's
 * sidebar. Spread into the document: the plugin's document type has no room for extensions.
 */
export const OPENAPI_DOCUMENT_TAGS = {
  tags: tags.map(({ name, description }) => ({ name, description })),
  "x-tagGroups": [...new Set(tags.map((tag) => tag.group))].map((group) => ({
    name: group,
    tags: tags.filter((tag) => tag.group === group).map((tag) => tag.name),
  })),
}
