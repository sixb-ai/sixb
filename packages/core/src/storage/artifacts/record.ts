import { isArtifactKind, keepsDocument } from "../../artifacts/kinds"
import {
  ARTIFACT_COMMENT_LIMITS,
  ARTIFACT_EDITS_PAUSE_MS,
  ARTIFACT_EDITS_STRETCH_MS,
  ARTIFACT_STATE_LIMITS,
} from "../../artifacts/limits"
import type { ArtifactOutline } from "../../artifacts/outline"
import type { ArtifactReference } from "../../artifacts/references"
import type { ArtifactVersionRef } from "../../artifacts/version-ref"
import { type Principal, principalsEqual } from "../../auth"
import { isFileRef } from "../../blob-storage"
import { type ArtifactLatestVersion, ArtifactStorageError } from "./errors"
import type {
  ArtifactAccessEntry,
  ArtifactAccessPrincipal,
  ArtifactBoardPreviewRecord,
  ArtifactCommentAnchor,
  ArtifactCommentAuthor,
  ArtifactCommentRecord,
  ArtifactDocument,
  ArtifactFile,
  ArtifactFrameGrantRecord,
  ArtifactFrameTarget,
  ArtifactKind,
  ArtifactMediaFilmstrip,
  ArtifactMediaLack,
  ArtifactMediaPart,
  ArtifactMediaPartName,
  ArtifactMediaProbe,
  ArtifactMediaRecord,
  ArtifactPdfRecord,
  ArtifactRecord,
  ArtifactRestorePointRecord,
  ArtifactStateEntry,
  ArtifactTurnWriteRecord,
  ArtifactVersionRecord,
  ArtifactVideoExportAskRecord,
  ArtifactVideoRenderRecord,
  PublishArtifactVersionInput,
} from "./types"

// Rows arrive from providers with camelCase keys. JSON columns may arrive parsed (jsonb) or as text
// (SQLite), and timestamps as `Date` or ISO text. A row that does not read back as a valid record
// fails closed rather than rendering something the store never held.

type Row = { readonly [column: string]: unknown }

export function parseArtifactRow(row: Row): ArtifactRecord {
  const id = text(row.id, "id", "artifact")
  const where = `artifact '${id}'`
  const kind = row.kind
  if (!isArtifactKind(kind)) throw corrupt(where, "kind is not an artifact kind")
  return {
    projectId: text(row.projectId, "projectId", where),
    id,
    kind,
    title: text(row.title, "title", where),
    owner: principal(row.ownerPrincipalType, row.ownerPrincipalId, "owner", where),
    latestVersion: positiveInteger(row.latestVersion, "latestVersion", where),
    revision: positiveInteger(row.revision, "revision", where),
    createdAt: date(row.createdAt, "createdAt", where),
    updatedAt: date(row.updatedAt, "updatedAt", where),
    ...document(row.document, row.documentRevision, where),
  }
}

/** The artifact's Yjs document, when it keeps one, and the revision it holds. */
function document(
  value: unknown,
  revision: unknown,
  where: string
): { readonly document?: ArtifactDocument } {
  if ((value == null) !== (revision == null)) {
    throw corrupt(where, "document and documentRevision are not both set")
  }
  if (value == null) return {}
  const file = json(value, "document", where)
  if (!isFileRef(file)) throw corrupt(where, "document is not a file reference")
  return { document: { file, revision: positiveInteger(revision, "documentRevision", where) } }
}

export function parseArtifactVersionRow(row: Row): ArtifactVersionRecord {
  const artifactId = text(row.artifactId, "artifactId", "artifact version")
  const version = positiveInteger(row.version, "version", `artifact '${artifactId}'`)
  const where = `artifact '${artifactId}' version ${version}`
  return {
    projectId: text(row.projectId, "projectId", where),
    artifactId,
    version,
    revision: positiveInteger(row.revision, "revision", where),
    ...content(row, where),
    createdAt: date(row.createdAt, "createdAt", where),
    updatedAt: date(row.updatedAt, "updatedAt", where),
    ...frozen(row, where),
  }
}

