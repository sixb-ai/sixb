import type { ArtifactKind } from "../../artifacts/kinds"
import type { ArtifactOutline } from "../../artifacts/outline"
import type { ArtifactReference } from "../../artifacts/references"
import type { ArtifactThemeMode } from "../../artifacts/theme"
import type { ArtifactVersionRef } from "../../artifacts/version-ref"
import type { Principal, UserPrincipal } from "../../auth"
import type { FileRef } from "../../blob-storage"

export type { ArtifactKind, ArtifactOutline, ArtifactReference, ArtifactThemeMode }

/**
 * A versioned document, sheet, deck, or file. Its kind never changes. Its latest version is open
 * until someone creates a version, which freezes it: writes replace an open version's content, and
 * the first write after a freeze opens the next version.
 */
export interface ArtifactRecord {
  readonly projectId: string
  readonly id: string
  readonly kind: ArtifactKind
  /** The latest version's title. */
  readonly title: string
  /** Who created the artifact; reading and publishing are decided from it. */
  readonly owner: Principal
  readonly latestVersion: number
  /**
   * Counts the artifact's changes: a write, a freeze, a restore. It only grows, so content read at
   * one revision is that revision's for good. Always the latest version's revision.
   */
  readonly revision: number
  readonly createdAt: Date
  /** When it last changed. */
  readonly updatedAt: Date
  /**
   * The content as a Yjs document: what everyone editing a canvas live shares, and what every
   * write to it merges into. A write that changes the content stores one with it; one that stores
   * none leaves this one behind, at the revision whose content it holds.
   */
  readonly document?: ArtifactDocument
}

/** An artifact's Yjs document, encoded whole in a blob, and the revision whose content it holds. */
export interface ArtifactDocument {
  readonly file: FileRef
  /** The artifact's revision when it was stored, or when a freeze kept its content since. */
  readonly revision: number
}

/** One file of a version, at its path inside the artifact. */
export interface ArtifactFile {
  /** Relative, with `/` separators and no `.` or `..` segments. */
  readonly path: string
  readonly file: FileRef
}

/**
 * Where a version's content was last written from: an Agent turn in a thread. Writing from one
 * shares the artifact in that thread.
 */
export interface ArtifactOrigin {
  readonly threadId: string
  readonly runId: string
}

/**
 * One version. While it is open, the latest, each write replaces its content; once frozen it never
 * changes. An artifact has at most one open version.
 */
export interface ArtifactVersionRecord {
  readonly projectId: string
  readonly artifactId: string
  readonly version: number
  /**
   * The artifact's revision when this version last changed. The latest version's is the
   * artifact's, so it moves with every change to the artifact while the version is the latest.
   */
  readonly revision: number
  readonly title: string
  /** The path of the file the kind renders from, one of `files`. */
  readonly entry: string
  readonly files: readonly ArtifactFile[]
  readonly outline: ArtifactOutline
  readonly references: readonly ArtifactReference[]
  /** Who last wrote its content. */
  readonly author: Principal
  /** Where its content was last written from. */
  readonly origin?: ArtifactOrigin
  /** When the version was opened, by its first write. */
  readonly createdAt: Date
  /** When its content was last written. */
  readonly updatedAt: Date
  /** When someone created the version, which froze it; absent while it is open. */
  readonly frozenAt?: Date
  /** Who created it, with `frozenAt`. */
  readonly frozenBy?: Principal
  /**
   * What a restore point was taken before, and when, for one read as a version (see
   * `readArtifactVersion`). Storage never sets it: a stored version is not one.
   */
  readonly restorePoint?: Pick<ArtifactRestorePointRecord, "reason" | "createdAt">
}

/** What a write puts in a version: its content, who wrote it, and when (`updatedAt`). */
export type ArtifactVersionInput = Omit<
  ArtifactVersionRecord,
  | "projectId"
  | "artifactId"
  | "version"
  | "revision"
  | "createdAt"
  | "frozenAt"
  | "frozenBy"
  | "restorePoint"
>

export interface CreateArtifactInput {
  readonly projectId: string
  readonly id: string
  readonly kind: ArtifactKind
  readonly owner: Principal
  /** Becomes version 1, open, at revision 1. */
  readonly version: ArtifactVersionInput
  /** The Agent turn that creates it: a retry of the turn deletes it, unless it changed since. */
  readonly turnRunId?: string
  /** The content as a Yjs document: the artifact's {@link ArtifactRecord.document}. */
  readonly document?: FileRef
}

