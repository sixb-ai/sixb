import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  checkStorageSchema,
  isMigrationCapableStorage,
  type MigrationStatus,
  migrateStorage,
  type Storage,
} from "@sixb/core"
import { moveOutboxBeforeStart } from "@sixb/core/internal/events"
import {
  checkTypeShapes,
  recordTypeShapes,
  TypeShapeMismatchError,
} from "@sixb/core/internal/storage"
import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import type { ProductionRole } from "./production-roles"

/** Set to `1` to start a role without bringing the storage schema up to date. */
const SKIP_ENV_VAR = "SIXB_SKIP_MIGRATION"

export interface RoleStorageMigrationOptions {
  readonly role: ProductionRole
  /** `--no-migrate`. Combines with `SIXB_SKIP_MIGRATION=1`; either one opts out. */
  readonly noMigrate?: boolean
  readonly env?: Record<string, string | undefined>
  /**
   * Called once, only when a migration is about to run. A schema change can take minutes, and
   * a process that looks stuck is a process an operator restarts.
   */
  readonly onStart?: () => void
}

export type RoleStorageMigrationOutcome =
  /** Steps were applied; `applied` names them. */
  | "migrated"
  /** The schema was already at the latest version. */
  | "current"
  /** The configured storage exposes no migrators, so there is no schema to migrate. */
  | "skipped"
  /** The operator opted out with `--no-migrate` or `SIXB_SKIP_MIGRATION=1`. */
  | "disabled"

export interface RoleStorageMigration {
  readonly outcome: RoleStorageMigrationOutcome
  /** Migration step ids that this process applied, in order. */
  readonly applied: readonly string[]
  /** One line for the role's startup panel, naming what ran, or `null` when nothing did. */
  readonly summary: string | null
}

/**
 * Brings the storage schema up to date before a production role starts serving, so a forgotten
 * `sixb db migrate` cannot surface as a missing column on the first request.
 *
 * It also refuses to serve code the stored objects may not fit. A role never reads data to decide:
 * it compares the recorded shapes with the code's. It records what the code adds or widens, starts
 * the release before the recorded shape again, and leaves the rest to `sixb db migrate`, which
 * runs before the new release starts.
 *
 * Concurrent replicas are handled below this call: Postgres serializes migrators on a session
 * advisory lock, and every adapter refuses a history it does not recognize, so late replicas
 * no-op instead of racing. SQLite is the exception, and its error is translated rather than
 * passed through raw.
 *
 * Then, before the role writes anything, it moves what the previous version left in its outbox
 * into the event log (`moveOutboxBeforeStart`).
 */
export async function migrateStorageForRole(
  sixb: LoadedSixbHost,
  options: RoleStorageMigrationOptions
): Promise<RoleStorageMigration> {
  const migration = await migrateSchemaForRole(sixb, options)

  await moveOutboxBeforeStart(sixb)
  return migration
}

async function migrateSchemaForRole(
  sixb: LoadedSixbHost,
  options: RoleStorageMigrationOptions
): Promise<RoleStorageMigration> {
  const { role } = options
  const env = options.env ?? process.env
  const skippedByEnv = env[SKIP_ENV_VAR] === "1"

  // An opt-out says so out loud. Silence here is what made the old missing-migration
  // failure so hard to place, and this is the path an operator chose deliberately.
  if (options.noMigrate || skippedByEnv) {
    await refuseUnfitShapes(sixb)

    const source = options.noMigrate ? "--no-migrate" : `${SKIP_ENV_VAR}=1`
    return {
      outcome: "disabled",
      applied: [],
      summary: `migration skipped (${source}); run \`sixb db migrate\` separately`,
    }
  }

  options.onStart?.()
  const result = await runMigration(sixb, role)

  if (result.status === "skipped") {
    return { outcome: "skipped", applied: [], summary: null }
  }

  const applied = result.reports.flatMap((report) => report.applied)

  if (result.queries?.status === "prepared") {
    return {
      outcome: "migrated",
      applied,
      summary: `${applied.length ? `migrated: ${applied.join(", ")}; ` : ""}query indexes prepared`,
    }
  }

  if (applied.length === 0) {
    return { outcome: "current", applied, summary: "schema up to date" }
  }

  return {
    outcome: "migrated",
    applied,
    summary: `migrated: ${applied.join(", ")}`,
  }
}