/** When, and by whom, a version was created: both or neither. */
function frozen(row: Row, where: string) {
  if ((row.frozenAt == null) !== (row.frozenByPrincipalType == null)) {
    throw corrupt(where, "a frozen version names who froze it, and an open one does not")
  }
  if (row.frozenAt == null) return {}

  return {
    frozenAt: date(row.frozenAt, "frozenAt", where),
    frozenBy: principal(row.frozenByPrincipalType, row.frozenByPrincipalId, "frozenBy", where),
  }
}

export function parseArtifactRestorePointRow(row: Row): ArtifactRestorePointRecord {
  const artifactId = text(row.artifactId, "artifactId", "artifact restore point")
  const revision = positiveInteger(row.revision, "revision", `artifact '${artifactId}'`)
  const where = `restore point of artifact '${artifactId}' at revision ${revision}`
  const reason = row.reason
  if (reason !== "turn" && reason !== "restore" && reason !== "edit") {
    throw corrupt(where, "reason is not turn, restore or edit")
  }
  if ((reason === "turn") !== (row.turnRunId != null)) {
    throw corrupt(where, "a turn's restore point names its run, and only it does")
  }
  return {
    projectId: text(row.projectId, "projectId", where),
    artifactId,
    revision,
    version: positiveInteger(row.version, "version", where),
    frozen: flag(row.frozen, "frozen", where),
    ...content(row, where),
    updatedAt: date(row.updatedAt, "updatedAt", where),
    reason,
    ...(reason === "turn" ? { turnRunId: text(row.turnRunId, "turnRunId", where) } : {}),
    createdAt: date(row.createdAt, "createdAt", where),
  }
}

export function parseArtifactTurnWriteRow(row: Row): ArtifactTurnWriteRecord {
  const artifactId = text(row.artifactId, "artifactId", "artifact turn write")
  const where = `turn write to artifact '${artifactId}'`
  return {
    artifactId,
    created: flag(row.created, "created", where),
    revision: positiveInteger(row.revision, "revision", where),
    writes: positiveInteger(row.writes, "writes", where),
  }
}

/** What a restore point of the latest version is kept with, before a change replaces it. */
export type KeptRestorePoint = Pick<
  ArtifactRestorePointRecord,
  "reason" | "turnRunId" | "createdAt"
>

/**
 * The restore point a write keeps of the latest version it replaces, if any. An Agent turn's first
 * write always keeps one, so the turn can be undone. Any other write keeps one when it starts a
 * stretch of edits, and those that follow keep none. A stretch starts:
 *
 * - when the Agent wrote last;
 * - when nobody wrote for a while;
 * - when the last one has gone on for long, so a day of work leaves more than its start;
 * - when someone else wrote last, for a kind saved whole: what they wrote is replaced, not merged.
 *
 * A frozen version is not replaced, so an edit past one has nothing to keep.
 */
export function restorePointBeforeWrite(
  latest: ArtifactVersionRecord,
  write: Pick<PublishArtifactVersionInput, "kind" | "restorePoint" | "turnRunId" | "version">,
  history: {
    /** Whether the write's turn wrote to the artifact before. */
    readonly turnWrote: boolean
    /** When its newest restore point was kept, whatever for. */
    readonly lastPointAt?: Date | undefined
  }
): KeptRestorePoint | null {
  const { updatedAt: createdAt, author } = write.version
  const { turnRunId } = write
  if (turnRunId !== undefined) {
    return history.turnWrote ? null : { reason: "turn", turnRunId, createdAt }
  }
  if (write.restorePoint === false || latest.frozenAt) return null

  // A version just opened starts from the frozen one, which its history holds.
  const since = Math.max(latest.createdAt.getTime(), history.lastPointAt?.getTime() ?? 0)
  const starts =
    latest.origin !== undefined ||
    createdAt.getTime() - latest.updatedAt.getTime() >= ARTIFACT_EDITS_PAUSE_MS ||
    createdAt.getTime() - since >= ARTIFACT_EDITS_STRETCH_MS ||
    (!keepsDocument(write.kind) && !principalsEqual(latest.author, author))
  return starts ? { reason: "edit", createdAt } : null
}

