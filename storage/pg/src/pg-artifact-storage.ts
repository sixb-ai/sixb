import type { FileRef } from "@sixb/core"
import { ARTIFACT_COMMENT_LIMITS } from "@sixb/core/artifacts"
import {
  ARTIFACT_RESTORE_POINTS,
  artifactAccessPrincipalId,
  artifactStateBytes,
  artifactStorageErrors,
  checkArtifactStateWrite,
  type KeptRestorePoint,
  othersCommented,
  parseArtifactAccessRow,
  parseArtifactBoardPreviewRow,
  parseArtifactCommentRow,
  parseArtifactFrameGrantRow,
  parseArtifactMediaRow,
  parseArtifactPdfRow,
  parseArtifactRestorePointRow,
  parseArtifactRow,
  parseArtifactStateRow,
  parseArtifactTurnWriteRow,
  parseArtifactVersionRow,
  parseArtifactVideoExportAskRow,
  parseArtifactVideoRenderRow,
  restorePointBeforeWrite,
  restorePointRevision,
  storedCommentAnchor,
  turnUndoable,
} from "@sixb/core/internal/storage"
import type {
  ArtifactAccessEntry,
  ArtifactBoardPreviewRecord,
  ArtifactCommentKey,
  ArtifactCommentRecord,
  ArtifactFrameGrantRecord,
  ArtifactMediaRecord,
  ArtifactPdfKeyInput,
  ArtifactPdfRecord,
  ArtifactRecord,
  ArtifactRestorePointRecord,
  ArtifactStateEntry,
  ArtifactStateKeyInput,
  ArtifactStateScope,
  ArtifactStorage,
  ArtifactTurnInput,
  ArtifactTurnWriteRecord,
  ArtifactVersionInput,
  ArtifactVersionRecord,
  ArtifactVideoExportAskRecord,
  ArtifactVideoRenderKey,
  ArtifactVideoRenderRecord,
  CopyArtifactInput,
  CreateArtifactCommentInput,
  CreateArtifactInput,
  DeleteArtifactAccessInput,
  DeleteArtifactInput,
  DeleteExpiredArtifactFrameGrantsInput,
  FindArtifactFrameGrantInput,
  FreezeArtifactVersionInput,
  GetArtifactInput,
  GetArtifactRestorePointInput,
  GetArtifactVersionInput,
  ListArtifactBoardPreviewsInput,
  ListArtifactMediaInput,
  ListArtifactsInput,
  ListArtifactsResult,
  ListArtifactThreadIdsInput,
  ListArtifactVersionsInput,
  ListArtifactVersionsResult,
  ListArtifactVideoRendersInput,
  ListReferencingVersionsInput,
  PublishArtifactVersionInput,
  PublishedArtifactVersion,
  PutArtifactAccessInput,
  PutArtifactBoardPreviewsInput,
  ResolveArtifactCommentInput,
  RestoreArtifactInput,
  SetArtifactStateInput,
  UndoArtifactTurnInput,
  UndoneArtifactTurn,
  UpdateArtifactCommentInput,
} from "@sixb/core/storage"
import { readerConversations } from "./agents/readers"
import type { SQLClient, SqlParameter } from "./pg-client"
import {
  PG_LOCK_SCOPE_MASK_64,
  type PgStoreClient,
  runPgRead,
  runPgTransaction,
} from "./transactions"

interface PgRow {
  readonly [column: string]: unknown
}

// Quoted aliases give the shared row parsers their camelCase keys; an unquoted alias would fold to
// lower case.
const ARTIFACT_COLUMNS = `
  project_id AS "projectId", id, kind, title,
  owner_principal_type AS "ownerPrincipalType", owner_principal_id AS "ownerPrincipalId",
  latest_version AS "latestVersion", revision, created_at AS "createdAt",
  updated_at AS "updatedAt", document, document_revision AS "documentRevision"
`

/** What a version and a restore point both hold, and who last wrote it from where. */
const CONTENT_COLUMNS = `
  title, entry, files, outline, refs, author_principal_type AS "authorPrincipalType",
  author_principal_id AS "authorPrincipalId", origin_thread_id AS "originThreadId",
  origin_run_id AS "originRunId", updated_at AS "updatedAt"
`

const VERSION_COLUMNS = `
  project_id AS "projectId", artifact_id AS "artifactId", version, revision, ${CONTENT_COLUMNS},
  created_at AS "createdAt", frozen_at AS "frozenAt",
  frozen_by_principal_type AS "frozenByPrincipalType",
  frozen_by_principal_id AS "frozenByPrincipalId"
`

const RESTORE_POINT_COLUMNS = `
  project_id AS "projectId", artifact_id AS "artifactId", revision, version, frozen,
  ${CONTENT_COLUMNS}, reason, turn_run_id AS "turnRunId", created_at AS "createdAt"
`

const TURN_WRITE_COLUMNS = `artifact_id AS "artifactId", created, revision, writes`

const FRAME_GRANT_COLUMNS = `
  project_id AS "projectId", token_hash AS "tokenHash", artifact_id AS "artifactId", version,
  restore_point AS "restorePoint", files_digest AS "filesDigest", targets, created_at AS "createdAt", expires_at AS "expiresAt"
`

const COMMENT_COLUMNS = `
  project_id AS "projectId", artifact_id AS "artifactId", id, parent_id AS "parentId", anchor,
  body, author_principal_type AS "authorPrincipalType", author_principal_id AS "authorPrincipalId",
  author_name AS "authorName", author_grant_id AS "authorGrantId",
  created_at AS "createdAt", edited_at AS "editedAt", resolved_at AS "resolvedAt",
  resolved_by_principal_type AS "resolvedByPrincipalType",
  resolved_by_principal_id AS "resolvedByPrincipalId",
  origin_thread_id AS "originThreadId", origin_run_id AS "originRunId"
`

const STATE_COLUMNS = `key, value, size_bytes AS "sizeBytes", updated_at AS "updatedAt"`

const ACCESS_COLUMNS = `
  principal_type AS "principalType", principal_id AS "principalId", role,
  added_by_type AS "addedByType", added_by_id AS "addedById", added_at AS "addedAt"`

const BOARD_PREVIEW_COLUMNS = `
  project_id AS "projectId", render_key AS "renderKey", theme, size, file,
  created_at AS "createdAt"
`

const PDF_COLUMNS = `
  project_id AS "projectId", render_key AS "renderKey", file, pages, failure,
  created_at AS "createdAt"
`

const MEDIA_COLUMNS = `
  project_id AS "projectId", digest, parts, attempts, updated_at AS "updatedAt"
`

const VIDEO_RENDER_COLUMNS = `
  project_id AS "projectId", key, file, failure, lacks, created_at AS "createdAt"
`

export class PgArtifactStorage implements ArtifactStorage {
  constructor(private readonly sql: PgStoreClient) {}

