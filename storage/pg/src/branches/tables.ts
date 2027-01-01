/**
 * What a branch copies of production's tables. Only the tables in `PG_BRANCH_COPIED_TABLES`, and
 * `PG_BRANCH_SYNC_RUNS`, are copied; every other table starts empty on purpose: a branch missing
 * data is visible, a branch holding a production session, credential or pending delivery is not. A
 * test fails when a migration adds a table that is in none of them, so each new table is a decision.
 */
export interface PgBranchCopiedTable {
  readonly name: string
  /** Columns the copy does not take from production, and what it writes instead. */
  readonly replace?: Readonly<Record<string, PgBranchReplacement>>
  /** Which rows the copy takes, as a condition: all without. */
  readonly rows?: (production: (table: string) => string) => string
}

/**
 * `copyExecution`: the execution `create` records for the copy. The executions that made
 * production's commits are run history, which a branch starts without, but for those of telemetry
 * runs: a commit of theirs keeps its own.
 * `null`: a reference to a row the branch starts without, such as the session a service account
 * was created in.
 */
export type PgBranchReplacement = "copyExecution" | "null"

/** The executions the copy takes: those of telemetry runs. */
export const telemetryExecutions = (production: (table: string) => string) =>
  `SELECT project_id, execution_id FROM ${production("projection_runs")}
   WHERE materialization_protocol = 'telemetry'`

/**
 * The data: objects, links, edits, telemetry, vectors, unique values, projection state, the shapes
 * objects fit and the migrations run on them, members, and the artifacts objects hold.
 */
export const PG_BRANCH_COPIED_TABLES: readonly PgBranchCopiedTable[] = [
  // Objects with every partition, links, and the edits over both.
  { name: "objects" },
  { name: "links" },
  { name: "ontology_object_overrides" },
  { name: "ontology_link_overrides" },

  // What objects hold besides their properties.
  { name: "timeseries" },
  { name: "timeseries_latest" },
  { name: "object_vectors" },
  { name: "object_unique_values" },
  { name: "object_unique_properties" },
  { name: "object_artifact_refs" },

  // What a run that resumes looks its own commits up in.
  { name: "ontology_commits", replace: { execution_id: "copyExecution" } },

  // Projection state, so the branch's projections continue from production's.
  { name: "ontology_sources" },
  { name: "ontology_source_roots" },
  { name: "ontology_source_rows" },
  { name: "ontology_links_pending" },

  // A telemetry projection has no source: its runs say which rows it applied. They go whole, with
  // their executions and commits, and the branch finishes one still open on its copy.
  { name: "projection_runs", rows: () => "materialization_protocol = 'telemetry'" },
  {
    name: "executions",
    rows: (production) => `(project_id, id) IN (${telemetryExecutions(production)})`,
  },

  // The shape each type's objects fit: the branch's code is checked against it, as a deploy is.
  { name: "ontology_type_shapes" },

  // Ontology migrations: those each type settled, and the runs, so the branch runs only those
  // production hasn't. A run open in production goes too, and the branch finishes it on its copy:
  // its batches name the copy's execution, as the copied commits do.
  { name: "ontology_migration_runs", replace: { execution_id: "copyExecution" } },
  { name: "ontology_migration_run_lanes" },
  { name: "ontology_migration_staged_values" },
  { name: "ontology_migrations_settled" },

  // Members: who they are and their groups. Not how they signed in.
  { name: "auth_users" },
  { name: "auth_user_identities" },
  { name: "auth_group_memberships" },
  { name: "auth_service_accounts", replace: { created_by_session_id: "null" } },
  { name: "auth_service_account_group_memberships" },

  // Artifacts, which objects hold: their versions and restore points, what readers keep in them,
  // and what Sixb derived from them, which costs a model call or a render to make again.
  { name: "artifacts" },
  { name: "artifact_versions" },
  { name: "artifact_restore_points" },
  { name: "artifact_state" },
  { name: "artifact_media" },
  { name: "artifact_pdfs" },
  { name: "artifact_board_previews" },
  { name: "artifact_video_renders" },
]