/**
 * Whether a retry may undo a turn's writes to an artifact: nobody else changed it since the turn
 * began. Every change moves an artifact's revision by exactly one, so the turn's writes alone took
 * it from its restore point's revision, or from nothing when the turn created it, to `revision`;
 * a write, a version created, or a restore by anyone else between two of them leaves it further.
 * And the version the restore point held open must still be open: undoing never rewrites or
 * reopens a version someone created.
 */
export function turnUndoable(input: {
  readonly write: Pick<ArtifactTurnWriteRecord, "created" | "writes">
  /** The artifact's revision now. */
  readonly revision: number
  /** The turn's restore point; none for an artifact the turn created. */
  readonly point?: Pick<ArtifactRestorePointRecord, "revision" | "frozen">
  /** The version the restore point was taken of, as it is now; none when it is gone. */
  readonly target?: { readonly frozen: boolean }
}): boolean {
  const { write, revision, point, target } = input
  if (write.created) return revision === write.writes

  if (!point || !target) return false
  if (target.frozen && !point.frozen) return false

  return revision - point.revision === write.writes
}

/**
 * Whether someone other than a retried turn and its requester commented on an artifact the turn
 * created. Their words would go with it, so a retry keeps it, as it keeps one someone else wrote:
 * a comment never moves the revision, which is all `turnUndoable` reads. The later turns undone
 * with it are the turn's own.
 */
export function othersCommented(
  comments: readonly Pick<ArtifactCommentRecord, "author" | "origin">[],
  turn: {
    readonly turnRunId: string
    readonly laterTurnRunIds?: readonly string[]
    readonly requester?: Principal
  }
): boolean {
  return comments.some(({ author, origin }) => {
    if (origin?.runId === turn.turnRunId) return false
    if (origin && turn.laterTurnRunIds?.includes(origin.runId)) return false
    return !turn.requester || author.type === "guest" || !principalsEqual(author, turn.requester)
  })
}

/** What a version or a restore point holds, and who last wrote it from where. */
function content(row: Row, where: string) {
  const originThreadId = row.originThreadId
  const originRunId = row.originRunId
  if ((originThreadId == null) !== (originRunId == null)) {
    throw corrupt(where, "origin needs both a thread and a run")
  }
  return {
    title: text(row.title, "title", where),
    entry: text(row.entry, "entry", where),
    files: files(json(row.files, "files", where), where),
    outline: outline(json(row.outline, "outline", where), where),
    references: references(json(row.refs, "refs", where), where),
    author: principal(row.authorPrincipalType, row.authorPrincipalId, "author", where),
    ...(originThreadId == null
      ? {}
      : {
          origin: {
            threadId: text(originThreadId, "originThreadId", where),
            runId: text(originRunId, "originRunId", where),
          },
        }),
  }
}

/** Targets are checked one by one: they decide what a frame may show from other artifacts. */
export function parseArtifactFrameGrantRow(row: Row): ArtifactFrameGrantRecord {
  const artifactId = text(row.artifactId, "artifactId", "artifact frame grant")
  const where = `frame grant for artifact '${artifactId}'`
  return {
    projectId: text(row.projectId, "projectId", where),
    tokenHash: text(row.tokenHash, "tokenHash", where),
    artifactId,
    version: positiveInteger(row.version, "version", where),
    ...(row.restorePoint == null
      ? {}
      : { restorePoint: positiveInteger(row.restorePoint, "restorePoint", where) }),
    filesDigest: text(row.filesDigest, "filesDigest", where),
    targets: frameTargets(json(row.targets, "targets", where), where),
    createdAt: date(row.createdAt, "createdAt", where),
    expiresAt: date(row.expiresAt, "expiresAt", where),
  }
}

export function parseArtifactPdfRow(row: Row): ArtifactPdfRecord {
  const renderKey = text(row.renderKey, "renderKey", "PDF")
  const where = `PDF '${renderKey}'`
  const kept = {
    projectId: text(row.projectId, "projectId", where),
    renderKey,
    createdAt: date(row.createdAt, "createdAt", where),
  }
  if (row.failure !== null && row.failure !== undefined) {
    return { ...kept, failure: text(row.failure, "failure", where) }
  }
  const file = json(row.file, "file", where)
  if (!isFileRef(file)) throw corrupt(where, "file is not a file reference")
  return { ...kept, file, pages: positiveInteger(row.pages, "pages", where) }
}