export interface PublishArtifactVersionInput {
  readonly projectId: string
  readonly artifactId: string
  /** Must be the artifact's kind. */
  readonly kind: ArtifactKind
  readonly version: ArtifactVersionInput
  /**
   * The revision this content was made from. When the artifact is at another, the write fails
   * with `artifact_moved` rather than replace changes it never saw.
   */
  readonly baseRevision?: number
  /**
   * The Agent turn that writes: its own run, or its parent's for a sub-agent. The turn's first
   * write keeps a restore point of what it replaces, and a retry of the turn undoes its writes.
   */
  readonly turnRunId?: string
  /**
   * `false` for a write that is no edit, as a freeze writes a document's values in first: outside
   * a turn, it then keeps no restore point, whoever wrote last.
   */
  readonly restorePoint?: false
  /** The content as a Yjs document; without it, the artifact's stays behind. */
  readonly document?: FileRef
}

export interface FreezeArtifactVersionInput {
  readonly projectId: string
  readonly artifactId: string
  /** The revision the caller saw: past it, `artifact_moved`, so nobody freezes content unseen. */
  readonly baseRevision?: number
  readonly frozenAt: Date
  /** Who creates the version. */
  readonly frozenBy: Principal
}

/**
 * What an artifact's latest version held before a change that can be undone: an Agent turn's
 * first write to it, a restore, or a stretch of edits by anyone else. It is not a version, and is
 * kept by the revision it holds.
 */
export interface ArtifactRestorePointRecord {
  readonly projectId: string
  readonly artifactId: string
  /** The artifact's revision whose content it holds: one restore point per revision at most. */
  readonly revision: number
  /** The version it was taken of, and whether that version was frozen then. */
  readonly version: number
  readonly frozen: boolean
  readonly title: string
  readonly entry: string
  readonly files: readonly ArtifactFile[]
  readonly outline: ArtifactOutline
  readonly references: readonly ArtifactReference[]
  /** Who had last written that content, from where, and when. */
  readonly author: Principal
  readonly origin?: ArtifactOrigin
  readonly updatedAt: Date
  /** What it was taken before: an Agent turn's first write, a restore, or edits. */
  readonly reason: ArtifactRestorePointReason
  /** With `turn`: the turn's run. */
  readonly turnRunId?: string
  /** When it was taken. */
  readonly createdAt: Date
}

export type ArtifactRestorePointReason = "turn" | "restore" | "edit"

export interface GetArtifactRestorePointInput {
  readonly projectId: string
  readonly artifactId: string
  readonly revision: number
}

export interface RestoreArtifactInput {
  readonly projectId: string
  readonly artifactId: string
  /** What it puts back: a version by its number, or a restore point as `r` and its revision. */
  readonly from: ArtifactVersionRef
  /** The revision the caller saw: past it, `artifact_moved`. */
  readonly baseRevision?: number
  /** Who restores: the restored content's author from now on. */
  readonly author: Principal
  readonly restoredAt: Date
  /** The restored content as a Yjs document; without it, the artifact's stays behind. */
  readonly document?: FileRef
}

/** An artifact an Agent turn wrote, and the artifact's revision after the turn's last write. */
export interface ArtifactTurnWriteRecord {
  readonly artifactId: string
  /** The turn created the artifact. */
  readonly created: boolean
  readonly revision: number
  /**
   * How many changes the turn made to it, creating it included: each moves the revision by one,
   * so a change by anyone else between two of them shows as a revision past the turn's count.
   */
  readonly writes: number
}

export interface ArtifactTurnInput {
  readonly projectId: string
  /** The turn's run: a conversation's, never a sub-agent's. */
  readonly turnRunId: string
}

export interface UndoArtifactTurnInput extends ArtifactTurnInput {
  /**
   * Whom the turn answered. An artifact the turn created is kept when anyone else commented on it;
   * their comments, and the Agent's for them, don't keep it.
   */
  readonly requester?: Principal
  /**
   * The Yjs document of each artifact put back, by id, as its turn's restore point holds it: made
   * at the revision the turn's last write left, which is the only one an artifact is put back
   * from. An artifact put back without one leaves its document behind, for the next reader to
   * bring up to the content.
   */
  readonly documents?: Readonly<Record<string, FileRef>>
  /**
   * Later turns undone with this one, as an edit that takes several turns back undoes them, oldest
   * first: their writes to an artifact this turn wrote count as this turn's, so the artifact goes
   * back to before this turn when only these turns wrote it since. Undone, their records on it go
   * too; kept, they stay for their own undo.
   */
  readonly laterTurnRunIds?: readonly string[]
}