/**
 * The storage adapters `sixb db migrate` would bring up to date, read without touching the
 * schema. A state a migration does not resolve, such as a history this build does not know,
 * throws: migrating would fail too.
 */
export async function findPendingMigrations(storage: Storage): Promise<readonly MigrationStatus[]> {
  if (!isMigrationCapableStorage(storage)) return []

  const statuses = await Promise.all(storage.migrators.map((migrator) => migrator.status()))
  const pending: MigrationStatus[] = []

  for (const status of statuses) {
    if (status.state === "current") continue

    if (status.state === "pending" || status.state === "uninitialized") {
      pending.push(status)
      continue
    }

    throw new SixbCliError(`[SixbCLI] ${status.adapterId} cannot be migrated: ${status.state}.`, {
      remediation: status.reason,
    })
  }

  return pending
}

/**
 * What a role started with `--no-migrate` still does with the shapes: refuse code the stored
 * objects may not fit, and record the compatible changes of code that fits. That covers the
 * release before a deploy, started again: what the deploy narrowed goes back as it defines it, so
 * the next deploy probes it, and what the deploy added stays recorded, so the next deploy still
 * probes its removal. A schema that isn't current is the readiness probe's to report.
 */
async function refuseUnfitShapes(sixb: LoadedSixbHost): Promise<void> {
  if (!(await checkStorageSchema(sixb.storage)).ok) return

  const check = await checkTypeShapes({
    storage: sixb.storage,
    projectId: sixb.id,
    ontology: sixb.definitions.ontology,
    migrations: sixb.definitions.migrations.list(),
    mode: "role",
  })
  if (check.blocked) throw new TypeShapeMismatchError(check)

  await recordTypeShapes(sixb.storage, check)
}

async function runMigration(sixb: LoadedSixbHost, role: ProductionRole) {
  try {
    return await migrateStorage(sixb.storage, {
      projectId: sixb.id,
      ontology: sixb.definitions.ontology,
      security: sixb.definitions.security,
      migrations: sixb.definitions.migrations.list(),
      ontologyShapes: "role",
    })
  } catch (error) {
    throw isBusyDatabaseError(error) ? concurrentMigrationError(error, role) : error
  }
}

/**
 * SQLite has no cross-process migration lock, so two roles starting at the same moment
 * on the same file collide. The raw `SQLITE_BUSY` says nothing about why or what to do,
 * and it is the one concurrency case the layers below cannot serialize for us.
 */
function concurrentMigrationError(error: unknown, role: ProductionRole): Error {
  const detail = error instanceof Error ? error.message : String(error)

  return new SixbCliError(
    `[SixbCLI] \`sixb serve ${role}\` could not migrate storage because the database was locked ` +
      `by another process: ${detail}. SQLite has no cross-process migration lock, so roles ` +
      `starting together on the same file collide.`,
    {
      cause: error,
      remediation:
        "Run `sixb db migrate` once before starting the roles and start them with " +
        "`--no-migrate`, or move to a storage provider that serializes migrations across " +
        "processes.",
    }
  )
}

function isBusyDatabaseError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : ""
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(message)
}

/**
 * Set by a deploy target to a file path: the migrating command writes the run's id there as soon
 * as an ontology migration run is past its point of no return, whatever happens to the command
 * afterwards, so the target knows the previous release must not start again.
 */
export const MIGRATION_RUN_MARKER_ENV_VAR = "SIXB_MIGRATION_RUN_MARKER"

/** `onMigrationRunStarted` for the migrating commands: writes the deploy's marker, when asked. */
export async function markMigrationRunStarted(
  runId: string,
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  const path = env[MIGRATION_RUN_MARKER_ENV_VAR]
  if (!path) return

  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${runId}\n`)
}