  async create(input: CreateArtifactInput): Promise<PublishedArtifactVersion> {
    return runPgTransaction(this.sql, async (tx) => {
      const content = input.version
      const [artifact] = await tx<PgRow[]>`
        INSERT INTO artifacts (
          project_id, id, kind, title, owner_principal_type, owner_principal_id,
          latest_version, next_version, revision, created_at, updated_at, document,
          document_revision
        ) VALUES (
          ${input.projectId}, ${input.id}, ${input.kind}, ${content.title},
          ${input.owner.type}, ${input.owner.id}, 1, 2, 1,
          ${content.updatedAt}, ${content.updatedAt}, ${documentJson(input.document)}::text::jsonb,
          ${input.document ? 1 : null}
        )
        ON CONFLICT (project_id, id) DO NOTHING
        RETURNING ${tx.unsafe(ARTIFACT_COLUMNS)}
      `
      if (!artifact) throw artifactStorageErrors.exists(input.id)

      const version = await insertVersion(tx, {
        projectId: input.projectId,
        artifactId: input.id,
        version: 1,
        revision: 1,
        content,
      })
      await shareIn(tx, input.projectId, input.id, content, input.turnRunId)
      if (input.turnRunId) {
        await recordTurnWrite(tx, {
          projectId: input.projectId,
          artifactId: input.id,
          turnRunId: input.turnRunId,
          created: true,
          revision: 1,
        })
      }

      return { artifact: parseArtifactRow(artifact), version }
    })
  }

  async publish(input: PublishArtifactVersionInput): Promise<PublishedArtifactVersion> {
    return runPgTransaction(this.sql, async (tx) => {
      const current = await lockArtifact(tx, input.projectId, input.artifactId)
      if (!current) throw artifactStorageErrors.notFound(input.artifactId)
      const { artifact } = current
      if (artifact.kind !== input.kind) {
        throw artifactStorageErrors.kindMismatch(input.artifactId, artifact.kind, input.kind)
      }

      // Under the row lock: a write from the same base after this one finds it moved.
      const latest = await latestVersion(tx, artifact)
      assertBase(artifact, latest, input.baseRevision)

      const { turnRunId } = input
      const point = restorePointBeforeWrite(latest, input, {
        turnWrote: turnRunId !== undefined && (await turnWrote(tx, artifact, turnRunId)),
        lastPointAt: await lastPointAt(tx, artifact),
      })
      if (point) await keepRestorePoint(tx, latest, point)

      const written = await writeLatest(tx, current, latest, input.version, input.document)
      await shareIn(tx, input.projectId, input.artifactId, input.version, turnRunId)
      if (turnRunId) {
        await recordTurnWrite(tx, {
          projectId: input.projectId,
          artifactId: input.artifactId,
          turnRunId,
          created: false,
          revision: written.artifact.revision,
        })
      }

      return written
    })
  }

  async freeze(input: FreezeArtifactVersionInput): Promise<PublishedArtifactVersion> {
    return runPgTransaction(this.sql, async (tx) => {
      const current = await lockArtifact(tx, input.projectId, input.artifactId)
      if (!current) throw artifactStorageErrors.notFound(input.artifactId)
      const { artifact } = current

      const latest = await latestVersion(tx, artifact)
      if (latest.frozenAt) return { artifact, version: latest }
      assertBase(artifact, latest, input.baseRevision)

      const revision = artifact.revision + 1
      const [version] = await tx<PgRow[]>`
        UPDATE artifact_versions
        SET revision = ${revision}, frozen_at = ${input.frozenAt},
            frozen_by_principal_type = ${input.frozenBy.type},
            frozen_by_principal_id = ${input.frozenBy.id}
        WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
          AND version = ${latest.version}
        RETURNING ${tx.unsafe(VERSION_COLUMNS)}
      `
      const [updated] = await tx<PgRow[]>`
        UPDATE artifacts
        SET revision = ${revision}, updated_at = ${input.frozenAt},
            -- A freeze keeps the content, so a document that held it still does.
            document_revision = CASE WHEN document_revision = ${artifact.revision}::int
                                     THEN ${revision}::int ELSE document_revision END
        WHERE project_id = ${input.projectId} AND id = ${input.artifactId}
        RETURNING ${tx.unsafe(ARTIFACT_COLUMNS)}
      `
      return {
        artifact: parseArtifactRow(updated as PgRow),
        version: parseArtifactVersionRow(version as PgRow),
      }
    })
  }

