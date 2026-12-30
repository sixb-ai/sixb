import { Database } from "bun:sqlite"
import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { assertBranchName as assertCoreBranchName } from "@sixb/core/internal/branches"
import type { Branches, CreateExecutionInput, ExecutionStorage } from "@sixb/core/storage"
import { sqliteStoragePath } from "./migrations"

/**
 * Branches of a SQLite storage. A branch is a directory of its own under `<path>/branches/`,
 * holding a consistent copy of production's database (`VACUUM INTO`) from which `create` removes
 * what a branch starts without (`SQLITE_BRANCH_EMPTIED_TABLES`). Its `branch.json` names the branch
 * and is written last: a directory without it is a copy that never finished, which `list` and
 * `open` ignore and `create` replaces. A storage without a path keeps its branches in memory.
 */
export interface SqliteBranchHost<TStorage> {
  /** Production's directory; none for a storage in memory. */
  readonly basePath: string | undefined
  /** Writes a consistent copy of production's database to `file`. */
  copyTo(file: string): Promise<void>
  /** A consistent copy of production's database, in memory. */
  copyInMemory(): Promise<Database>
  /** Production's stores on `db`, for the copy's own execution. */
  executionsOn(db: Database): ExecutionStorage
  /** A storage on a branch: its directory, or its database in memory. */
  open(target: { readonly path: string } | { readonly db: Database }): TStorage
}

/**
 * The tables a branch keeps as production held them: its data, the shapes its objects fit and the
 * migrations run on them, members, projection state, where each sync stopped reading, and the
 * artifacts objects hold with what readers keep in them and what Sixb derived from them. Every table
 * in neither list fails a test, so each new one is a decision.
 */
export const SQLITE_BRANCH_KEPT_TABLES = [
  "objects",
  "links",
  "timeseries",
  "ontology_object_overrides",
  "ontology_link_overrides",
  "ontology_commits",
  "ontology_sources",
  "ontology_source_roots",
  "ontology_source_rows",
  "ontology_links_pending",
  "projection_runs",
  "executions",
  "sync_runs",
  "ontology_type_shapes",
  "ontology_migration_runs",
  "ontology_migration_run_lanes",
  "ontology_migrations_settled",
  "ontology_migration_staged_values",
  "object_vectors",
  "object_unique_values",
  "object_unique_properties",
  "object_artifact_refs",
  "artifacts",
  "artifact_versions",
  "artifact_restore_points",
  "artifact_state",
  "artifact_media",
  "artifact_pdfs",
  "artifact_board_previews",
  "artifact_video_renders",
  "auth_users",
  "auth_user_identities",
  "auth_group_memberships",
  "auth_service_accounts",
  "auth_service_account_group_memberships",
  "sixb_migrations",
  "sqlite_sequence",
  "sqlite_stat1",
] as const

/**
 * The tables a branch starts without, on purpose: a branch missing data is visible, a branch
 * holding a production session, credential or pending delivery is not. Sessions and credentials,
 * invitations and sign-in attempts, shared links, connections, conversations (an artifact's
 * comments and the threads it is shared in among them), AI accounting, run history (the Agent
 * turns that wrote an artifact) and pending work.
 */
export const SQLITE_BRANCH_EMPTIED_TABLES = [
  "auth_sessions",
  "auth_access_tokens",
  "auth_magic_links",
  "auth_device_authorizations",
  "auth_oidc_authorization_attempts",
  "auth_invitations",
  "auth_invitation_groups",
  "share_grants",
  "share_sessions",
  "file_download_grants",
  "file_upload_sessions",
  "agent_run_uploads",
  "connector_connections",
  "connector_authorizations",
  "connector_authorization_attempts",
  "connector_connection_runs",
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
  "artifact_access",
  "artifact_comments",
  "artifact_threads",
  "artifact_turn_writes",
  "artifact_frame_grants",
  "artifact_video_export_asks",
  "ai_model_call_usage",
  "ai_model_call_usage_groups",
  "ai_model_call_valuations",
  "ai_model_call_reservations",
  "ai_model_call_files",
  "ai_model_call_operations",
  "ai_usage_limits",
  "ai_usage_limit_periods",
  "activity_sources",
  "activity_visits",
  "activity_page_views",
  "activity_interactions",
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
  "workflow_definitions",
  "lake_retention_runs",
  "maintenance_heartbeats",
  "jobs",
  "event_log",
  "event_log_trims",
  "event_log_readers",
  "log_lines",
  "log_trims",
  "ontology_outbox",
  "object_vector_indexing",
  "dataset_ingest_deliveries",
  "dataset_ingest_state",
] as const