export function parseArtifactVideoRenderRow(row: Row): ArtifactVideoRenderRecord {
  const key = text(row.key, "key", "video render")
  const where = `video render '${key}'`
  const kept = {
    projectId: text(row.projectId, "projectId", where),
    key,
    createdAt: date(row.createdAt, "createdAt", where),
  }
  if (row.failure !== null && row.failure !== undefined) {
    const failure = text(row.failure, "failure", where)
    if (row.lacks === null || row.lacks === undefined) return { ...kept, failure }

    const lacks = row.lacks
    if (lacks !== "sandboxes" && lacks !== "sandbox_tools") {
      throw corrupt(where, "lacks is not sandboxes or sandbox_tools")
    }
    return { ...kept, failure, lacks }
  }
  const file = json(row.file, "file", where)
  if (!isFileRef(file)) throw corrupt(where, "file is not a file reference")
  return { ...kept, file }
}

export function parseArtifactVideoExportAskRow(row: Row): ArtifactVideoExportAskRecord {
  const key = text(row.key, "key", "video export ask")
  const where = `video export ask '${key}'`
  return {
    projectId: text(row.projectId, "projectId", where),
    key,
    askedAt: date(row.askedAt, "askedAt", where),
  }
}

export function parseArtifactBoardPreviewRow(row: Row): ArtifactBoardPreviewRecord {
  const renderKey = text(row.renderKey, "renderKey", "board preview")
  const where = `board preview '${renderKey}'`
  const theme = row.theme
  if (theme !== "light" && theme !== "dark") throw corrupt(where, "theme is not light or dark")
  const size = row.size
  if (size !== "full" && size !== "small") throw corrupt(where, "size is not full or small")
  const file = json(row.file, "file", where)
  if (!isFileRef(file)) throw corrupt(where, "file is not a file reference")
  return {
    projectId: text(row.projectId, "projectId", where),
    renderKey,
    theme,
    size,
    file,
    createdAt: date(row.createdAt, "createdAt", where),
  }
}

/** What is derived of a media, each part checked as the column it is read from. */
export function parseArtifactMediaRow(row: Row): ArtifactMediaRecord {
  const digest = text(row.digest, "digest", "media")
  const where = `media '${digest}'`

  const parts = json(row.parts, "parts", where)
  if (!isObject(parts)) throw corrupt(where, "parts is not an object")
  const part = <T extends object>(name: ArtifactMediaPartName, ready: (part: Row) => T | null) =>
    mediaPart(parts[name], ready, () => corrupt(where, `${name} is not a media part`))

  return {
    projectId: text(row.projectId, "projectId", where),
    digest,
    parts: {
      probe: part("probe", parseArtifactMediaProbe),
      proxy: part("proxy", (ready) => (isFileRef(ready.file) ? { file: ready.file } : null)),
      poster: part("poster", (ready) =>
        isFileRef(ready.file) && isCount(ready.atMs) ? { file: ready.file, atMs: ready.atMs } : null
      ),
      filmstrip: part("filmstrip", filmstrip),
      waveform: part("waveform", (ready) => (isFileRef(ready.file) ? { file: ready.file } : null)),
      cuts: part("cuts", (ready) =>
        Array.isArray(ready.atMs) && ready.atMs.every(isCount) ? { atMs: ready.atMs } : null
      ),
      transcript: part("transcript", (ready) => {
        const { file, language } = ready
        if (!isFileRef(file) || (language !== undefined && typeof language !== "string"))
          return null
        return { file, ...(language === undefined ? {} : { language }) }
      }),
    },
    attempts: count(row.attempts, "attempts", where),
    updatedAt: date(row.updatedAt, "updatedAt", where),
  }
}

function isMediaLack(value: unknown): value is ArtifactMediaLack {
  return value === "sandboxes" || value === "sandbox_tools" || value === "transcription_model"
}