  async listRestorePoints(input: GetArtifactInput): Promise<ArtifactRestorePointRecord[]> {
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(RESTORE_POINT_COLUMNS)} FROM artifact_restore_points
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
      ORDER BY revision DESC
    `
    return rows.map(parseArtifactRestorePointRow)
  }

  async getRestorePoint(
    input: GetArtifactRestorePointInput
  ): Promise<ArtifactRestorePointRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(RESTORE_POINT_COLUMNS)} FROM artifact_restore_points
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND revision = ${input.revision}
    `
    return row ? parseArtifactRestorePointRow(row) : null
  }

  async restoreTo(input: RestoreArtifactInput): Promise<PublishedArtifactVersion> {
    return runPgTransaction(this.sql, async (tx) => {
      const current = await lockArtifact(tx, input.projectId, input.artifactId)
      if (!current) throw artifactStorageErrors.notFound(input.artifactId)
      const { artifact } = current

      const { from } = input
      const [row] =
        typeof from === "number"
          ? await tx<PgRow[]>`
              SELECT ${tx.unsafe(VERSION_COLUMNS)} FROM artifact_versions
              WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
                AND version = ${from}
            `
          : await tx<PgRow[]>`
              SELECT ${tx.unsafe(RESTORE_POINT_COLUMNS)} FROM artifact_restore_points
              WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
                AND revision = ${restorePointRevision(from)}
            `
      if (!row) throw artifactStorageErrors.restoredNotFound(input.artifactId, from)
      const restored =
        typeof from === "number" ? parseArtifactVersionRow(row) : parseArtifactRestorePointRow(row)

      const latest = await latestVersion(tx, artifact)
      assertBase(artifact, latest, input.baseRevision)

      // What the restore replaces is kept first, so the restore can be undone.
      await keepRestorePoint(tx, latest, { reason: "restore", createdAt: input.restoredAt })
      return writeLatest(
        tx,
        current,
        latest,
        {
          title: restored.title,
          entry: restored.entry,
          files: restored.files,
          outline: restored.outline,
          references: restored.references,
          author: input.author,
          updatedAt: input.restoredAt,
        },
        input.document
      )
    })
  }

  async listTurnWrites(input: ArtifactTurnInput): Promise<ArtifactTurnWriteRecord[]> {
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(TURN_WRITE_COLUMNS)} FROM artifact_turn_writes
      WHERE project_id = ${input.projectId} AND turn_run_id = ${input.turnRunId}
      ORDER BY artifact_id COLLATE "C"
    `
    return rows.map(parseArtifactTurnWriteRow)
  }

  async undoTurnWrites(input: UndoArtifactTurnInput): Promise<UndoneArtifactTurn> {
    return runPgTransaction(this.sql, async (tx) => {
      const { projectId, turnRunId, laterTurnRunIds = [] } = input
      const later = [...laterTurnRunIds]

      // Lock the turn's artifacts first, in id order so two of these never deadlock. A write
      // holds the same lock, and under READ COMMITTED each statement below then reads a snapshot
      // taken after any write that held it committed: a revision read here is the artifact's.
      await tx`
        SELECT id FROM artifacts
        WHERE project_id = ${projectId} AND id IN (
          SELECT artifact_id FROM artifact_turn_writes
          WHERE project_id = ${projectId} AND turn_run_id = ${turnRunId}
        )
        ORDER BY id
        FOR UPDATE
      `
      // Each write beside the artifact's revision now, and the writes of the later turns undone
      // with it.
      const rows = await tx<PgRow[]>`
        SELECT w.artifact_id AS "artifactId", w.created, w.revision, w.writes,
          a.revision AS "currentRevision",
          (SELECT COALESCE(SUM(l.writes), 0) FROM artifact_turn_writes l
           WHERE l.project_id = w.project_id AND l.artifact_id = w.artifact_id
             AND l.turn_run_id = ANY(${later}::text[])) AS "laterWrites"
        FROM artifact_turn_writes w
        JOIN artifacts a ON a.project_id = w.project_id AND a.id = w.artifact_id
        WHERE w.project_id = ${projectId} AND w.turn_run_id = ${turnRunId}
        ORDER BY w.artifact_id COLLATE "C"
      `

      const restored: PublishedArtifactVersion[] = []
      const deleted: string[] = []
      for (const row of rows) {
        const own = parseArtifactTurnWriteRow(row)
        const write = { ...own, writes: own.writes + Number(row.laterWrites) }
        const revision = Number(row.currentRevision)

        if (write.created) {
          if (!turnUndoable({ write, revision })) continue

          const comments = await tx<PgRow[]>`
            SELECT ${tx.unsafe(COMMENT_COLUMNS)} FROM artifact_comments
            WHERE project_id = ${projectId} AND artifact_id = ${write.artifactId}
          `
          if (othersCommented(comments.map(parseArtifactCommentRow), input)) continue

          await tx`DELETE FROM artifacts WHERE project_id = ${projectId} AND id = ${write.artifactId}`
          deleted.push(write.artifactId)
          continue
        }

        const undone = await undoTurn(
          tx,
          projectId,
          write,
          turnRunId,
          input.documents?.[write.artifactId]
        )
        if (undone) restored.push(undone)
      }

      // An artifact undone holds its restore point again, and leaves the threads only the turn
      // shared it in; one kept stays where it was made. A deleted one took its own with it. The
      // later turns undone with it leave it too, and one kept keeps their records for their own
      // undo.
      if (restored.length > 0) {
        const undone = restored.map(({ artifact }) => artifact.id)
        const turns = [turnRunId, ...laterTurnRunIds]
        await tx`
          DELETE FROM artifact_restore_points
          WHERE project_id = ${projectId} AND turn_run_id = ANY(${turns}::text[])
            AND artifact_id IN ${tx(undone)}
        `
        await tx`
          DELETE FROM artifact_threads
          WHERE project_id = ${projectId} AND linked_by_run_id = ANY(${turns}::text[])
            AND NOT copied AND artifact_id IN ${tx(undone)}
        `
        await tx`
          DELETE FROM artifact_turn_writes
          WHERE project_id = ${projectId} AND turn_run_id = ANY(${later}::text[])
            AND artifact_id IN ${tx(undone)}
        `
      }
      await tx`
        DELETE FROM artifact_turn_writes
        WHERE project_id = ${projectId} AND turn_run_id = ${turnRunId}
      `

      return { restored, deleted }
    })
  }

  async get(input: GetArtifactInput): Promise<ArtifactRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(ARTIFACT_COLUMNS)} FROM artifacts
      WHERE project_id = ${input.projectId} AND id = ${input.id}
    `
    return row ? parseArtifactRow(row) : null
  }

  async list(input: ListArtifactsInput): Promise<ListArtifactsResult> {
    const where = ["a.project_id = $1"]
    const params: SqlParameter[] = [input.projectId]
    if (input.owner) {
      where.push(`a.owner_principal_type = $${params.length + 1}`)
      params.push(input.owner.type)
      where.push(`a.owner_principal_id = $${params.length + 1}`)
      params.push(input.owner.id)
    }
    if (input.threadId !== undefined) {
      where.push(
        `EXISTS (
          SELECT 1 FROM artifact_threads t
          WHERE t.project_id = a.project_id AND t.artifact_id = a.id
            AND t.thread_id = $${params.length + 1}
        )`
      )
      params.push(input.threadId)
    }
    if (input.sharedWith !== undefined) {
      // Someone else's artifact, shared with the user, one of their groups, or the project.
      const user = `$${params.length + 1}`
      const groups = `$${params.length + 2}::text[]`
      where.push(
        `NOT (a.owner_principal_type = 'user' AND a.owner_principal_id = ${user})
        AND EXISTS (
          SELECT 1 FROM artifact_access s
          WHERE s.project_id = a.project_id AND s.artifact_id = a.id AND (
            (s.principal_type = 'user' AND s.principal_id = ${user})
            OR (s.principal_type = 'group' AND s.principal_id = ANY(${groups}))
            OR s.principal_type = 'project'
          )
        )`
      )
      params.push(input.sharedWith.user.id, [...input.sharedWith.groupIds])
    }
    if (input.kind !== undefined) {
      where.push(`a.kind = $${params.length + 1}`)
      params.push(input.kind)
    }
    const clause = where.join(" AND ")
    const offset = input.offset ?? 0

    // A conversation shares few artifacts, which each of its turns reads as it starts.
    const work = input.threadId === undefined ? "scan" : "short"

    return runPgRead(this.sql, work, async (sql) => {
      const [counted] = await sql.unsafe<{ total: number }[]>(
        `SELECT COUNT(*)::int AS total FROM artifacts a WHERE ${clause}`,
        params
      )
      const rows = await sql.unsafe<PgRow[]>(
        `SELECT ${ARTIFACT_COLUMNS} FROM artifacts a WHERE ${clause}
         ORDER BY a.updated_at DESC, a.id ASC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, input.limit ?? null, offset]
      )
      const total = counted?.total ?? 0

      return { artifacts: rows.map(parseArtifactRow), hasMore: offset + rows.length < total, total }
    })
  }

  async getVersion(input: GetArtifactVersionInput): Promise<ArtifactVersionRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(VERSION_COLUMNS)} FROM artifact_versions
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND version = ${input.version}
    `
    return row ? parseArtifactVersionRow(row) : null
  }

  async listThreadIds(input: ListArtifactThreadIdsInput): Promise<string[]> {
    if (!input.reader) {
      const rows = await this.sql<{ thread_id: string }[]>`
        SELECT thread_id FROM artifact_threads
        WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
        ORDER BY thread_id COLLATE "C"
      `
      return rows.map((row) => row.thread_id)
    }

    // A reader's: each of their conversations, looked up among the artifact's by its key. LIMIT
    // keeps it a lookup per conversation, rather than a read of every thread it is shared in.
    const rows = await this.sql<{ thread_id: string }[]>`
      SELECT readable.thread_id
      FROM (${readerConversations(this.sql, input.projectId, input.reader)}) AS readable
      CROSS JOIN LATERAL (
        SELECT 1 FROM artifact_threads AS shared
        WHERE shared.project_id = ${input.projectId}
          AND shared.artifact_id = ${input.id}
          AND shared.thread_id = readable.thread_id
        LIMIT 1
      ) AS linked
      ORDER BY readable.thread_id COLLATE "C"
    `
    return rows.map((row) => row.thread_id)
  }

  async copy(input: CopyArtifactInput): Promise<ArtifactRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      // The share lock keeps the source from being deleted or written while it is copied, so the
      // copy holds every version it has, as it is.
      const [source] = await tx<PgRow[]>`
        SELECT id FROM artifacts WHERE project_id = ${input.projectId} AND id = ${input.sourceId}
        FOR SHARE
      `
      if (!source) throw artifactStorageErrors.notFound(input.sourceId)

      const [artifact] = await tx<PgRow[]>`
        INSERT INTO artifacts (
          project_id, id, kind, title, owner_principal_type, owner_principal_id,
          latest_version, next_version, revision, created_at, updated_at, document,
          document_revision
        )
        SELECT project_id, ${input.id}, kind, title, ${input.owner.type}, ${input.owner.id},
               latest_version, next_version, revision, created_at, updated_at, document,
               document_revision
        FROM artifacts WHERE project_id = ${input.projectId} AND id = ${input.sourceId}
        ON CONFLICT (project_id, id) DO NOTHING
        RETURNING ${tx.unsafe(ARTIFACT_COLUMNS)}
      `
      if (!artifact) throw artifactStorageErrors.exists(input.id)

      await tx`
        INSERT INTO artifact_versions (
          project_id, artifact_id, version, revision, title, entry, files, outline, refs,
          author_principal_type, author_principal_id, created_at, updated_at, frozen_at,
          frozen_by_principal_type, frozen_by_principal_id
        )
        SELECT project_id, ${input.id}, version, revision, title, entry, files, outline, refs,
               author_principal_type, author_principal_id, created_at, updated_at, frozen_at,
               frozen_by_principal_type, frozen_by_principal_id
        FROM artifact_versions
        WHERE project_id = ${input.projectId} AND artifact_id = ${input.sourceId}
      `

      if (input.outlineOf) {
        const copied = await tx<PgRow[]>`
          SELECT ${tx.unsafe(VERSION_COLUMNS)} FROM artifact_versions
          WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
        `
        for (const version of copied.map(parseArtifactVersionRow)) {
          const outline = input.outlineOf(version)
          if (!outline) continue

          await tx`
            UPDATE artifact_versions SET outline = ${JSON.stringify(outline)}::text::jsonb
            WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
              AND version = ${version.version}
          `
        }
      }
      await tx`
        INSERT INTO artifact_threads (project_id, artifact_id, thread_id, shared_at, copied)
        VALUES (
          ${input.projectId}, ${input.id}, ${input.threadId}, ${input.copiedAt ?? new Date()}, TRUE
        )
      `
      return parseArtifactRow(artifact)
    })
  }

  async listVersions(input: ListArtifactVersionsInput): Promise<ListArtifactVersionsResult> {
    const [counted] = await this.sql<{ total: number }[]>`
      SELECT COUNT(*)::int AS total FROM artifact_versions
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
    `
    const offset = input.offset ?? 0
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(VERSION_COLUMNS)} FROM artifact_versions
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
      ORDER BY version DESC
      LIMIT ${input.limit ?? null} OFFSET ${offset}
    `
    const total = counted?.total ?? 0
    return {
      versions: rows.map(parseArtifactVersionRow),
      hasMore: offset + rows.length < total,
      total,
    }
  }

  async listReferencingVersions(
    input: ListReferencingVersionsInput
  ): Promise<ArtifactVersionRecord[]> {
    // An address names the artifact when the id is followed by nothing, a version, a file, or a
    // part.
    const prefix = `artifact:${input.artifactId}`
    const read = (sql: SQLClient) => sql<PgRow[]>`
      SELECT ${sql.unsafe(VERSION_COLUMNS)} FROM artifact_versions v
      WHERE project_id = ${input.projectId} AND (artifact_id, version) IN (
        SELECT id, latest_version FROM artifacts WHERE project_id = ${input.projectId}
      ) AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(v.refs) r
        WHERE left(r ->> 'address', ${prefix.length}::int) = ${prefix}
          AND substr(r ->> 'address', ${prefix.length + 1}::int, 1) IN ('', '@', '/', '#')
      )
      ORDER BY artifact_id
    `
    const rows = await runPgRead(this.sql, "scan", read)
    return rows.map(parseArtifactVersionRow)
  }

  async createFrameGrant(record: ArtifactFrameGrantRecord): Promise<void> {
    const rows = await this.sql`
      INSERT INTO artifact_frame_grants
        (project_id, token_hash, artifact_id, version, restore_point, files_digest, targets,
         created_at, expires_at)
      SELECT ${record.projectId}, ${record.tokenHash}, ${record.artifactId}, ${record.version},
             ${record.restorePoint ?? null}::int, ${record.filesDigest}, ${JSON.stringify(record.targets)}::text::jsonb,
             ${record.createdAt}, ${record.expiresAt}
      WHERE EXISTS (
        SELECT 1 FROM artifacts WHERE project_id = ${record.projectId} AND id = ${record.artifactId}
      )
      RETURNING token_hash
    `
    if (rows.length === 0) throw artifactStorageErrors.notFound(record.artifactId)
  }

  async findFrameGrant(
    input: FindArtifactFrameGrantInput
  ): Promise<ArtifactFrameGrantRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(FRAME_GRANT_COLUMNS)} FROM artifact_frame_grants
      WHERE project_id = ${input.projectId} AND token_hash = ${input.tokenHash}
    `
    return row ? parseArtifactFrameGrantRow(row) : null
  }

  async deleteExpiredFrameGrants(input: DeleteExpiredArtifactFrameGrantsInput): Promise<number> {
    const rows = await this.sql`
      DELETE FROM artifact_frame_grants
      WHERE (project_id, token_hash) IN (
        SELECT project_id, token_hash FROM artifact_frame_grants
        WHERE project_id = ${input.projectId} AND expires_at < ${input.expiredBefore}
        ORDER BY expires_at LIMIT ${input.limit}
      )
      RETURNING token_hash
    `
    return rows.length
  }

  async getState(input: ArtifactStateKeyInput): Promise<ArtifactStateEntry | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(STATE_COLUMNS)} FROM artifact_state
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND principal_type = ${input.principal.type} AND principal_id = ${input.principal.id}
        AND key = ${input.key}
    `
    return row ? parseArtifactStateRow(row) : null
  }

  async setState(input: SetArtifactStateInput): Promise<void> {
    await runPgTransaction(this.sql, async (tx) => {
      // The key share lock keeps the artifact from being deleted under the write, without
      // waiting on a publish.
      const [artifact] = await tx<PgRow[]>`
        SELECT 1 FROM artifacts WHERE project_id = ${input.projectId} AND id = ${input.artifactId}
        FOR KEY SHARE
      `
      if (!artifact) throw artifactStorageErrors.notFound(input.artifactId)
      // One reader's writes to one artifact take turns, so two at once cannot both fit under the
      // limits; other readers' writes do not wait.
      await tx`
        SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
          "artifact_state",
          input.projectId,
          input.artifactId,
          input.principal.type,
          input.principal.id,
        ])}, 0) # ${tx.unsafe(PG_LOCK_SCOPE_MASK_64)})
      `
      const [others] = await tx<PgRow[]>`
        SELECT count(*) AS keys, coalesce(sum(size_bytes), 0) AS bytes FROM artifact_state
        WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
          AND principal_type = ${input.principal.type} AND principal_id = ${input.principal.id}
          AND key <> ${input.key}
      `
      const sizeBytes = artifactStateBytes(input.value)
      checkArtifactStateWrite({
        key: input.key,
        valueBytes: sizeBytes,
        others: { keys: Number(others?.keys ?? 0), bytes: Number(others?.bytes ?? 0) },
      })
      await tx`
        INSERT INTO artifact_state (
          project_id, artifact_id, principal_type, principal_id, key, value, size_bytes,
          updated_at
        ) VALUES (
          ${input.projectId}, ${input.artifactId}, ${input.principal.type},
          ${input.principal.id}, ${input.key}, ${input.value}, ${sizeBytes}, ${input.updatedAt}
        )
        ON CONFLICT (project_id, artifact_id, principal_type, principal_id, key) DO UPDATE SET
          value = excluded.value, size_bytes = excluded.size_bytes,
          updated_at = excluded.updated_at
      `
    })
  }

  async deleteState(input: ArtifactStateKeyInput): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM artifact_state
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND principal_type = ${input.principal.type} AND principal_id = ${input.principal.id}
        AND key = ${input.key}
      RETURNING key
    `
    return rows.length > 0
  }

  async listState(input: ArtifactStateScope): Promise<ArtifactStateEntry[]> {
    // COLLATE "C": code-unit order, as SQLite and the in-memory store compare keys.
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(STATE_COLUMNS)} FROM artifact_state
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND principal_type = ${input.principal.type} AND principal_id = ${input.principal.id}
      ORDER BY key COLLATE "C"
    `
    return rows.map(parseArtifactStateRow)
  }

  async clearState(input: ArtifactStateScope): Promise<number> {
    const rows = await this.sql`
      DELETE FROM artifact_state
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND principal_type = ${input.principal.type} AND principal_id = ${input.principal.id}
      RETURNING key
    `
    return rows.length
  }

  async listBoardPreviews(
    input: ListArtifactBoardPreviewsInput
  ): Promise<ArtifactBoardPreviewRecord[]> {
    if (input.renderKeys.length === 0) return []

    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(BOARD_PREVIEW_COLUMNS)} FROM artifact_board_previews
      WHERE project_id = ${input.projectId}
        AND render_key = ANY(${[...new Set(input.renderKeys)]}::text[])
      ORDER BY render_key COLLATE "C", theme COLLATE "C", size COLLATE "C"
    `
    return rows.map(parseArtifactBoardPreviewRow)
  }

  async putBoardPreviews(input: PutArtifactBoardPreviewsInput): Promise<void> {
    if (input.previews.length === 0) return

    await runPgTransaction(this.sql, async (tx) => {
      for (const preview of input.previews) {
        await tx`
          INSERT INTO artifact_board_previews (
            project_id, render_key, theme, size, file, created_at
          ) VALUES (
            ${input.projectId}, ${preview.renderKey}, ${preview.theme}, ${preview.size},
            ${JSON.stringify(preview.file)}::text::jsonb, ${preview.createdAt}
          )
          ON CONFLICT (project_id, render_key, theme, size) DO NOTHING
        `
      }
    })
  }

  async getPdf(input: ArtifactPdfKeyInput): Promise<ArtifactPdfRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(PDF_COLUMNS)} FROM artifact_pdfs
      WHERE project_id = ${input.projectId} AND render_key = ${input.renderKey}
    `
    return row ? parseArtifactPdfRow(row) : null
  }

  async putPdf(input: ArtifactPdfRecord): Promise<void> {
    const printed = "failure" in input ? null : input
    await this.sql`
      INSERT INTO artifact_pdfs (project_id, render_key, file, pages, failure, created_at)
      VALUES (
        ${input.projectId}, ${input.renderKey},
        ${printed ? JSON.stringify(printed.file) : null}::text::jsonb, ${printed?.pages ?? null},
        ${"failure" in input ? input.failure : null}, ${input.createdAt}
      )
      ON CONFLICT (project_id, render_key) DO UPDATE SET
        file = excluded.file, pages = excluded.pages, failure = NULL,
        created_at = excluded.created_at
      WHERE artifact_pdfs.failure IS NOT NULL AND excluded.failure IS NULL
    `
  }

  async clearPdfFailure(input: ArtifactPdfKeyInput): Promise<void> {
    await this.sql`
      DELETE FROM artifact_pdfs
      WHERE project_id = ${input.projectId} AND render_key = ${input.renderKey}
        AND failure IS NOT NULL
    `
  }

  async listMedia(input: ListArtifactMediaInput): Promise<ArtifactMediaRecord[]> {
    if (input.digests.length === 0) return []

    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(MEDIA_COLUMNS)} FROM artifact_media
      WHERE project_id = ${input.projectId}
        AND digest = ANY(${[...new Set(input.digests)]}::text[])
      ORDER BY digest COLLATE "C"
    `
    return rows.map(parseArtifactMediaRow)
  }

  async putMedia(input: ArtifactMediaRecord): Promise<void> {
    await this.sql`
      INSERT INTO artifact_media (project_id, digest, parts, attempts, updated_at)
      VALUES (
        ${input.projectId}, ${input.digest}, ${JSON.stringify(input.parts)}::text::jsonb,
        ${input.attempts}, ${input.updatedAt}
      )
      ON CONFLICT (project_id, digest) DO UPDATE SET
        parts = excluded.parts, attempts = excluded.attempts, updated_at = excluded.updated_at
    `
  }

  async listVideoRenders(
    input: ListArtifactVideoRendersInput
  ): Promise<ArtifactVideoRenderRecord[]> {
    if (input.keys.length === 0) return []

    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(VIDEO_RENDER_COLUMNS)} FROM artifact_video_renders
      WHERE project_id = ${input.projectId}
        AND key = ANY(${[...new Set(input.keys)]}::text[])
      ORDER BY key COLLATE "C"
    `
    return rows.map(parseArtifactVideoRenderRow)
  }

  async putVideoRender(input: ArtifactVideoRenderRecord): Promise<void> {
    const file = "failure" in input ? null : JSON.stringify(input.file)
    await this.sql`
      INSERT INTO artifact_video_renders (project_id, key, file, failure, lacks, created_at)
      VALUES (
        ${input.projectId}, ${input.key}, ${file}::text::jsonb,
        ${"failure" in input ? input.failure : null},
        ${"failure" in input ? (input.lacks ?? null) : null}, ${input.createdAt}
      )
      ON CONFLICT (project_id, key) DO UPDATE SET
        file = excluded.file, failure = NULL, lacks = NULL, created_at = excluded.created_at
      WHERE artifact_video_renders.failure IS NOT NULL AND excluded.failure IS NULL
    `
  }

  async clearVideoRenderFailures(input: ListArtifactVideoRendersInput): Promise<void> {
    if (input.keys.length === 0) return

    await this.sql`
      DELETE FROM artifact_video_renders
      WHERE project_id = ${input.projectId}
        AND key = ANY(${[...new Set(input.keys)]}::text[])
        AND failure IS NOT NULL
    `
  }

  async getVideoExportAsk(
    input: ArtifactVideoRenderKey
  ): Promise<ArtifactVideoExportAskRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT project_id AS "projectId", key, asked_at AS "askedAt" FROM artifact_video_export_asks
      WHERE project_id = ${input.projectId} AND key = ${input.key}
    `
    return row ? parseArtifactVideoExportAskRow(row) : null
  }

  async putVideoExportAsk(input: ArtifactVideoExportAskRecord): Promise<void> {
    await this.sql`
      INSERT INTO artifact_video_export_asks (project_id, key, asked_at)
      VALUES (${input.projectId}, ${input.key}, ${input.askedAt})
      ON CONFLICT (project_id, key) DO NOTHING
    `
  }

  async createComment(input: CreateArtifactCommentInput): Promise<ArtifactCommentRecord> {
    return runPgTransaction(this.sql, async (tx) => {
      // Under the artifact's lock: two comments at once cannot both pass the limit.
      if (!(await lockArtifact(tx, input.projectId, input.artifactId))) {
        throw artifactStorageErrors.notFound(input.artifactId)
      }
      if (input.parentId !== undefined) {
        const [parent] = await tx<PgRow[]>`
          SELECT 1 FROM artifact_comments
          WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
            AND id = ${input.parentId} AND parent_id IS NULL
        `
        if (!parent) throw artifactStorageErrors.commentNotFound(input.artifactId, input.parentId)
      }
      const [counted] = await tx<{ total: number; guests: number }[]>`
        SELECT COUNT(*)::int AS total,
          (COUNT(*) FILTER (WHERE author_principal_type = 'guest'))::int AS guests
        FROM artifact_comments
        WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
      `
      if ((counted?.total ?? 0) >= ARTIFACT_COMMENT_LIMITS.maxComments) {
        throw artifactStorageErrors.commentsFull(input.artifactId)
      }
      if (
        input.author.type === "guest" &&
        (counted?.guests ?? 0) >= ARTIFACT_COMMENT_LIMITS.maxGuestComments
      ) {
        throw artifactStorageErrors.guestCommentsFull(input.artifactId)
      }

      const guest = input.author.type === "guest" ? input.author : undefined
      const [row] = await tx<PgRow[]>`
        INSERT INTO artifact_comments (
          project_id, artifact_id, id, parent_id, anchor, body, author_principal_type,
          author_principal_id, author_name, author_grant_id, created_at, origin_thread_id,
          origin_run_id
        ) VALUES (
          ${input.projectId}, ${input.artifactId}, ${input.id}, ${input.parentId ?? null},
          ${JSON.stringify(storedCommentAnchor(input.anchor))}::text::jsonb, ${input.body},
          ${input.author.type}, ${input.author.id},
          ${guest?.name ?? null}, ${guest?.grantId ?? null}, ${input.createdAt},
          ${input.origin?.threadId ?? null}, ${input.origin?.runId ?? null}
        )
        RETURNING ${tx.unsafe(COMMENT_COLUMNS)}
      `
      return parseArtifactCommentRow(row as PgRow)
    })
  }

  async getComment(input: ArtifactCommentKey): Promise<ArtifactCommentRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(COMMENT_COLUMNS)} FROM artifact_comments
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND id = ${input.id}
    `
    return row ? parseArtifactCommentRow(row) : null
  }

  async listComments(input: GetArtifactInput): Promise<ArtifactCommentRecord[]> {
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(COMMENT_COLUMNS)} FROM artifact_comments
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
      ORDER BY created_at, seq
    `
    return rows.map(parseArtifactCommentRow)
  }

  async updateComment(input: UpdateArtifactCommentInput): Promise<ArtifactCommentRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      UPDATE artifact_comments
      SET body = ${input.body}, edited_at = ${input.editedAt}
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND id = ${input.id}
      RETURNING ${this.sql.unsafe(COMMENT_COLUMNS)}
    `
    return row ? parseArtifactCommentRow(row) : null
  }

  async resolveComment(input: ResolveArtifactCommentInput): Promise<ArtifactCommentRecord | null> {
    const [row] = await this.sql<PgRow[]>`
      UPDATE artifact_comments
      SET resolved_at = ${input.resolved?.at ?? null},
          resolved_by_principal_type = ${input.resolved?.by.type ?? null},
          resolved_by_principal_id = ${input.resolved?.by.id ?? null}
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND id = ${input.id}
      RETURNING ${this.sql.unsafe(COMMENT_COLUMNS)}
    `
    return row ? parseArtifactCommentRow(row) : null
  }

  async deleteComment(input: ArtifactCommentKey): Promise<boolean> {
    // Its replies go with it, through ON DELETE CASCADE.
    const rows = await this.sql`
      DELETE FROM artifact_comments
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND id = ${input.id}
      RETURNING id
    `
    return rows.length > 0
  }

  async listAccess(input: GetArtifactInput): Promise<ArtifactAccessEntry[]> {
    const rows = await this.sql<PgRow[]>`
      SELECT ${this.sql.unsafe(ACCESS_COLUMNS)} FROM artifact_access
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.id}
      ORDER BY CASE principal_type WHEN 'user' THEN 0 WHEN 'group' THEN 1 ELSE 2 END,
        principal_id COLLATE "C"
    `
    return rows.map(parseArtifactAccessRow)
  }

  async putAccess(input: PutArtifactAccessInput): Promise<void> {
    await runPgTransaction(this.sql, async (tx) => {
      // The key share lock keeps the artifact from being deleted under the write.
      const [artifact] = await tx<PgRow[]>`
        SELECT 1 FROM artifacts WHERE project_id = ${input.projectId} AND id = ${input.artifactId}
        FOR KEY SHARE
      `
      if (!artifact) throw artifactStorageErrors.notFound(input.artifactId)

      for (const entry of input.entries) {
        await tx`
          INSERT INTO artifact_access (
            project_id, artifact_id, principal_type, principal_id, role, added_by_type,
            added_by_id, added_at
          ) VALUES (
            ${input.projectId}, ${input.artifactId}, ${entry.principal.type},
            ${artifactAccessPrincipalId(entry.principal)}, ${entry.role}, ${entry.addedBy.type},
            ${entry.addedBy.id}, ${entry.addedAt}
          )
          ON CONFLICT (project_id, artifact_id, principal_type, principal_id) DO UPDATE SET
            role = EXCLUDED.role, added_by_type = EXCLUDED.added_by_type,
            added_by_id = EXCLUDED.added_by_id, added_at = EXCLUDED.added_at
        `
      }
    })
  }

  async deleteAccess(input: DeleteArtifactAccessInput): Promise<boolean> {
    const rows = await this.sql`
      DELETE FROM artifact_access
      WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
        AND principal_type = ${input.principal.type}
        AND principal_id = ${artifactAccessPrincipalId(input.principal)}
      RETURNING artifact_id
    `
    return rows.length > 0
  }

  async delete(input: DeleteArtifactInput): Promise<boolean> {
    // Versions, restore points, turn writes, thread links, frame grants, whom it is shared with,
    // and state go with the artifact through ON DELETE CASCADE.
    const rows = await this.sql`
      DELETE FROM artifacts WHERE project_id = ${input.projectId} AND id = ${input.id}
      RETURNING id
    `
    return rows.length > 0
  }
}

/** A Yjs document's reference as its column holds it: null leaves the stored one. */
function documentJson(document: FileRef | undefined): string | null {
  return document ? JSON.stringify(document) : null
}

/** The artifact, locked for the write: writes to one artifact take turns. */
async function lockArtifact(
  sql: SQLClient,
  projectId: string,
  artifactId: string
): Promise<{ readonly artifact: ArtifactRecord; readonly nextVersion: number } | null> {
  const [row] = await sql<PgRow[]>`
    SELECT ${sql.unsafe(ARTIFACT_COLUMNS)}, next_version AS "nextVersion" FROM artifacts
    WHERE project_id = ${projectId} AND id = ${artifactId}
    FOR UPDATE
  `
  return row ? { artifact: parseArtifactRow(row), nextVersion: Number(row.nextVersion) } : null
}

async function latestVersion(
  sql: SQLClient,
  artifact: ArtifactRecord
): Promise<ArtifactVersionRecord> {
  const [row] = await sql<PgRow[]>`
    SELECT ${sql.unsafe(VERSION_COLUMNS)} FROM artifact_versions
    WHERE project_id = ${artifact.projectId} AND artifact_id = ${artifact.id}
      AND version = ${artifact.latestVersion}
  `
  if (!row) throw new Error(`[SixbPg] Artifact '${artifact.id}' has no latest version.`)
  return parseArtifactVersionRow(row)
}

/** Refuses a write made from a revision the artifact has moved past. */
function assertBase(
  artifact: ArtifactRecord,
  latest: ArtifactVersionRecord,
  baseRevision: number | undefined
): void {
  if (baseRevision === undefined || baseRevision === artifact.revision) return

  throw artifactStorageErrors.moved(artifact.id, baseRevision, {
    version: latest.version,
    revision: artifact.revision,
    author: latest.author,
    ...(latest.frozenBy ? { frozenBy: latest.frozenBy } : {}),
  })
}

/**
 * Writes content to the latest version: in place while it is open, as the next version when it is
 * frozen. The artifact takes the next revision.
 */
async function writeLatest(
  sql: SQLClient,
  { artifact, nextVersion }: { readonly artifact: ArtifactRecord; readonly nextVersion: number },
  latest: ArtifactVersionRecord,
  content: ArtifactVersionInput,
  document: FileRef | undefined
): Promise<PublishedArtifactVersion> {
  const { projectId, id: artifactId } = artifact
  const revision = artifact.revision + 1
  const state = documentJson(document)

  if (latest.frozenAt) {
    const version = await insertVersion(sql, {
      projectId,
      artifactId,
      version: nextVersion,
      revision,
      content,
    })
    const [row] = await sql<PgRow[]>`
      UPDATE artifacts
      SET title = ${content.title}, latest_version = ${version.version},
          next_version = ${version.version + 1}, revision = ${revision},
          updated_at = ${content.updatedAt},
          document = COALESCE(${state}::text::jsonb, document),
          document_revision = CASE WHEN ${state}::text IS NULL THEN document_revision
                                   ELSE ${revision}::int END
      WHERE project_id = ${projectId} AND id = ${artifactId}
      RETURNING ${sql.unsafe(ARTIFACT_COLUMNS)}
    `
    return { artifact: parseArtifactRow(row as PgRow), version }
  }

  const version = await replaceContent(sql, {
    projectId,
    artifactId,
    version: latest.version,
    revision,
    content,
  })
  const [row] = await sql<PgRow[]>`
    UPDATE artifacts
    SET title = ${content.title}, revision = ${revision}, updated_at = ${content.updatedAt},
        document = COALESCE(${state}::text::jsonb, document),
        document_revision = CASE WHEN ${state}::text IS NULL THEN document_revision
                                 ELSE ${revision}::int END
    WHERE project_id = ${projectId} AND id = ${artifactId}
    RETURNING ${sql.unsafe(ARTIFACT_COLUMNS)}
  `
  return { artifact: parseArtifactRow(row as PgRow), version }
}

/** Replaces an open version's content, at a new revision. */
async function replaceContent(
  sql: SQLClient,
  input: {
    readonly projectId: string
    readonly artifactId: string
    readonly version: number
    readonly revision: number
    readonly content: ArtifactVersionInput
  }
): Promise<ArtifactVersionRecord> {
  const { content } = input
  const [row] = await sql<PgRow[]>`
    UPDATE artifact_versions
    SET revision = ${input.revision}, title = ${content.title}, entry = ${content.entry},
        files = ${JSON.stringify(content.files)}::text::jsonb,
        outline = ${JSON.stringify(content.outline)}::text::jsonb,
        refs = ${JSON.stringify(content.references)}::text::jsonb,
        author_principal_type = ${content.author.type},
        author_principal_id = ${content.author.id},
        origin_thread_id = ${content.origin?.threadId ?? null},
        origin_run_id = ${content.origin?.runId ?? null}, updated_at = ${content.updatedAt}
    WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
      AND version = ${input.version}
    RETURNING ${sql.unsafe(VERSION_COLUMNS)}
  `
  return parseArtifactVersionRow(row as PgRow)
}

async function insertVersion(
  sql: SQLClient,
  input: {
    readonly projectId: string
    readonly artifactId: string
    readonly version: number
    readonly revision: number
    readonly content: ArtifactVersionInput
  }
): Promise<ArtifactVersionRecord> {
  const { content } = input
  const [row] = await sql<PgRow[]>`
    INSERT INTO artifact_versions (
      project_id, artifact_id, version, revision, title, entry, files, outline, refs,
      author_principal_type, author_principal_id, origin_thread_id, origin_run_id, created_at,
      updated_at
    ) VALUES (
      ${input.projectId}, ${input.artifactId}, ${input.version}, ${input.revision},
      ${content.title}, ${content.entry},
      ${JSON.stringify(content.files)}::text::jsonb,
      ${JSON.stringify(content.outline)}::text::jsonb,
      ${JSON.stringify(content.references)}::text::jsonb,
      ${content.author.type}, ${content.author.id},
      ${content.origin?.threadId ?? null}, ${content.origin?.runId ?? null},
      ${content.updatedAt}, ${content.updatedAt}
    )
    RETURNING ${sql.unsafe(VERSION_COLUMNS)}
  `
  return parseArtifactVersionRow(row as PgRow)
}

/**
 * Keeps a restore point of the latest version, under the artifact's lock, and forgets the oldest
 * past what an artifact keeps.
 */
async function keepRestorePoint(
  sql: SQLClient,
  latest: ArtifactVersionRecord,
  kept: KeptRestorePoint
): Promise<void> {
  const { projectId, artifactId } = latest
  await sql`
    INSERT INTO artifact_restore_points (
      project_id, artifact_id, revision, version, frozen, title, entry, files, outline, refs,
      author_principal_type, author_principal_id, origin_thread_id, origin_run_id, updated_at,
      reason, turn_run_id, created_at
    )
    SELECT project_id, artifact_id, revision, version, frozen_at IS NOT NULL, title, entry, files,
           outline, refs, author_principal_type, author_principal_id, origin_thread_id,
           origin_run_id, updated_at, ${kept.reason}, ${kept.turnRunId ?? null},
           ${kept.createdAt}
    FROM artifact_versions
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId} AND version = ${latest.version}
  `
  await sql`
    DELETE FROM artifact_restore_points
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId} AND revision NOT IN (
      SELECT revision FROM artifact_restore_points
      WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
      ORDER BY revision DESC LIMIT ${ARTIFACT_RESTORE_POINTS}
    )
  `
}

/** When the artifact's newest restore point was kept. */
async function lastPointAt(sql: SQLClient, artifact: ArtifactRecord): Promise<Date | undefined> {
  const [row] = await sql<{ readonly created_at: Date }[]>`
    SELECT created_at FROM artifact_restore_points
    WHERE project_id = ${artifact.projectId} AND artifact_id = ${artifact.id}
    ORDER BY revision DESC LIMIT 1
  `
  return row?.created_at
}

/** Whether a turn wrote the artifact already. */
async function turnWrote(
  sql: SQLClient,
  artifact: ArtifactRecord,
  turnRunId: string
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM artifact_turn_writes
    WHERE project_id = ${artifact.projectId} AND artifact_id = ${artifact.id}
      AND turn_run_id = ${turnRunId}
  `
  return rows.length > 0
}