/**
 * Where each sync stopped reading: the last of its runs that succeeded, with its checkpoint. The
 * branch's first run reads on from there, where it would otherwise append every row again. The runs
 * of connected accounts stay behind with their connections. Copied after the other tables
 * (`copySyncRuns`), each run on an execution of the copy's.
 */
export const PG_BRANCH_SYNC_RUNS = {
  name: "sync_runs",
  replace: { execution_id: "copyExecution" },
  rows: (production) => `(project_id, id) IN (
    SELECT DISTINCT ON (project_id, sync_id) project_id, id FROM ${production("sync_runs")}
    WHERE status = 'succeeded' AND connection_id IS NULL
    ORDER BY project_id, sync_id, COALESCE(started_at, queued_at) DESC, id DESC
  )`,
} satisfies PgBranchCopiedTable

/** The tables a branch starts without. */
export const PG_BRANCH_EMPTY_TABLES: readonly string[] = [
  // The branch's migrations write their own history.
  "sixb_migrations",

  // Sessions, credentials, invitations and sign-in attempts.
  "auth_sessions",
  "auth_access_tokens",
  "auth_magic_links",
  "auth_device_authorizations",
  "auth_oidc_authorization_attempts",
  "auth_invitations",
  "auth_invitation_groups",

  // Shared links and file grants.
  "share_grants",
  "share_sessions",
  "file_download_grants",
  "file_upload_sessions",
  "agent_run_uploads",

  // Connections to other systems and their authorizations.
  "connector_connections",
  "connector_authorizations",
  "connector_authorization_attempts",
  "connector_connection_runs",

  // Conversations with the agent.
  "agent_threads",
  "agent_thread_participants",
  "agent_thread_inbox",
  "agent_thread_reads",
  "agent_thread_user_settings",
  "agent_thread_index_state",
  "agent_user_settings",
  "agent_messages",
  "agent_turn_vectors",
  "agent_runs",
  "agent_run_work",
  "agent_approvals",
  "agent_context_checkpoints",
  "agent_computer_sessions",
  "agent_memory_files",
  "agent_memory_revisions",
  "agent_token_rates",

  // An artifact's comments are a conversation, as are the threads it is shared in, and whom it is
  // shared with is the production team's; the Agent turns that wrote it are run history. Frame
  // grants are credentials, and export asks pending work.
  "artifact_access",
  "artifact_comments",
  "artifact_threads",
  "artifact_turn_writes",
  "artifact_frame_grants",
  "artifact_video_export_asks",

  // AI accounting and limits.
  "ai_model_call_usage",
  "ai_model_call_usage_groups",
  "ai_model_call_valuations",
  "ai_model_call_reservations",
  "ai_model_call_files",
  "ai_model_call_operations",
  "ai_usage_limits",
  "ai_usage_limit_periods",

  // Usage analytics.
  "activity_sources",
  "activity_visits",
  "activity_page_views",
  "activity_interactions",

  // Run history.
  "action_runs",
  "pipeline_runs",
  "pipeline_run_joins",
  "pipeline_step_runs",
  "sync_run_joins",
  "webhook_runs",
  "workflow_runs",
  "workflow_node_runs",
  "workflow_agent_node_runs",
  "workflow_run_joins",
  "lake_retention_runs",

  // The workflow shapes production's workers registered. The branch's workers register their own.
  "workflow_definitions",

  // What happened in production, and what its runs logged. The branch keeps its own.
  "event_log",
  "event_log_placements",
  "event_log_trims",
  "event_log_readers",
  "log_lines",
  "log_trims",

  // Live text and edits, of production's runs and artifacts.
  "broker_streams",
  "broker_records",

  // Pending work: deliveries, indexing, leases.
  "ontology_outbox",
  "object_vector_indexing",
  "dataset_ingest_deliveries",
  "dataset_ingest_state",
  "maintenance_heartbeats",
  "jobs",

  // The branch prepares its own query indexes, which the copy leaves out.
  "object_query_preparation",

  // Production's own record of its branches and their copies.
  "hosted_branches",
  "hosted_branch_copies",
]