/** What undoing a turn's writes changed. */
export interface UndoneArtifactTurn {
  /** The artifacts put back as they were before the turn, each at a new revision. */
  readonly restored: readonly PublishedArtifactVersion[]
  /** The ids of the artifacts the turn created, deleted. */
  readonly deleted: readonly string[]
}

export interface PublishedArtifactVersion {
  readonly artifact: ArtifactRecord
  readonly version: ArtifactVersionRecord
}

export interface GetArtifactInput {
  readonly projectId: string
  readonly id: string
}

export interface ListArtifactThreadIdsInput extends GetArtifactInput {
  /** Only the conversations this principal owns or takes part in; every one without it. */
  readonly reader?: Principal
}

export interface ListArtifactsInput {
  readonly projectId: string
  readonly owner?: Principal
  /** Only artifacts shared in this thread. */
  readonly threadId?: string
  /**
   * Only artifacts someone else owns that are shared directly with this user: with them, with one
   * of their groups, or with everyone in the project.
   */
  readonly sharedWith?: ArtifactSharedWith
  /** Only artifacts of this kind. */
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly offset?: number
}

/** A user, with the groups they belong to, whom artifacts are shared with directly. */
export interface ArtifactSharedWith {
  readonly user: UserPrincipal
  readonly groupIds: readonly string[]
}

/**
 * Whom an artifact is shared with directly: one user, the members of one group, or everyone in the
 * project.
 */
export type ArtifactAccessPrincipal =
  | { readonly type: "user"; readonly id: string }
  | { readonly type: "group"; readonly id: string }
  | { readonly type: "project" }

/** A viewer reads the artifact; an editor may also change it. */
export type ArtifactAccessRole = "viewer" | "editor"

/** One principal an artifact is shared with directly, and who shared it with them, when. */
export interface ArtifactAccessEntry {
  readonly principal: ArtifactAccessPrincipal
  readonly role: ArtifactAccessRole
  readonly addedBy: Principal
  readonly addedAt: Date
}

export interface PutArtifactAccessInput {
  readonly projectId: string
  readonly artifactId: string
  /** Each replaces what the artifact gave its principal before. */
  readonly entries: readonly ArtifactAccessEntry[]
}

export interface DeleteArtifactAccessInput {
  readonly projectId: string
  readonly artifactId: string
  readonly principal: ArtifactAccessPrincipal
}