/**
 * Remembers the revision a turn's write left and counts the write, and forgets the oldest turns
 * past those kept.
 */
async function recordTurnWrite(
  sql: SQLClient,
  input: {
    readonly projectId: string
    readonly artifactId: string
    readonly turnRunId: string
    readonly created: boolean
    readonly revision: number
  }
): Promise<void> {
  const { projectId, artifactId } = input
  await sql`
    INSERT INTO artifact_turn_writes
      (project_id, artifact_id, turn_run_id, created, revision, writes)
    VALUES (${projectId}, ${artifactId}, ${input.turnRunId}, ${input.created}, ${input.revision}, 1)
    ON CONFLICT (project_id, artifact_id, turn_run_id) DO UPDATE SET
      revision = excluded.revision, writes = artifact_turn_writes.writes + 1
  `
  await sql`
    DELETE FROM artifact_turn_writes
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId} AND turn_run_id NOT IN (
      SELECT turn_run_id FROM artifact_turn_writes
      WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
      ORDER BY revision DESC LIMIT ${ARTIFACT_RESTORE_POINTS}
    )
  `
}

/**
 * Puts a locked artifact back as the turn's restore point holds it, at a new revision: an open
 * version takes its content back, and a version the turn opened past a frozen one goes. `null`
 * when anyone else changed it since the point, as `turnUndoable` says, or its version is gone.
 */