const MARKER = "branch.json"

export class SqliteStorageBranches<
  TStorage extends { close(): void },
> implements Branches<TStorage> {
  readonly #host: SqliteBranchHost<TStorage>
  /** Without a path, the only place branches live; with one, the storages `open` gave. */
  readonly #inMemory = new Map<string, TStorage>()
  readonly #opened = new Map<string, Set<TStorage>>()

  constructor(host: SqliteBranchHost<TStorage>) {
    this.#host = host
  }

  async create(name: string): Promise<undefined> {
    assertBranchName(name)
    const executionId = `exec_branch_${randomUUID()}`

    if (!this.#host.basePath) {
      if (this.#inMemory.has(name)) throw branchExists(name)
      const db = await this.#host.copyInMemory()

      try {
        prepareBranchDatabase(db, executionId)
      } catch (error) {
        db.close()
        throw error
      }
      await createCopyExecutions(db, executionId, this.#host.executionsOn(db))
      assertForeignKeys(db)

      if (this.#inMemory.has(name)) {
        db.close()
        throw branchExists(name)
      }
      this.#inMemory.set(name, this.#host.open({ db }))
      return
    }

    const directory = this.#directory(name)
    if ((await readMarker(directory)) !== null) throw branchExists(name)

    // A directory without its marker is a copy that stopped: it starts again.
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })

    try {
      const file = sqliteStoragePath(directory)
      await this.#host.copyTo(file)

      const db = new Database(file)
      try {
        prepareBranchDatabase(db, executionId)
        await createCopyExecutions(db, executionId, this.#host.executionsOn(db))
        assertForeignKeys(db)
      } finally {
        db.close()
      }

      await writeFile(join(directory, MARKER), JSON.stringify({ branch: name }))
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  async open(name: string): Promise<TStorage> {
    assertBranchName(name)

    if (!this.#host.basePath) {
      const branch = this.#inMemory.get(name)
      if (!branch) throw branchMissing(name)
      return branch
    }

    const directory = this.#directory(name)
    if ((await readMarker(directory)) !== name) throw branchMissing(name)

    const storage = this.#host.open({ path: directory })
    const opened = this.#opened.get(name) ?? new Set()
    opened.add(storage)
    this.#opened.set(name, opened)
    return storage
  }

  async list(): Promise<readonly string[]> {
    if (!this.#host.basePath) return [...this.#inMemory.keys()].sort()

    const root = join(this.#host.basePath, "branches")
    const entries = await readdir(root).catch(() => [])
    const names: string[] = []
    for (const entry of entries) {
      const name = await readMarker(join(root, entry))
      if (name !== null) names.push(name)
    }
    return names.sort()
  }

  async drop(name: string): Promise<void> {
    assertBranchName(name)

    for (const storage of this.#opened.get(name) ?? []) storage.close()
    this.#opened.delete(name)

    this.#inMemory.get(name)?.close()
    this.#inMemory.delete(name)

    if (this.#host.basePath) {
      await rm(this.#directory(name), { recursive: true, force: true })
    }
  }

  /** Closes every branch this storage opened, with production's storage. */
  close(): void {
    for (const opened of this.#opened.values()) for (const storage of opened) storage.close()
    this.#opened.clear()
    for (const storage of this.#inMemory.values()) storage.close()
    this.#inMemory.clear()
  }

  /** `<slug>-<hash>`: readable, and never shared by two names. */
  #directory(name: string): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .slice(0, 60)
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 12)
    return join(this.#host.basePath!, "branches", `${slug}-${hash}`)
  }
}

/**
 * Empties what a branch starts without. Each copied commit names the copy's execution, since the
 * executions that made them are run history, and so does a migration run production left open,
 * which the branch finishes on its copy; a service account forgets the session it was created in.
 * Foreign keys are off meanwhile: the copy's execution is recorded afterwards, and
 * `assertForeignKeys` checks the whole database then.
 */
function prepareBranchDatabase(db: Database, executionId: string): void {
  db.run("PRAGMA foreign_keys = OFF")
  try {
    db.transaction(() => {
      for (const table of SQLITE_BRANCH_EMPTIED_TABLES) db.run(`DELETE FROM "${table}"`)

      // A telemetry projection has no source: its runs say which rows it applied. They stay whole,
      // with their executions and commits, and the branch finishes one still open on its copy.
      db.run("DELETE FROM projection_runs WHERE materialization_protocol <> 'telemetry'")
      const kept = "SELECT project_id, execution_id FROM projection_runs"
      db.run(`DELETE FROM executions WHERE (project_id, id) NOT IN (${kept})`)
      db.run(
        `UPDATE ontology_commits SET execution_id = ? WHERE (project_id, execution_id) NOT IN (${kept})`,
        [executionId]
      )

      // Where each sync stopped reading: the last of its runs that succeeded, with its checkpoint.
      // The branch's first run reads on from there, where it would otherwise append every row again.
      // The runs of connected accounts stay behind with their connections.
      db.run(`DELETE FROM sync_runs WHERE (project_id, id) NOT IN (
        SELECT project_id, id FROM (
          SELECT project_id, id, ROW_NUMBER() OVER (
            PARTITION BY project_id, sync_id
            ORDER BY COALESCE(started_at, queued_at) DESC, id DESC
          ) AS place
          FROM sync_runs WHERE status = 'succeeded' AND connection_id IS NULL
        ) WHERE place = 1
      )`)
      db.run("UPDATE sync_runs SET execution_id = ? || ':' || id", [executionId])

      db.run("UPDATE ontology_migration_runs SET execution_id = ?", [executionId])
      db.run("UPDATE auth_service_accounts SET created_by_session_id = NULL")
    })()
  } finally {
    db.run("PRAGMA foreign_keys = ON")
  }
}

/** The executions the copy names: one in each project with commits, and one for each sync run. */
async function createCopyExecutions(
  db: Database,
  executionId: string,
  executions: ExecutionStorage
): Promise<void> {
  const projects = db
    .query<{ project_id: string }, []>("SELECT DISTINCT project_id FROM ontology_commits")
    .all()
  const runs = db
    .query<{ project_id: string; execution_id: string }, []>(
      "SELECT project_id, execution_id FROM sync_runs"
    )
    .all()

  await executions.createMany([
    ...projects.map((project) => branchCopyExecution(project.project_id, executionId)),
    ...runs.map((run) => branchCopyExecution(run.project_id, run.execution_id)),
  ])
}

function assertForeignKeys(db: Database): void {
  const [violation] = db
    .query<{ table: string; parent: string }, []>("PRAGMA foreign_key_check")
    .all()
  if (violation) {
    throw new Error(
      `[SixbSqlite] A branch's copy holds rows of '${violation.table}' pointing at '${violation.parent}' rows it does not hold: a table a branch empties is still referenced by one it keeps, or production's database holds such rows already.`
    )
  }
}

/**
 * The kernel operation that loads a branch's data. The executions that made production's commits
 * are run history, which a branch starts without.
 */
function branchCopyExecution(projectId: string, executionId: string): CreateExecutionInput {
  const operation = { type: "storage.createBranch", copyId: executionId } as const
  return {
    id: executionId,
    projectId,
    executor: { type: "kernel", operation },
    source: { type: "http", requestId: executionId },
    correlationId: executionId,
    authorizationRef: { type: "kernel", operation },
    requesterGroupIds: [],
  }
}

/** The branch a directory holds, from its marker; null without one. */
async function readMarker(directory: string): Promise<string | null> {
  const marker = join(directory, MARKER)
  if (!existsSync(marker)) return null

  const state = JSON.parse(await readFile(marker, "utf8")) as { readonly branch?: unknown }
  return typeof state.branch === "string" ? state.branch : null
}

function assertBranchName(name: string): void {
  assertCoreBranchName(name, (message) => new Error(`[SixbSqlite] ${message}`))
}

function branchExists(name: string): Error {
  return new Error(
    `[SixbSqlite] Branch '${name}' exists already: open it, or drop it to create it again.`
  )
}

function branchMissing(name: string): Error {
  return new Error(`[SixbSqlite] No branch '${name}' in this storage: create it first.`)
}