export interface ListArtifactsResult {
  readonly artifacts: readonly ArtifactRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface GetArtifactVersionInput {
  readonly projectId: string
  readonly artifactId: string
  readonly version: number
}

export interface ListArtifactVersionsInput {
  readonly projectId: string
  readonly artifactId: string
  readonly limit?: number
  readonly offset?: number
}

export interface ListArtifactVersionsResult {
  readonly versions: readonly ArtifactVersionRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface DeleteArtifactInput {
  readonly projectId: string
  readonly id: string
}

export interface CopyArtifactInput {
  readonly projectId: string
  /** The artifact copied. */
  readonly sourceId: string
  /** The copy's id. */
  readonly id: string
  /** Owns the copy. */
  readonly owner: Principal
  /** The thread the copy is shared in, as long as it lasts: a fork's. */
  readonly threadId: string
  readonly copiedAt?: Date
  /**
   * The outline a copied version takes instead of its own, when it returns one: what the copy's
   * new id changes in it, such as its canvas's render keys. Called with each version as the copy
   * holds it, in the copy's transaction.
   */
  readonly outlineOf?: (version: ArtifactVersionRecord) => ArtifactOutline | undefined
}

export interface ListReferencingVersionsInput {
  readonly projectId: string
  /** The artifact the versions refer to. */
  readonly artifactId: string
}

/**
 * A short-lived link to one version, which a sandboxed frame loads its files through: once the
 * files it serves change, the link serves nothing, so a frame never mixes two contents. Only the
 * SHA-256 of the link's token is stored; the token is the credential.
 */
export interface ArtifactFrameGrantRecord {
  readonly projectId: string
  /** SHA-256 hex of the token. */
  readonly tokenHash: string
  readonly artifactId: string
  readonly version: number
  /** The revision of the restore point it shows; none when it shows the version itself. */
  readonly restorePoint?: number
  /**
   * The files the frame serves, as a SHA-256 hex of their paths and digests: every file but a
   * canvas's `canvas.json`, so moving a canvas's items keeps its boards' links.
   */
  readonly filesDigest: string
  /** What the frame may show from other artifacts, decided for its reader when it was issued. */
  readonly targets: readonly ArtifactFrameTarget[]
  readonly createdAt: Date
  readonly expiresAt: Date
}

/**
 * An address a version embeds, and the version of its target a frame shows: the one the address
 * pins, a created version that never changes, or `latest`, whatever the target holds now.
 */
export interface ArtifactFrameTarget {
  readonly address: string
  readonly artifactId: string
  readonly version: number | "latest"
}

export interface FindArtifactFrameGrantInput {
  readonly projectId: string
  readonly tokenHash: string
}

export interface DeleteExpiredArtifactFrameGrantsInput {
  readonly projectId: string
  readonly expiredBefore: Date
  readonly limit: number
}

/** Whose values, kept by which artifact: a page keeps its own for each reader. */
export interface ArtifactStateScope {
  readonly projectId: string
  readonly artifactId: string
  readonly principal: Principal
}

export interface ArtifactStateKeyInput extends ArtifactStateScope {
  readonly key: string
}

export interface SetArtifactStateInput extends ArtifactStateKeyInput {
  /** JSON text, stored as written. */
  readonly value: string
  readonly updatedAt: Date
}

/** One value a page keeps for a reader. */
export interface ArtifactStateEntry {
  readonly key: string
  /** JSON text. */
  readonly value: string
  /** The value's UTF-8 bytes, which the reader's limits count. */
  readonly sizeBytes: number
  readonly updatedAt: Date
}

/**
 * A picture of a canvas's board in one mode and one size, kept under its render key: what the
 * board shows, in which artifact, as its version's outline names it. Versions that keep a board as
 * it was share its picture.
 */
export interface ArtifactBoardPreviewRecord {
  readonly projectId: string
  readonly renderKey: string
  readonly theme: ArtifactThemeMode
  readonly size: ArtifactBoardPreviewSize
  /** A PNG at full size, a WebP when small. */
  readonly file: FileRef
  readonly createdAt: Date
}

/**
 * `full`: the board at its own size, as it opens. `small`: at most 480 pixels wide, for a canvas
 * that shows many boards at once.
 */
export type ArtifactBoardPreviewSize = "full" | "small"

export interface ListArtifactBoardPreviewsInput {
  readonly projectId: string
  readonly renderKeys: readonly string[]
}

export interface PutArtifactBoardPreviewsInput {
  readonly projectId: string
  readonly previews: readonly Omit<ArtifactBoardPreviewRecord, "projectId">[]
}

/**
 * A designed document printed to PDF, kept under its render key: a hash of what it prints, which
 * its version names. Versions that print the same share it. When it could not be printed, why is
 * kept in its place, until it prints or someone asks for it again.
 */
export type ArtifactPdfRecord = ArtifactPdfKeyInput & { readonly createdAt: Date } & (
    | {
        readonly file: FileRef
        /** How many pages it printed on. */
        readonly pages: number
      }
    | {
        /** Why it could not be printed, as whoever asked for it hears it. */
        readonly failure: string
      }
  )

export interface ArtifactPdfKeyInput {
  readonly projectId: string
  readonly renderKey: string
}

/**
 * What a video renders to, kept under a key that hashes what it is made of: a scene's segment of
 * its export, the whole video's sound, a scene's still, or the export itself. Versions and
 * artifacts that hold the same share it, so deleting an artifact keeps them. When one could not
 * be made, why is kept in its place, until it is made or someone asks for it again.
 */
export type ArtifactVideoRenderRecord = ArtifactVideoRenderKey & { readonly createdAt: Date } & (
    | { readonly file: FileRef }
    | {
        /** Why it could not be made, as whoever asked for it hears it. */
        readonly failure: string
        /**
         * What the project lacks to make it, when the video is not why: sandboxes, or the tools in
         * them. Asking again makes it once the project has them, and only then.
         */
        readonly lacks?: ArtifactVideoRenderLack
      }
  )

/** What a project lacks to render a video: sandboxes, or HyperFrames as the agent image has it. */
export type ArtifactVideoRenderLack = Exclude<ArtifactMediaLack, "transcription_model">

export interface ArtifactVideoRenderKey {
  readonly projectId: string
  readonly key: string
}

/**
 * That someone asked for a video's export, kept under the export's key: what is kept under its
 * other keys may have been rendered for another video, made in part the same.
 */
export interface ArtifactVideoExportAskRecord extends ArtifactVideoRenderKey {
  readonly askedAt: Date
}

export interface ListArtifactVideoRendersInput {
  readonly projectId: string
  readonly keys: readonly string[]
}

/**
 * What Sixb derives once from a video or a sound, kept under the digest of its bytes: every file
 * that holds them, in any version of any artifact, shares it. Each part is ready, still to come,
 * or says why it will not come, so a poster can be ready while the proxy failed.
 */
export interface ArtifactMediaRecord {
  readonly projectId: string
  /** The digest of the original's bytes, as its `FileRef` names it. */
  readonly digest: string
  readonly parts: ArtifactMediaParts
  /**
   * How many times the render worker has tried to derive what is pending since it was last asked
   * for: 0 once `retry`, or a project that now has what a part lacked, asks again.
   */
  readonly attempts: number
  readonly updatedAt: Date
}

export interface ArtifactMediaParts {
  /** What the file holds. */
  readonly probe: ArtifactMediaPart<ArtifactMediaProbe>
  /**
   * What plays in its place: for a video, H.264 with its shorter side at most 720 pixels and a
   * keyframe every half second, so it scrubs; for a sound, AAC, only when browsers cannot play
   * the original.
   */
  readonly proxy: ArtifactMediaPart<{ readonly file: FileRef }>
  /** A JPEG of a representative moment, not a black first frame. */
  readonly poster: ArtifactMediaPart<{ readonly file: FileRef; readonly atMs: number }>
  readonly filmstrip: ArtifactMediaPart<ArtifactMediaFilmstrip>
  /** The sound's peaks, as JSON: `{ peaksPerSecond, peaks }`, each from 0 to 100. */
  readonly waveform: ArtifactMediaPart<{ readonly file: FileRef }>
  /** Where the picture cuts to another shot. */
  readonly cuts: ArtifactMediaPart<{ readonly atMs: readonly number[] }>
  /**
   * What is said, as JSON: `{ text, language?, words?, segments? }`, timed in milliseconds as the
   * project's transcription model timed it.
   */
  readonly transcript: ArtifactMediaPart<{
    readonly file: FileRef
    readonly language?: string
  }>
}

export type ArtifactMediaPartName = keyof ArtifactMediaParts

/**
 * One part of what is derived from a media. `unavailable` is no error: it does not apply, as a
 * sound's poster, or the project lacks what makes it, as `lacks` says.
 */
export type ArtifactMediaPart<T extends object> =
  | { readonly status: "pending" }
  | ({ readonly status: "ready" } & T)
  | {
      readonly status: "unavailable"
      readonly reason: string
      /**
       * What the project lacks to make it, when the media is not why: it is made once the project
       * has it, asked with `retry`, and a transcript on the next read once the project has a
       * transcription model.
       */
      readonly lacks?: ArtifactMediaLack
    }
  | { readonly status: "failed"; readonly reason: string }

/**
 * What a project lacks to derive a part: sandboxes, the tools in them (Node.js and FFmpeg, as the
 * agent image has them), or a transcription model.
 */
export type ArtifactMediaLack = "sandboxes" | "sandbox_tools" | "transcription_model"

/** What a media file holds: its streams are absent when it has none. */
export interface ArtifactMediaProbe {
  readonly durationMs: number
  /** Its container, as FFmpeg names it, such as `mov,mp4,m4a,3gp,3g2,mj2`. */
  readonly container: string
  readonly bitRate?: number
  /**
   * For an MP4 or a MOV: whether its index comes before its data, so it plays before it has
   * arrived whole.
   */
  readonly faststart?: boolean
  readonly video?: {
    readonly codec: string
    /** As it shows, once turned by `rotation`. */
    readonly width: number
    readonly height: number
    /** Degrees clockwise the picture is turned to show, as the file says. */
    readonly rotation: number
    readonly fps?: number
  }
  readonly audio?: {
    readonly codec: string
    readonly sampleRate?: number
    readonly channels?: number
  }
}

/** Thumbnails of a video at a regular interval, in rows of one JPEG, the first at 0. */
export interface ArtifactMediaFilmstrip {
  readonly file: FileRef
  readonly intervalMs: number
  readonly count: number
  readonly columns: number
  /** One thumbnail's size in pixels. */
  readonly width: number
  readonly height: number
}

export interface ListArtifactMediaInput {
  readonly projectId: string
  readonly digests: readonly string[]
}

/**
 * What a comment is about: a canvas's board, an element of it by its address, as
 * `boardElements` writes one, an instant of a video and the scene it plays, or the artifact
 * itself, at the revision the author saw.
 */
export interface ArtifactCommentAnchor {
  readonly board?: string
  readonly element?: string
  /** The element's first words, or the video scene's label: what names it once it is gone. */
  readonly label?: string
  /**
   * A video's instant that plays no scene, between two or past the last, in milliseconds from its
   * start. An instant within a scene is kept as `offset` into it instead.
   */
  readonly at?: number
  /** The id of the video's scene it is about. */
  readonly scene?: string
  /**
   * How far into `scene` its instant is, in milliseconds: it follows the scene wherever a later
   * version moves it, and stops at its end once it is shorter.
   */
  readonly offset?: number
  /**
   * Where its pin is, as fractions of the width and height from the top left: where its author
   * clicked, on the board, or on the video's frame at its instant.
   */
  readonly point?: { readonly x: number; readonly y: number }
  readonly revision: number
}

/**
 * A visitor who opened a shared link to an object that holds the artifact: no account, only the
 * name they typed for their link's session. Comments are the one record a guest writes, so the
 * kind stays here rather than in `Principal`, which is who signed in.
 */
export interface ArtifactGuest {
  readonly type: "guest"
  /** The shared link's session they comment from: each session is one guest. */
  readonly id: string
  readonly name: string
  /**
   * The shared link they came through, by its grant: whoever opens it, in any session, reads the
   * threads its guests start, and no other.
   */
  readonly grantId: string
}

/** Who wrote a comment: someone who signed in, the project's code, or a shared link's guest. */
export type ArtifactCommentAuthor = Principal | ArtifactGuest

/** A comment on an artifact, or a reply to one. */
export interface ArtifactCommentRecord {
  readonly projectId: string
  readonly artifactId: string
  readonly id: string
  /** The comment this one replies to: a reply takes no replies of its own. */
  readonly parentId?: string
  readonly anchor: ArtifactCommentAnchor
  /** Plain text. */
  readonly body: string
  readonly author: ArtifactCommentAuthor
  /** The Agent's run that wrote it for its author, and that run's conversation. */
  readonly origin?: ArtifactOrigin
  readonly createdAt: Date
  /** When its author last changed its words. */
  readonly editedAt?: Date
  /** When someone marked it resolved, and who; a reply is resolved with what it replies to. */
  readonly resolvedAt?: Date
  readonly resolvedBy?: Principal
}

export type CreateArtifactCommentInput = Omit<
  ArtifactCommentRecord,
  "editedAt" | "resolvedAt" | "resolvedBy"
>

export interface ArtifactCommentKey {
  readonly projectId: string
  readonly artifactId: string
  readonly id: string
}

export interface UpdateArtifactCommentInput extends ArtifactCommentKey {
  readonly body: string
  readonly editedAt: Date
}

export interface ResolveArtifactCommentInput extends ArtifactCommentKey {
  /** Resolved then, by them; null opens it again. */
  readonly resolved: { readonly at: Date; readonly by: Principal } | null
}

/**
 * Persistence only: who may read or publish, and what a version may contain, are decided in Core
 * before a call reaches storage.
 */
export interface ArtifactStorage {
  /**
   * Creates the artifact with its first version, open, shared in its origin's thread. Throws
   * `artifact_exists` when the id is taken.
   */
  create(input: CreateArtifactInput): Promise<PublishedArtifactVersion>
  /**
   * Writes the latest version's content: in place while it is open, or as the next version, open,
   * when it is frozen. Either way the revision grows, and the artifact is shared in its origin's
   * thread. A turn's first write, and the first of a stretch of edits, keep a restore point of the
   * latest version first, as `restorePointBeforeWrite` says.
   *
   * Throws `artifact_not_found`, `artifact_kind_mismatch`, or `artifact_moved` with the latest
   * version, the revision and who last wrote it when `baseRevision` is not the artifact's,
   * checked in the same transaction as the write, so of two writes from one base only the first is
   * stored. A version number is never reused, even after its version is deleted.
   */
  publish(input: PublishArtifactVersionInput): Promise<PublishedArtifactVersion>
  /**
   * Freezes the open latest version, at a new revision: the next write opens the next version.
   * A frozen latest version is returned as it is, whatever `baseRevision` says. Throws
   * `artifact_not_found`, or `artifact_moved` when the open version changed past `baseRevision`.
   */
  freeze(input: FreezeArtifactVersionInput): Promise<PublishedArtifactVersion>
  /** Newest first: each artifact keeps its last `ARTIFACT_RESTORE_POINTS`. */
  listRestorePoints(input: GetArtifactInput): Promise<ArtifactRestorePointRecord[]>
  getRestorePoint(input: GetArtifactRestorePointInput): Promise<ArtifactRestorePointRecord | null>
  /**
   * Writes the content of a version or of a restore point to the latest version, as `publish`
   * writes, after keeping a restore point of what it replaces, so the restore can be undone. Throws
   * `artifact_not_found`, for a version it does not have too, `restore_point_not_found`, or
   * `artifact_moved` past `baseRevision`.
   */
  restoreTo(input: RestoreArtifactInput): Promise<PublishedArtifactVersion>
  /** The artifacts a turn wrote, its sub-agents' writes among them, by artifact id. */
  listTurnWrites(input: ArtifactTurnInput): Promise<ArtifactTurnWriteRecord[]>
  /**
   * Undoes what a turn wrote, for a retry of it: an artifact only the turn changed since its
   * restore point, as `turnUndoable` says, is put back as that point holds it, and deleted
   * when the turn created it; one anyone else changed, before, between, or after the turn's writes,
   * keeps the changes, its restore point, and the threads it is shared in, and so does one whose
   * version someone created. An artifact put back is no longer shared in the threads the turn alone
   * shared it in, unless it was copied for them. The turn's writes are forgotten.
   */
  undoTurnWrites(input: UndoArtifactTurnInput): Promise<UndoneArtifactTurn>
  get(input: GetArtifactInput): Promise<ArtifactRecord | null>
  /** Most recently updated first. */
  list(input: ListArtifactsInput): Promise<ListArtifactsResult>
  getVersion(input: GetArtifactVersionInput): Promise<ArtifactVersionRecord | null>
  /** Newest first. */
  listVersions(input: ListArtifactVersionsInput): Promise<ListArtifactVersionsResult>
  /**
   * The threads the artifact is shared in, by id: each one it was written from, and the one it was
   * copied for. With a reader, only theirs or those they take part in, found from their side.
   */
  listThreadIds(input: ListArtifactThreadIdsInput): Promise<string[]>
  /**
   * Copies an artifact with every version under its number, frozen or open as it is, each without
   * its origin, as a new artifact shared in `threadId` for as long as it lasts: a fork's copy,
   * whose `@N` addresses still resolve. Its restore points stay with the source. The files are
   * reused, not copied. Throws `artifact_not_found` without the source and `artifact_exists` when
   * the id is taken.
   */
  copy(input: CopyArtifactInput): Promise<ArtifactRecord>
  /**
   * The latest version of each artifact whose latest version has an address to this artifact, so
   * a new version can tell which artifacts it breaks. Ordered by artifact id.
   */
  listReferencingVersions(input: ListReferencingVersionsInput): Promise<ArtifactVersionRecord[]>
  /** Stores a frame grant. Throws `artifact_not_found` when its artifact does not exist. */
  createFrameGrant(record: ArtifactFrameGrantRecord): Promise<void>
  /** Returns expired grants too; the caller decides whether one still serves. */
  findFrameGrant(input: FindArtifactFrameGrantInput): Promise<ArtifactFrameGrantRecord | null>
  /** Deletes up to `limit` grants that expired before `expiredBefore`, and returns the count. */
  deleteExpiredFrameGrants(input: DeleteExpiredArtifactFrameGrantsInput): Promise<number>
  /** A value a page keeps for a reader, or null when it keeps none under the key. */
  getState(input: ArtifactStateKeyInput): Promise<ArtifactStateEntry | null>
  /**
   * Keeps a value under its key, replacing one there. Throws `artifact_not_found`, or
   * `artifact_state_full` when the value, or the reader's keys or bytes with it, would pass
   * `ARTIFACT_STATE_LIMITS`, checked in the same transaction as the write.
   */
  setState(input: SetArtifactStateInput): Promise<void>
  /** `false` when there was no value under the key. */
  deleteState(input: ArtifactStateKeyInput): Promise<boolean>
  /** Every value a page keeps for a reader, by key. */
  listState(input: ArtifactStateScope): Promise<ArtifactStateEntry[]>
  /** Deletes every value a page keeps for a reader, and returns how many. */
  clearState(input: ArtifactStateScope): Promise<number>
  /** The pictures kept under these render keys, in every mode and size, by key, mode, then size. */
  listBoardPreviews(input: ListArtifactBoardPreviewsInput): Promise<ArtifactBoardPreviewRecord[]>
  /**
   * Keeps each picture under its render key, mode, and size. One already kept there stays: the key names
   * what the board shows, so both are pictures of the same page. Deleting an artifact keeps them.
   */
  putBoardPreviews(input: PutArtifactBoardPreviewsInput): Promise<void>
  /** The PDF kept under a render key, or why it could not be printed; null when neither is. */
  getPdf(input: ArtifactPdfKeyInput): Promise<ArtifactPdfRecord | null>
  /**
   * Keeps a PDF, or why it could not be printed, under its render key. A PDF replaces a failure;
   * anything else already kept there stays: the key names what it prints. Deleting an artifact
   * keeps them.
   */
  putPdf(input: ArtifactPdfRecord): Promise<void>
  /** Forgets why the PDF under a render key could not be printed. A PDF kept there stays. */
  clearPdfFailure(input: ArtifactPdfKeyInput): Promise<void>
  /** What a video rendered to under these keys, or why it could not, by key; one without is left out. */
  listVideoRenders(input: ListArtifactVideoRendersInput): Promise<ArtifactVideoRenderRecord[]>
  /**
   * Keeps what a video rendered to, or why it could not, under its key. A file replaces a
   * failure; anything else already kept there stays: the key names what it is made of. Deleting an
   * artifact keeps them.
   */
  putVideoRender(input: ArtifactVideoRenderRecord): Promise<void>
  /** Forgets why each render under these keys could not be made. A file kept there stays. */
  clearVideoRenderFailures(input: ListArtifactVideoRendersInput): Promise<void>
  /** When someone first asked for the export under this key; null when no one has. */
  getVideoExportAsk(input: ArtifactVideoRenderKey): Promise<ArtifactVideoExportAskRecord | null>
  /** Keeps that someone asked for the export under its key. The first ask stays. */
  putVideoExportAsk(input: ArtifactVideoExportAskRecord): Promise<void>
  /** What is derived of the media under these digests, by digest; one without any is left out. */
  listMedia(input: ListArtifactMediaInput): Promise<ArtifactMediaRecord[]>
  /**
   * Keeps what is derived of a media under its digest, in place of what was kept there. Deleting
   * an artifact keeps it: other files may hold the same bytes.
   */
  putMedia(input: ArtifactMediaRecord): Promise<void>
  /**
   * Adds a comment, or a reply to one. Throws `artifact_not_found`; `comment_not_found` when
   * `parentId` names no comment of the artifact, or a reply; and `artifact_comments_full` past
   * `ARTIFACT_COMMENT_LIMITS.maxComments`, or, for a guest's, past `maxGuestComments` written by
   * guests, both checked in the same transaction as the write.
   */
  createComment(input: CreateArtifactCommentInput): Promise<ArtifactCommentRecord>
  getComment(input: ArtifactCommentKey): Promise<ArtifactCommentRecord | null>
  /** Every comment and reply of the artifact, oldest first. */
  listComments(input: GetArtifactInput): Promise<ArtifactCommentRecord[]>
  /** Replaces a comment's words. Null when there is no such comment. */
  updateComment(input: UpdateArtifactCommentInput): Promise<ArtifactCommentRecord | null>
  /** Marks a comment resolved, or opens it again. Null when there is no such comment. */
  resolveComment(input: ResolveArtifactCommentInput): Promise<ArtifactCommentRecord | null>
  /** Deletes a comment and its replies. `false` when there is no such comment. */
  deleteComment(input: ArtifactCommentKey): Promise<boolean>
  /**
   * Deletes the artifact, every version, its restore points, its comments, its frame grants, whom
   * it is shared with, and what it keeps for its readers. `false` when it does not exist.
   */
  delete(input: DeleteArtifactInput): Promise<boolean>
  /**
   * Whom the artifact is shared with directly, users first, then groups, then the project, each in
   * id order. Empty for an artifact that does not exist.
   */
  listAccess(input: GetArtifactInput): Promise<ArtifactAccessEntry[]>
  /** Shares the artifact with each entry's principal. Throws `artifact_not_found`. */
  putAccess(input: PutArtifactAccessInput): Promise<void>
  /** Stops sharing the artifact with the principal; `false` when it was not shared with them. */
  deleteAccess(input: DeleteArtifactAccessInput): Promise<boolean>
}