/** A part pending, ready with what `ready` reads of it, or why it is not. */
function mediaPart<T extends object>(
  value: unknown,
  ready: (part: Row) => T | null,
  corrupted: () => Error
): ArtifactMediaPart<T> {
  if (!isObject(value)) throw corrupted()

  const { status } = value
  if (status === "pending") return { status }
  if (status === "failed" && typeof value.reason === "string")
    return { status, reason: value.reason }
  if (status === "unavailable" && typeof value.reason === "string") {
    const { lacks } = value
    if (lacks === undefined) return { status, reason: value.reason }
    if (!isMediaLack(lacks)) throw corrupted()
    return { status, reason: value.reason, lacks }
  }
  const fields = status === "ready" ? ready(value) : null
  if (!fields) throw corrupted()
  return { status: "ready", ...fields }
}

/** What a media holds, as a probe reports it; null when it is not one. */
export function parseArtifactMediaProbe(value: unknown): ArtifactMediaProbe | null {
  if (!isObject(value)) return null
  const { durationMs, container, bitRate, faststart, video, audio } = value
  if (!isCount(durationMs) || typeof container !== "string") return null
  if (bitRate !== undefined && !isCount(bitRate)) return null
  if (faststart !== undefined && typeof faststart !== "boolean") return null

  const picture = video === undefined ? undefined : mediaVideo(video)
  const sound = audio === undefined ? undefined : mediaAudio(audio)
  if (picture === null || sound === null) return null

  return {
    durationMs,
    container,
    ...(bitRate === undefined ? {} : { bitRate }),
    ...(faststart === undefined ? {} : { faststart }),
    ...(picture ? { video: picture } : {}),
    ...(sound ? { audio: sound } : {}),
  }
}

function mediaVideo(value: unknown): ArtifactMediaProbe["video"] | null {
  if (!isObject(value)) return null
  const { codec, width, height, rotation, fps } = value
  if (typeof codec !== "string" || !isPositive(width) || !isPositive(height)) return null
  if (
    typeof rotation !== "number" ||
    (fps !== undefined && !(typeof fps === "number" && fps > 0))
  ) {
    return null
  }
  return { codec, width, height, rotation, ...(fps === undefined ? {} : { fps }) }
}

function mediaAudio(value: unknown): ArtifactMediaProbe["audio"] | null {
  if (!isObject(value)) return null
  const { codec, sampleRate, channels } = value
  if (typeof codec !== "string") return null
  if (sampleRate !== undefined && !isPositive(sampleRate)) return null
  if (channels !== undefined && !isPositive(channels)) return null
  return {
    codec,
    ...(sampleRate === undefined ? {} : { sampleRate }),
    ...(channels === undefined ? {} : { channels }),
  }
}

function filmstrip(part: Row): ArtifactMediaFilmstrip | null {
  const { file, intervalMs, count, columns, width, height } = part
  if (!isFileRef(file) || !isPositive(intervalMs) || !isPositive(count)) return null
  if (!isPositive(columns) || !isPositive(width) || !isPositive(height)) return null
  return { file, intervalMs, count, columns, width, height }
}

/** A whole number from 0, such as milliseconds. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isPositive(value: unknown): value is number {
  return isCount(value) && value > 0
}

export function parseArtifactStateRow(row: Row): ArtifactStateEntry {
  const key = text(row.key, "key", "artifact state")
  const where = `artifact state '${key}'`
  const sizeBytes = Number(row.sizeBytes)
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw corrupt(where, "sizeBytes is not a byte count")
  }
  return {
    key,
    value: text(row.value, "value", where),
    sizeBytes,
    updatedAt: date(row.updatedAt, "updatedAt", where),
  }
}

/**
 * One principal an artifact is shared with, from a row with `principalType`, `principalId` (empty
 * for the project), `role`, `addedByType`, `addedById` and `addedAt`.
 */
export function parseArtifactAccessRow(row: Row): ArtifactAccessEntry {
  const where = "artifact access"
  const type = row.principalType
  let accessPrincipal: ArtifactAccessPrincipal
  if (type === "project") {
    if (row.principalId !== "") throw corrupt(where, "the project's entry names a principal")
    accessPrincipal = { type: "project" }
  } else if (type === "user" || type === "group") {
    accessPrincipal = { type, id: text(row.principalId, "principalId", where) }
  } else {
    throw corrupt(where, "principalType is not user, group or project")
  }

  if (row.role !== "viewer" && row.role !== "editor") {
    throw corrupt(where, "role is not viewer or editor")
  }
  return {
    principal: accessPrincipal,
    role: row.role,
    addedBy: principal(row.addedByType, row.addedById, "addedBy", where),
    addedAt: date(row.addedAt, "addedAt", where),
  }
}