async function undoTurn(
  sql: SQLClient,
  projectId: string,
  write: ArtifactTurnWriteRecord,
  turnRunId: string,
  document: FileRef | undefined
): Promise<PublishedArtifactVersion | null> {
  const { artifactId } = write
  const [row] = await sql<PgRow[]>`
    SELECT ${sql.unsafe(RESTORE_POINT_COLUMNS)} FROM artifact_restore_points
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId}
      AND turn_run_id = ${turnRunId}
  `
  if (!row) return null
  const point = parseArtifactRestorePointRow(row)

  const [current] = await sql<{ revision: number }[]>`
    SELECT revision FROM artifacts WHERE project_id = ${projectId} AND id = ${artifactId}
  `
  const [target] = await sql<{ frozenAt: Date | null }[]>`
    SELECT frozen_at AS "frozenAt" FROM artifact_versions
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId} AND version = ${point.version}
  `
  if (!current || !target) return null

  const untouched = turnUndoable({
    write,
    revision: Number(current.revision),
    point,
    target: { frozen: target.frozenAt !== null },
  })
  if (!untouched) return null
  const revision = Number(current.revision) + 1

  await sql`
    DELETE FROM artifact_versions
    WHERE project_id = ${projectId} AND artifact_id = ${artifactId} AND version > ${point.version}
  `
  const at = { projectId, artifactId, version: point.version, revision }
  const undone = point.frozen
    ? await freshRevision(sql, at)
    : await replaceContent(sql, {
        ...at,
        content: {
          title: point.title,
          entry: point.entry,
          files: point.files,
          outline: point.outline,
          references: point.references,
          author: point.author,
          ...(point.origin ? { origin: point.origin } : {}),
          updatedAt: point.updatedAt,
        },
      })
  // As it was before the turn: when its content was written, or when it was frozen.
  const updatedAt = new Date(Math.max(undone.updatedAt.getTime(), undone.frozenAt?.getTime() ?? 0))

  const [artifact] = await sql<PgRow[]>`
    UPDATE artifacts
    SET title = ${undone.title}, latest_version = ${undone.version}, revision = ${revision},
        updated_at = ${updatedAt},
        document = COALESCE(${documentJson(document)}::text::jsonb, document),
        document_revision = CASE WHEN ${documentJson(document)}::text IS NULL THEN document_revision
                                 ELSE ${revision}::int END
    WHERE project_id = ${projectId} AND id = ${artifactId}
    RETURNING ${sql.unsafe(ARTIFACT_COLUMNS)}
  `
  return { artifact: parseArtifactRow(artifact as PgRow), version: undone }
}