/** The id a row keeps for whom an artifact is shared with: empty for the project. */
export function artifactAccessPrincipalId(principal: ArtifactAccessPrincipal): string {
  return principal.type === "project" ? "" : principal.id
}

/** A value's UTF-8 bytes, which a reader's state limits count. */
export function artifactStateBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

/**
 * Throws `artifact_state_full` when a value would take a reader past `ARTIFACT_STATE_LIMITS`.
 * `others` is what the reader keeps under every other key, so replacing a value counts once.
 */
export function checkArtifactStateWrite(input: {
  readonly key: string
  readonly valueBytes: number
  readonly others: { readonly keys: number; readonly bytes: number }
}): void {
  const limits = ARTIFACT_STATE_LIMITS
  if (input.valueBytes > limits.maxValueBytes) {
    throw artifactStorageErrors.stateFull(
      `[Sixb] '${input.key}' is ${kilobytes(input.valueBytes)}; a page keeps at most ${kilobytes(limits.maxValueBytes)} under one key.`
    )
  }
  if (input.others.keys + 1 > limits.maxKeys) {
    throw artifactStorageErrors.stateFull(
      `[Sixb] A page keeps at most ${limits.maxKeys} keys for each reader: delete one before keeping '${input.key}'.`
    )
  }
  if (input.others.bytes + input.valueBytes > limits.maxBytes) {
    throw artifactStorageErrors.stateFull(
      `[Sixb] A page keeps at most ${kilobytes(limits.maxBytes)} for each reader; '${input.key}' would take it to ${kilobytes(input.others.bytes + input.valueBytes)}.`
    )
  }
}

function kilobytes(bytes: number): string {
  return `${Math.ceil(bytes / 1024).toLocaleString("en-US")} KB`
}

/** The errors every provider raises, with one wording. */
export const artifactStorageErrors = {
  exists: (id: string) =>
    new ArtifactStorageError("artifact_exists", `[Sixb] Artifact '${id}' already exists.`),
  notFound: (id: string) =>
    new ArtifactStorageError("artifact_not_found", `[Sixb] Artifact '${id}' was not found.`),
  kindMismatch: (id: string, kind: ArtifactKind, requested: ArtifactKind) =>
    new ArtifactStorageError(
      "artifact_kind_mismatch",
      `[Sixb] Artifact '${id}' is a ${kind}; it cannot take a ${requested} version.`
    ),
  moved: (id: string, baseRevision: number, latest: ArtifactLatestVersion) =>
    new ArtifactStorageError(
      "artifact_moved",
      `[Sixb] Artifact '${id}' changed since revision ${baseRevision}, which this was based on: it is at revision ${latest.revision}, version ${latest.version}${latest.frozenBy ? `, which ${latest.frozenBy.type} '${latest.frozenBy.id}' created` : ""}.`,
      latest
    ),
  /** What a restore names is not there: a version, or a restore point no longer kept. */
  restoredNotFound: (id: string, from: ArtifactVersionRef) =>
    typeof from === "number"
      ? new ArtifactStorageError(
          "artifact_not_found",
          `[Sixb] Artifact '${id}' has no version ${from}.`
        )
      : new ArtifactStorageError(
          "restore_point_not_found",
          `[Sixb] Artifact '${id}' keeps no restore point '${from}'.`
        ),
  stateFull: (message: string) => new ArtifactStorageError("artifact_state_full", message),
  commentNotFound: (artifactId: string, id: string) =>
    new ArtifactStorageError(
      "comment_not_found",
      `[Sixb] Artifact '${artifactId}' has no comment '${id}' to reply to.`
    ),
  commentsFull: (artifactId: string) =>
    new ArtifactStorageError(
      "artifact_comments_full",
      `[Sixb] Artifact '${artifactId}' holds ${ARTIFACT_COMMENT_LIMITS.maxComments} comments, as many as it may: delete some first.`
    ),
  guestCommentsFull: (artifactId: string) =>
    new ArtifactStorageError(
      "artifact_comments_full",
      `[Sixb] Guests have left ${ARTIFACT_COMMENT_LIMITS.maxGuestComments} comments on artifact '${artifactId}', as many as they may: a member can delete some.`
    ),
}

/**
 * A comment's anchor as storage writes it: only what it names, field by field, so a caller's other
 * keys never reach the column, and every provider keeps the same anchor.
 */
export function storedCommentAnchor(anchor: ArtifactCommentAnchor): ArtifactCommentAnchor {
  return {
    ...(anchor.board === undefined ? {} : { board: anchor.board }),
    ...(anchor.element === undefined ? {} : { element: anchor.element }),
    ...(anchor.label === undefined ? {} : { label: anchor.label }),
    ...(anchor.at === undefined ? {} : { at: anchor.at }),
    ...(anchor.scene === undefined ? {} : { scene: anchor.scene }),
    ...(anchor.offset === undefined ? {} : { offset: anchor.offset }),
    ...(anchor.point === undefined ? {} : { point: { x: anchor.point.x, y: anchor.point.y } }),
    revision: anchor.revision,
  }
}

export function parseArtifactCommentRow(row: Row): ArtifactCommentRecord {
  const id = text(row.id, "id", "artifact comment")
  const where = `artifact comment '${id}'`
  if ((row.resolvedAt == null) !== (row.resolvedByPrincipalType == null)) {
    throw corrupt(where, "resolvedAt and resolvedBy are not both set")
  }
  const anchor = json(row.anchor, "anchor", where)
  if (!isObject(anchor) || !Number.isSafeInteger(anchor.revision) || Number(anchor.revision) < 1) {
    throw corrupt(where, "anchor names no revision")
  }
  for (const key of ["board", "element", "label", "scene"] as const) {
    if (anchor[key] !== undefined && typeof anchor[key] !== "string") {
      throw corrupt(where, `anchor's ${key} is not text`)
    }
  }
  for (const key of ["at", "offset"] as const) {
    if (anchor[key] !== undefined && !Number.isSafeInteger(anchor[key])) {
      throw corrupt(where, `anchor's ${key} is not a whole number of milliseconds`)
    }
  }
  const { point } = anchor
  if (
    point !== undefined &&
    (!isObject(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y))
  ) {
    throw corrupt(where, "anchor's point is not two numbers")
  }
  return {
    projectId: text(row.projectId, "projectId", where),
    artifactId: text(row.artifactId, "artifactId", where),
    id,
    ...(row.parentId == null ? {} : { parentId: text(row.parentId, "parentId", where) }),
    anchor: {
      ...(typeof anchor.board === "string" ? { board: anchor.board } : {}),
      ...(typeof anchor.element === "string" ? { element: anchor.element } : {}),
      ...(typeof anchor.label === "string" ? { label: anchor.label } : {}),
      ...(typeof anchor.at === "number" ? { at: anchor.at } : {}),
      ...(typeof anchor.scene === "string" ? { scene: anchor.scene } : {}),
      ...(typeof anchor.offset === "number" ? { offset: anchor.offset } : {}),
      ...(isObject(point) ? { point: { x: Number(point.x), y: Number(point.y) } } : {}),
      revision: Number(anchor.revision),
    },
    body: text(row.body, "body", where),
    ...(row.originThreadId == null || row.originRunId == null
      ? {}
      : {
          origin: {
            threadId: text(row.originThreadId, "originThreadId", where),
            runId: text(row.originRunId, "originRunId", where),
          },
        }),
    author: commentAuthor(row, where),
    createdAt: date(row.createdAt, "createdAt", where),
    ...(row.editedAt == null ? {} : { editedAt: date(row.editedAt, "editedAt", where) }),
    ...(row.resolvedAt == null
      ? {}
      : {
          resolvedAt: date(row.resolvedAt, "resolvedAt", where),
          resolvedBy: principal(
            row.resolvedByPrincipalType,
            row.resolvedByPrincipalId,
            "resolvedBy",
            where
          ),
        }),
  }
}

function files(value: unknown, where: string): ArtifactFile[] {
  if (!Array.isArray(value)) throw corrupt(where, "files is not a list")
  return value.map((entry) => {
    if (!isObject(entry) || typeof entry.path !== "string" || !isFileRef(entry.file)) {
      throw corrupt(where, "a file entry is not a path and a file reference")
    }
    return { path: entry.path, file: entry.file }
  })
}