/** A frozen version at the artifact's new revision: it is the latest again, as it was. */
async function freshRevision(
  sql: SQLClient,
  input: {
    readonly projectId: string
    readonly artifactId: string
    readonly version: number
    readonly revision: number
  }
): Promise<ArtifactVersionRecord> {
  const [row] = await sql<PgRow[]>`
    UPDATE artifact_versions SET revision = ${input.revision}
    WHERE project_id = ${input.projectId} AND artifact_id = ${input.artifactId}
      AND version = ${input.version}
    RETURNING ${sql.unsafe(VERSION_COLUMNS)}
  `
  return parseArtifactVersionRow(row as PgRow)
}

/** Shares an artifact in its origin's thread, keeping when, and by which turn, it was first. */
async function shareIn(
  sql: SQLClient,
  projectId: string,
  artifactId: string,
  content: ArtifactVersionInput,
  turnRunId: string | undefined
): Promise<void> {
  if (!content.origin) return

  await sql`
    INSERT INTO artifact_threads (project_id, artifact_id, thread_id, shared_at, linked_by_run_id)
    VALUES (
      ${projectId}, ${artifactId}, ${content.origin.threadId}, ${content.updatedAt},
      ${turnRunId ?? null}
    )
    ON CONFLICT (project_id, artifact_id, thread_id) DO NOTHING
  `
}