function outline(value: unknown, where: string): ArtifactOutline {
  if (!isObject(value) || !isArtifactKind(value.kind)) {
    throw corrupt(where, "outline does not name an artifact kind")
  }
  return value as unknown as ArtifactOutline
}

function references(value: unknown, where: string): ArtifactReference[] {
  if (!Array.isArray(value)) throw corrupt(where, "references is not a list")
  return value.map((entry) => {
    if (
      !isObject(entry) ||
      typeof entry.address !== "string" ||
      (entry.as !== "embed" && entry.as !== "link") ||
      typeof entry.at !== "string" ||
      !Number.isSafeInteger(entry.resolvedVersion) ||
      (entry.resolvedVersion as number) < 1
    ) {
      throw corrupt(where, "a reference is not an address, a verb, a place, and a version")
    }
    return {
      address: entry.address,
      as: entry.as,
      at: entry.at,
      resolvedVersion: entry.resolvedVersion as number,
    }
  })
}

function frameTargets(value: unknown, where: string): ArtifactFrameTarget[] {
  if (!Array.isArray(value)) throw corrupt(where, "targets is not a list")
  return value.map((entry) => {
    if (
      !isObject(entry) ||
      typeof entry.address !== "string" ||
      typeof entry.artifactId !== "string" ||
      !(
        entry.version === "latest" ||
        (Number.isSafeInteger(entry.version) && (entry.version as number) >= 1)
      )
    ) {
      throw corrupt(where, "a target is not an address, an artifact, and a version")
    }
    return {
      address: entry.address,
      artifactId: entry.artifactId,
      version: entry.version as number | "latest",
    }
  })
}

const PRINCIPAL_TYPES: ReadonlySet<string> = new Set(["user", "serviceAccount", "system"])

function principal(type: unknown, id: unknown, column: string, where: string): Principal {
  if (typeof type !== "string" || !PRINCIPAL_TYPES.has(type)) {
    throw corrupt(where, `${column} is not a principal`)
  }
  return { type: type as Principal["type"], id: text(id, column, where) }
}

/**
 * A comment's author: a principal, or a guest with the name they gave and the link they came
 * through, and nothing else.
 */
function commentAuthor(row: Row, where: string): ArtifactCommentAuthor {
  if (row.authorPrincipalType !== "guest") {
    if (row.authorName != null || row.authorGrantId != null) {
      throw corrupt(where, "a principal's comment keeps a guest's name or link")
    }
    return principal(row.authorPrincipalType, row.authorPrincipalId, "author", where)
  }

  return {
    type: "guest",
    id: text(row.authorPrincipalId, "author", where),
    name: text(row.authorName, "authorName", where),
    grantId: text(row.authorGrantId, "authorGrantId", where),
  }
}

/** A boolean, as Postgres returns it or as SQLite keeps it: 0 or 1. */
function flag(value: unknown, column: string, where: string): boolean {
  if (typeof value === "boolean") return value
  if (value === 0 || value === 1) return value === 1
  throw corrupt(where, `${column} is not true or false`)
}

function json(value: unknown, column: string, where: string): unknown {
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value)
  } catch {
    throw corrupt(where, `${column} is not JSON`)
  }
}

function text(value: unknown, column: string, where: string): string {
  if (typeof value !== "string" || value.length === 0) throw corrupt(where, `${column} is not text`)
  return value
}

function count(value: unknown, column: string, where: string): number {
  const number = typeof value === "bigint" ? Number(value) : value
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) {
    throw corrupt(where, `${column} is not a count`)
  }
  return number
}

function positiveInteger(value: unknown, column: string, where: string): number {
  const number = typeof value === "bigint" ? Number(value) : value
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw corrupt(where, `${column} is not a positive integer`)
  }
  return number
}

function date(value: unknown, column: string, where: string): Date {
  const parsed = value instanceof Date || typeof value === "string" ? new Date(value) : null
  if (!parsed || !Number.isFinite(parsed.getTime())) throw corrupt(where, `${column} is not a date`)
  return parsed
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function corrupt(where: string, reason: string): Error {
  return new Error(`[Sixb] Stored ${where} is invalid: ${reason}.`)
}
