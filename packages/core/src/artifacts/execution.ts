import { createAgentThreadAccessRule } from "../agents/thread-access"
import { type Principal, SYSTEM_PRINCIPAL } from "../auth"
import { AuthorizationError, isRuntimeAllowed } from "../authorization"
import type { BlobStorage, FileRef } from "../blob-storage/types"
import { computeBlobDigest } from "../blob-storage/utils"
import { writeWithEvents } from "../events/log-entries"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { type AuthorizedObjectReader, objectReadersIn } from "../execution/authorized-object-reader"
import type { SharedAccessDelegationRef } from "../execution/types"
import type { ObjectQuery } from "../objects/query/ir"
import type { PropertyToken } from "../ontology/tokens"
import type { SixbRuntimeContext } from "../runtime/types"
import type { SecurityDefinitionCatalog } from "../security"
import { ArtifactStorageError } from "../storage/artifacts/errors"
import type {
  ArtifactAccessEntry,
  ArtifactAccessPrincipal,
  ArtifactCommentAuthor,
  ArtifactFile,
  ArtifactGuest,
  ArtifactMediaParts,
  ArtifactRecord,
  ArtifactRestorePointRecord,
  ArtifactStorage,
  ArtifactVersionRecord,
  ArtifactVideoRenderLack,
  ListArtifactsResult,
  ListArtifactVersionsResult,
  PublishedArtifactVersion,
} from "../storage/artifacts/types"
import type { Storage, StorageTransaction } from "../storage/types"
import {
  type ArtifactAccess,
  type ArtifactAccessRule,
  assertUpdatable,
  createArtifactAccessRule,
  type HolderAccess,
} from "./access"
import { parseArtifactAddress } from "./address"
import { type ArtifactCommentsRuntime, createArtifactCommentsRuntime } from "./comments"
import { documentMarks, fillDocumentHtml, frozenDocumentHtml } from "./document-fill"
import { ArtifactRequestError } from "./errors"
import { artifactUpdatedEvents } from "./events"
import { type DocumentQueryResult, documentData } from "./frames/document-data"
import { type ArtifactHolding, readableHoldings } from "./holders"
import type { ArtifactKind } from "./kinds"
import { ARTIFACT_HOLDERS_LIMIT, ARTIFACT_LIMITS, ARTIFACT_STATE_LIMITS } from "./limits"
import {
  type ArtifactLink,
  createArtifactLink,
  getArtifactLink,
  listArtifactLinks,
  revokeArtifactLink,
  revokeArtifactLinks,
} from "./links"
import { firstArtifactDocument, keepsDocument } from "./live/state"
import {
  isMediaFile,
  refreshArtifactMedia,
  requestArtifactMedia,
  retryArtifactMedia,
  unmadeMediaParts,
} from "./media/media"
import type { DocumentHolder } from "./outline"
import { invalidArtifact, readArtifactText, titleFileName } from "./publish/files"
import { type ArtifactWrite, withDocumentHolding, withMergedWrite } from "./publish/merge"
import { documentPdfKey, requestDocumentPdf } from "./publish/pdf"
import {
  type BoardPreviewRequester,
  boardsReadLiveData,
  requestBoardPreviews,
} from "./publish/previews"
import {
  artifactRequestError,
  artifactVersionWarnings,
  type PreparedArtifactVersion,
  type PublishedArtifact,
  prepareArtifactVersion,
  publishArtifact,
  storeArtifactVersion,
} from "./publish/publish"
import { type ArtifactQueryChecker, createArtifactQueryChecker } from "./publish/queries"
import { DOCUMENT_HTML_ENTRY } from "./publish/validate/document-html"
import {
  ARTIFACT_QUERY_KINDS,
  type ArtifactQueryResult,
  artifactQueryPath,
  DOCUMENT_HOLDER_QUERY,
  isArtifactQueryName,
  parseArtifactQuery,
} from "./queries"
import { runArtifactQuery } from "./run-query"
import {
  type ArtifactShareEntry,
  assertSharer,
  assertWithinSharingLimit,
  checkShareEntries,
  directAccessOf,
  shareablePrincipal,
} from "./sharing"
import {
  type ArtifactVersionRef,
  artifactVersionRef,
  readArtifactVersion,
  restorePointRevision,
} from "./version-ref"
import {
  requestVideoExport,
  resolveVideoMedia,
  type VideoExportProgress,
  videoExportKeys,
  videoExportPlan,
  videoExportProgress,
  videoExportStatus,
} from "./video/export"
import { requestVideoStills } from "./video/stills"

/** A version's content: what its kind renders from, and what it is called. */
export interface ArtifactContentInput {
  readonly kind: ArtifactKind
  readonly title: string
  /** Files stored with `sixb.blobs.put()` or `POST /api/files`, at their paths in the artifact. */
  readonly files: readonly ArtifactFile[]
  /**
   * Queries the version holds, by name, each stored as `queries/<name>.json` beside `files` and
   * checked as those files are. Each reader runs them with their own rights.
   */
  readonly queries?: Readonly<Record<string, ArtifactQueryInput>>
}

/**
 * A query a version holds, from the query builders: `sixb.objects(Invoice).where(...)` for rows,
 * or such a query with the properties to facet its rows by. Any builder fits: its `ir` is what
 * the version keeps.
 */
export type ArtifactQueryInput =
  | { readonly ir: ObjectQuery }
  | {
      readonly query: { readonly ir: ObjectQuery }
      readonly facets: readonly { readonly property: PropertyToken; readonly limit: number }[]
    }

export interface UpdateArtifactRuntimeInput extends ArtifactContentInput {
  /**
   * The revision this content was made from, such as the one a person edited. When the artifact
   * changed since, the update fails with `artifact_moved`, naming its revision and who wrote it;
   * a canvas instead takes what changed from that revision's files into what it holds now.
   */
  readonly baseRevision?: number
  /**
   * The files of `baseRevision`, which a canvas's merge starts from. Without them, it looks for
   * them among the artifact's versions and restore points, and refuses with `artifact_moved` when
   * none holds them.
   */
  readonly baseFiles?: readonly ArtifactFile[]
  /**
   * The title of `baseRevision`. A write merged past it keeps a title someone gave it since,
   * unless this write changes the title itself.
   */
  readonly baseTitle?: string
}

/**
 * A live room's write-back, for this repo's server: the canvas's Yjs document as its editors hold
 * it, merged into the stored one. The version holds what the merged document holds.
 */
export interface LiveArtifactWrite {
  readonly title: string
  /** The title the room last read: a title given since stays. */
  readonly baseTitle: string
  /** The revision the room last took in. */
  readonly baseRevision: number
  /**
   * The document's files as the room stored them: what the merged version holds alike keeps
   * these references.
   */
  readonly files: readonly ArtifactFile[]
  /** The document, encoded with `Y.encodeStateAsUpdate`. */
  readonly update: Uint8Array
}

/** A change made from what the caller saw: past `baseRevision`, it fails with `artifact_moved`. */
export interface ArtifactRevisionInput {
  readonly baseRevision?: number
}

export interface ListArtifactsRuntimeInput {
  /**
   * Only the artifacts a conversation shares: every one of them, whoever owns it, for whoever reads
   * the conversation; otherwise the caller's own among them.
   */
  readonly threadId?: string
  /**
   * Only the artifacts others shared with the caller directly: with them, one of their groups, or
   * everyone in the project. Only a user has any.
   */
  readonly sharedWithMe?: boolean
  /** Only artifacts of this kind. */
  readonly kind?: ArtifactKind
  readonly limit?: number
  readonly offset?: number
}

/**
 * Whom an artifact is shared with, and what else reaches it, as the caller sees it. The app shows
 * each of them where it can be removed: a person or link in the Share dialog, a conversation or an
 * object where it is opened.
 */
export interface ArtifactSharing {
  /** Who owns it, and alone shares it. */
  readonly owner: Principal
  /** Whom its owner shared it with directly, users first, then groups, then the project. */
  readonly people: readonly ArtifactAccessEntry[]
  /** The conversations the caller reads that share it. */
  readonly conversations: readonly ArtifactSharingConversation[]
  /** The objects the caller reads that hold it, as `holders` lists them. */
  readonly holders: ArtifactHolders
  /**
   * The links that let anyone holding one read it, newest first: whoever may change it sees them,
   * so they know who reads each change. Only its owner creates or revokes one.
   */
  readonly links: readonly ArtifactLink[]
}

/** The links that let anyone holding one read an artifact. Only its owner manages them. */
export interface ArtifactLinksRuntime {
  /**
   * Creates a link to the artifact: whoever opens it reads the artifact's latest version, and
   * follows it as it changes, until the link is revoked or its owner leaves the project. Throws
   * `artifact_not_found`, `not_shared` for whoever cannot read it, and `not_allowed` for anyone
   * else but its owner.
   */
  create(artifactId: string): Promise<ArtifactLink>
  /**
   * Revokes a link: whoever opened it reads nothing more from their next request on, and their
   * live connection closes within seconds. Revoking it again returns its first revocation; `null`
   * when there is no such link, or it is not the caller's to revoke.
   */
  revoke(linkId: string): Promise<ArtifactLink | null>
}

/** A conversation that shares an artifact. */
export interface ArtifactSharingConversation {
  readonly threadId: string
  readonly title?: string
}

/**
 * The artifacts the caller reaches: its own, those shared with it directly, those shared in a
 * conversation it reads, and those held by an object it reads, as {@link ArtifactAccess} says.
 * System code reaches every artifact in the project, and an access token no conversation's.
 */
export interface ArtifactsRuntime {
  /** Creates an artifact owned by the caller, with its first version. */
  create(input: ArtifactContentInput): Promise<PublishedArtifact>
  /**
   * Writes the latest version, authored by the caller: its open version's content is replaced, or
   * the next version opens when it is frozen. The artifact keeps its owner, and the kind must be
   * its. Throws `not_shared` or `read_only` when the caller may not update it.
   */
  update(artifactId: string, input: UpdateArtifactRuntimeInput): Promise<PublishedArtifact>
  /**
   * Creates a version: the open latest version is frozen, so it never changes again and the next
   * write opens the next one. A latest version already frozen is returned as it is. Who may
   * update may freeze; throws as `update` does.
   */
  freeze(artifactId: string, input?: ArtifactRevisionInput): Promise<PublishedArtifactVersion>
  /**
   * What the artifact's latest version held before each Agent turn's first write to it, before
   * each restore, and before each stretch of edits by anyone else, newest first; `null` when the
   * caller cannot read the artifact.
   */
  listRestorePoints(artifactId: string): Promise<ArtifactRestorePointRecord[] | null>
  /**
   * Puts the content of a version, by its number, or of a restore point, by its ref such as `r12`,
   * back in the latest version, authored by the caller, as `update` writes it. What it replaces
   * becomes a restore point, so the restore can be undone. Throws as `update` does, and
   * `restore_point_not_found` for a restore point no longer kept.
   */
  restore(
    artifactId: string,
    version: ArtifactVersionRef,
    input?: ArtifactRevisionInput
  ): Promise<PublishedArtifactVersion>
  /** What the caller may do with the artifact; `null` when there is no such artifact. */
  access(artifactId: string): Promise<ArtifactAccess | null>
  /** `null` when the caller cannot read it. */
  get(artifactId: string): Promise<ArtifactRecord | null>
  /**
   * The caller's own artifacts, a conversation's, or those shared with the caller directly, most
   * recently updated first. One the caller reaches only through an object is opened from that
   * object: see `holders`.
   */
  list(input?: ListArtifactsRuntimeInput): Promise<ListArtifactsResult>
  /**
   * Whom the artifact is shared with, and the conversations and objects the caller reads that
   * reach it. `null` when the caller cannot read the artifact.
   */
  sharing(artifactId: string): Promise<ArtifactSharing | null>
  /**
   * Shares the artifact with users, by id or by email, groups, or everyone in the project, each as
   * a viewer or an editor; sharing with someone again replaces their role. Only its owner can.
   * Returns whom it is shared with now. Throws `artifact_not_found`, `not_shared` for whoever
   * cannot read it, `not_allowed` for anyone else but its owner, and `invalid_share` for an
   * inactive or unknown user, an unknown group, or its owner.
   */
  share(artifactId: string, entries: readonly ArtifactShareEntry[]): Promise<ArtifactAccessEntry[]>
  /**
   * Stops sharing the artifact with a user, a group, or the project: it applies at their next
   * request. Only its owner can. `false` when it was not shared with them; throws as `share` does.
   */
  unshare(artifactId: string, principal: ArtifactAccessPrincipal): Promise<boolean>
  /** The links that let anyone holding one read an artifact. */
  readonly links: ArtifactLinksRuntime
  /** What its readers say of an artifact, and reply. */
  readonly comments: ArtifactCommentsRuntime
  /**
   * The objects that hold the artifact in a property, among those the caller reads with that
   * property: the first {@link ARTIFACT_HOLDERS_LIMIT}, in a stable order. `null` when the caller
   * cannot read the artifact.
   */
  holders(artifactId: string): Promise<ArtifactHolders | null>
  /**
   * A version by its number, or a restore point by its ref, `r` and its revision: what the
   * artifact held then, with `restorePoint` set. The methods below take either too. `null` when
   * the caller cannot read the artifact, or it keeps no such version or restore point.
   */
  getVersion(
    artifactId: string,
    version: ArtifactVersionRef | "latest"
  ): Promise<ArtifactVersionRecord | null>
  /**
   * A designed document's PDF, printed as its stylesheets' `@page` rule lays it out, with the
   * values its fields read as the caller reads them: `ready` with its file once printed, else
   * `printing`, having asked the render worker to print it, which takes a few seconds; `print:
   * false` reads it without asking. `failed` with why when it could not be printed; `retry` asks
   * again instead. A document that shows live data answers with a `key` naming the values it
   * prints: asked again with it, it reads what that first ask printed, whatever the values are by
   * then, and asks nothing more.
   * Whoever reads the artifact may ask. `null` when the caller cannot read the artifact or it has
   * no such version. Throws `invalid_artifact` for a version that is not a designed document, and
   * `pdf_unavailable` in a project without sandboxes, where nothing prints.
   */
  pdf(
    artifactId: string,
    options?: {
      readonly version?: ArtifactVersionRef | "latest"
      readonly retry?: boolean
      readonly print?: boolean
      readonly key?: string
    }
  ): Promise<ArtifactPdf | null>
  /**
   * What Sixb derives of a video or a sound among a version's files, at `path`: what it holds, a
   * proxy that plays in its place, a poster, a filmstrip, its peaks, its cuts and its transcript,
   * each ready, pending, or why it will not come. They are derived once for every file that holds
   * the same bytes, in a sandbox of the project, when a version holding it is published; one
   * nothing was derived of yet is asked for now, unless `derive: false`. A part that `failed` says
   * why until asked with `retry`, which derives each failed part again. In a project without
   * sandboxes, each part is unavailable. Whoever reads the artifact may ask. `null` when the
   * caller cannot read the artifact or it has no such version. Throws `invalid_artifact` when the
   * version holds no video or sound at `path`.
   */
  media(
    artifactId: string,
    options: {
      readonly path: string
      readonly version?: ArtifactVersionRef | "latest"
      readonly derive?: boolean
      readonly retry?: boolean
    }
  ): Promise<ArtifactMedia | null>
  /**
   * A video version's MP4: `ready` with its file once rendered, named after the version's title,
   * else `rendering` with how far it has come, having asked the render worker for it;
   * `render: false` reads it without asking, `idle` when no one asked for it yet. It renders scene by scene in sandboxes of the
   * project, about as long as the video itself for a light one, and keeps each scene's segment, so a version that changes one scene renders only
   * that scene again. Its `artifact:` files are those the caller reads. `failed` with why when it
   * could not be rendered; `retry` asks again instead. Whoever reads the artifact may ask. `null`
   * when the caller cannot read the artifact or it has no such version. Throws `invalid_artifact`
   * for a version that is not a video, and `video_unavailable` in a project without sandboxes.
   */
  video(
    artifactId: string,
    options?: {
      readonly version?: ArtifactVersionRef | "latest"
      readonly retry?: boolean
      readonly render?: boolean
    }
  ): Promise<ArtifactVideoExport | null>
  /**
   * Runs the version's query `queries/<name>.json` as the caller, with their rights: a type they
   * cannot view refuses it, and a marked property they are not cleared for is left out of each
   * row. Whoever reads the artifact runs its queries, an observer too. `null` when the caller
   * cannot read the artifact or it has no such version. Throws `query_not_found`, and
   * `query_invalid` for a query the ontology no longer admits.
   */
  query(
    artifactId: string,
    name: string,
    options?: { readonly version?: ArtifactVersionRef | "latest" }
  ): Promise<ArtifactQueryResult | null>
  /** Newest first; `null` when the caller cannot read the artifact. */
  listVersions(
    artifactId: string,
    input?: { readonly limit?: number; readonly offset?: number }
  ): Promise<ListArtifactVersionsResult | null>
  /**
   * Deletes the artifact with every version, from every conversation that shares it; only its
   * owner can. `false` when the caller does not own it.
   */
  delete(artifactId: string): Promise<boolean>
  /**
   * What the artifact keeps for the caller as its reader, as a page keeps it with `sixb.state`:
   * JSON values by key, across its versions. Each reader who may update the artifact keeps their
   * own. Each call throws `artifact_not_found`, `not_shared`, or `read_only` for an observer.
   */
  state(artifactId: string): ArtifactStateRuntime
}

/** One reader's values, kept by one artifact. */
export interface ArtifactStateRuntime {
  /** The value under the key, or undefined when there is none. */
  get(key: string): Promise<unknown>
  /**
   * Keeps a JSON value under the key, replacing one there. Throws `invalid_state` for a key or a
   * value that is not one, and `state_full` past `ARTIFACT_STATE_LIMITS`. Returns what it kept.
   */
  set(key: string, value: unknown): Promise<ArtifactStateValue>
  /** `false` when there was no value under the key. */
  delete(key: string): Promise<boolean>
  /** Every value, by key in order. */
  entries(): Promise<ArtifactStateValue[]>
  /** Deletes every value, and returns how many. */
  clear(): Promise<number>
}

/** A designed document's PDF: its file once printed, being printed, or why it could not be. */
export type ArtifactPdf = (
  | {
      readonly status: "ready"
      readonly file: FileRef
      /** How many pages it printed on. */
      readonly pages: number
    }
  | { readonly status: "printing" }
  | { readonly status: "failed"; readonly reason: string }
) & {
  /** The values a document that shows live data prints, to ask for that PDF again with. */
  readonly key?: string
}

/** A video version's MP4: its file once rendered, how far it has come, or why it could not be. */
export type ArtifactVideoExport =
  | {
      readonly status: "ready"
      readonly file: FileRef
      readonly durationMs: number
      readonly sizeBytes: number
    }
  | {
      readonly status: "rendering"
      /** Its segments rendered, of all of them, then the MP4 being joined from them. */
      readonly progress: VideoExportProgress
    }
  /** Read with `render: false`, no one asked for it yet: asking renders it. */
  | { readonly status: "idle" }
  | {
      readonly status: "failed"
      /** Why, as a developer reads it: the scene, the sound, or what the project lacks. */
      readonly reason: string
      /**
       * What the project lacks to render it, when the video is not why: asking again with
       * `retry` renders it once the project has it, and fails the same until then.
       */
      readonly lacks?: ArtifactVideoRenderLack
    }

/** What Sixb derives of a video or a sound of a version. */
export interface ArtifactMedia {
  readonly version: number
  readonly path: string
  /** The original, as the version holds it. */
  readonly file: FileRef
  readonly parts: ArtifactMediaParts
}

/** The objects that hold an artifact, as the caller reads them. */
export interface ArtifactHolders {
  readonly holders: readonly ArtifactHolderObject[]
  /** More objects the caller reads hold it. */
  readonly hasMore: boolean
}

/** An object property that holds the artifact. */
export interface ArtifactHolderObject {
  readonly objectTypeId: string
  readonly primaryId: string
  readonly propertyId: string
  /** The object's value of its type's `search.title`, when it has one the caller reads. */
  readonly title?: string
}

export interface ArtifactStateValue {
  readonly key: string
  readonly value: unknown
  readonly updatedAt: Date
}

/** Where an access rule reads: the project's storage, or a transaction's to decide inside it. */
export type ArtifactAccessStorage = Pick<Storage, "artifacts" | "agents" | "objects">

/**
 * What each runtime's caller publishes by, for this repo's packages: an Agent turn publishes with
 * the access rule and the query checker of whoever asked for it.
 */
const publishers = new WeakMap<
  object,
  {
    readonly rule: () => ArtifactAccessRule
    readonly transactionRules: () => Promise<TransactionAccessRules>
    readonly checkQuery: ArtifactQueryChecker
    readonly requestPreviews: BoardPreviewRequester
    readonly writeLive: (artifactId: string, write: LiveArtifactWrite) => Promise<PublishedArtifact>
  }
>()

function publisherOf(artifacts: Partial<ArtifactsRuntime>) {
  const publisher = publishers.get(artifacts)
  if (!publisher) throw new Error("[Sixb] These artifacts are not a Sixb runtime's.")
  return publisher
}

/** The access rule of the caller `artifacts` acts for. Each call returns a rule of its own. */
export function artifactAccessRule(artifacts: Partial<ArtifactsRuntime>): ArtifactAccessRule {
  return publisherOf(artifacts).rule()
}

/** {@link transactionArtifactAccessRules} for the caller `artifacts` acts for. */
export function artifactTransactionRules(
  artifacts: Partial<ArtifactsRuntime>
): Promise<TransactionAccessRules> {
  return publisherOf(artifacts).transactionRules()
}

/** What checks a version's queries as the caller `artifacts` acts for. */
export function artifactQueryChecker(artifacts: Partial<ArtifactsRuntime>): ArtifactQueryChecker {
  return publisherOf(artifacts).checkQuery
}

/**
 * What asks for the pictures a stored version's boards miss, and for what is derived of its media,
 * in the project `artifacts` belongs to: nothing in a project without sandboxes, where nothing
 * renders them.
 */
export function artifactPreviewRequester(
  artifacts: Partial<ArtifactsRuntime>
): BoardPreviewRequester {
  return publisherOf(artifacts).requestPreviews
}

/**
 * Writes a live room's document back into the canvas, as the caller `artifacts` acts for: the
 * write `update` makes, checked, authored and announced as it is, from the document instead of
 * from files.
 */
export function writeLiveArtifact(
  artifacts: Partial<ArtifactsRuntime>,
  artifactId: string,
  write: LiveArtifactWrite
): Promise<PublishedArtifact> {
  return publisherOf(artifacts).writeLive(artifactId, write)
}

/** The access rule for the runtime's caller, reading the project's storage. */
export function createRuntimeArtifactAccessRule(runtime: SixbRuntimeContext): ArtifactAccessRule {
  return accessRuleIn(runtime, runtime.storage, runtime.objectReader)
}

/** The runtime caller's access rule for a transaction's storage, deciding inside it. */
export type TransactionAccessRules = (tx: ArtifactAccessStorage) => ArtifactAccessRule

/**
 * The access rule for the runtime's caller in a storage transaction: its threads, its holders and
 * its objects are the transaction's, so a participant removed or an object changed meanwhile is
 * seen. What the caller is cleared for is resolved now, before the transaction opens: resolving it
 * may read the project's storage, which a transaction's callback cannot.
 */
export async function transactionArtifactAccessRules(
  runtime: SixbRuntimeContext
): Promise<TransactionAccessRules> {
  const readerIn = await objectReadersIn(runtime.objectReader)
  return (tx) => accessRuleIn(runtime, tx, readerIn(tx.objects))
}

/** The rule reading `storage`, with `reader` reading its objects as the caller. */
function accessRuleIn(
  runtime: SixbRuntimeContext,
  storage: ArtifactAccessStorage,
  reader: AuthorizedObjectReader
): ArtifactAccessRule {
  const artifacts = storage.artifacts
  if (!artifacts) {
    throw new ArtifactRequestError(
      "storage_unavailable",
      "[Sixb] Artifacts need storage that supports them."
    )
  }

  const authority = resolveRuntimeAuthorizationForProject(runtime)
  const threads = createAgentThreadAccessRule(runtime, authority, storage.agents)

  return createArtifactAccessRule({
    storage: artifacts,
    projectId: runtime.projectId,
    // A shared link's session reaches artifacts as a guest; unresolved authority reaches none.
    caller:
      authority.type === "unrestricted"
        ? "system"
        : authority.type === "principal"
          ? authority.context.principal
          : authority.type === "delegated"
            ? "guest"
            : null,
    sharing: authority.type === "principal" && authority.ref.credential?.type === "session",
    conversation: async (threadId) => {
      if (await threads.read(threadId)) return "update"
      return isRuntimeAllowed(runtime, { kind: "agentThreads.observe" }) ? "read" : null
    },
    direct: async (artifact) => {
      // A link to the artifact lets its guest read it.
      if (authority.type === "delegated") {
        return authority.artifactRead.includes(artifact.id) ? "read" : null
      }
      if (authority.type !== "principal") return null
      const entries = await artifacts.listAccess({ projectId: runtime.projectId, id: artifact.id })
      return directAccessOf(entries, authority.context)
    },
    holders: async (artifact) => {
      let access: HolderAccess = null
      const holdings = readableHoldings({
        runtime,
        reader,
        objects: storage.objects,
        artifactId: artifact.id,
      })

      for await (const holding of holdings) {
        if (holding.access === "update") return "update"
        access = "read"
      }
      return access
    },
  })
}

/**
 * The artifacts among `artifactIds` that the runtime's caller may change, as its owner or with
 * `update`, as its access rule decides now. One that does not exist is not among them, and
 * without artifact storage none is.
 */
export async function updatableArtifactIds(
  runtime: SixbRuntimeContext,
  artifactIds: Iterable<string>
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(artifactIds)]
  const storage = runtime.storage.artifacts
  if (ids.length === 0 || !storage) return new Set()

  const rule = createRuntimeArtifactAccessRule(runtime)
  const updatable = await Promise.all(
    ids.map(async (id) => {
      const artifact = await storage.get({ projectId: runtime.projectId, id })
      if (!artifact) return []

      const access = await rule.accessTo(artifact)
      return access === "owner" || access === "update" ? [id] : []
    })
  )

  return new Set(updatable.flat())
}

export function createArtifactsRuntime(
  runtime: SixbRuntimeContext,
  blobStorage: BlobStorage,
  options: {
    /**
     * The project has sandboxes, where the render worker pictures canvas boards, prints designed
     * documents to PDF, and derives what plays and shows in place of a video or a sound.
     */
    readonly rendersInSandboxes?: boolean
    /** The project has a transcription model, which transcribes what its media say. */
    readonly transcribesMedia?: boolean
    /** The groups the project defines, which an artifact is shared with by id. */
    readonly security?: SecurityDefinitionCatalog
    /**
     * People sign in only through production's handover, for sessions it caps: a link, anonymous
     * and long-lived, would let them in without it.
     */
    readonly signsInThroughProduction?: boolean
  } = {}
): ArtifactsRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)
  // A shared link's session writes nothing but comments, as a guest; unresolved authority, nothing.
  const caller: Principal | null =
    authority.type === "principal"
      ? authority.context.principal
      : authority.type === "unrestricted"
        ? SYSTEM_PRINCIPAL
        : null

  const requireStorage = (): ArtifactStorage => {
    const storage = runtime.storage.artifacts
    if (!storage) {
      throw new ArtifactRequestError(
        "storage_unavailable",
        "[Sixb] Artifacts need storage that supports them."
      )
    }
    return storage
  }
  const requireCaller = (): Principal => {
    if (!caller) {
      throw new ArtifactRequestError(
        "not_allowed",
        authority.type === "delegated"
          ? "[Sixb] A shared link's guest reads its artifacts and comments on them, nothing more."
          : "[Sixb] This caller cannot publish artifacts."
      )
    }
    return caller
  }

  /** Who writes a comment: the caller, or a shared link's guest under the name they gave. */
  const commentAuthor = async (): Promise<ArtifactCommentAuthor> => {
    if (authority.type !== "delegated" || !authority.delegation) return requireCaller()
    return sharedLinkGuest(runtime, authority.delegation)
  }

  const rule = (): ArtifactAccessRule => createRuntimeArtifactAccessRule(runtime)
  const checkQuery = createArtifactQueryChecker(runtime)

  /** Runs one of a version's queries, or a designed document's holder, as the caller. */
  const runQuery = async (
    read: { readonly artifact: ArtifactRecord; readonly version: ArtifactVersionRecord },
    name: string
  ): Promise<ArtifactQueryResult> => {
    // A file artifact is delivered as it is: its one file is never run.
    const { artifact, version } = read
    const holder = version.outline.kind === "document" ? version.outline.holder : undefined

    // What a designed document's fields read of the object that holds it: that object, with
    // the objects each link they read through reaches.
    if (holder && name === DOCUMENT_HOLDER_QUERY) {
      const refs: ObjectQuery = { kind: "refs", refs: [await requireHolder(artifact.id, holder)] }
      const expansions = holder.links.map((linkId) => ({
        linkId,
        direction: "outgoing" as const,
      }))
      return runArtifactQuery(runtime, name, {
        kind: "objects",
        query: expansions.length > 0 ? { kind: "expand", input: refs, expansions } : refs,
      })
    }

    const file =
      ARTIFACT_QUERY_KINDS.includes(artifact.kind) && isArtifactQueryName(name)
        ? version.files.find((candidate) => candidate.path === artifactQueryPath(name))
        : undefined
    if (!file) {
      throw new ArtifactRequestError(
        "query_not_found",
        `[Sixb] Version ${version.version} of artifact '${artifact.id}' has no query '${name}'.`
      )
    }

    const text = await readArtifactText(blobStorage, file, ARTIFACT_LIMITS.maxQueryBytes)
    const parse = (start?: ObjectQuery) =>
      parseArtifactQuery(file.path, text, start ? { holder: start } : {})
    let parsed = parse(holder ? { kind: "refs", refs: [] } : undefined)
    // A query that starts from the holder is read again from the one the caller reads.
    if (holder && "usesHolder" in parsed && parsed.usesHolder) {
      parsed = parse({ kind: "refs", refs: [await requireHolder(artifact.id, holder)] })
    }
    if ("error" in parsed) {
      throw new ArtifactRequestError("query_invalid", `[Sixb] ${parsed.error}`)
    }

    return runArtifactQuery(runtime, name, parsed.query)
  }

  /**
   * A designed document's markup with the values its fields read written in, as the caller reads
   * them, and no field left marked, or every one with `keep`; null when it shows no live data. What
   * the caller cannot read keeps its written text. A frozen version's are those written in when it
   * was frozen, which are not read again.
   */
  const writtenIn = async (
    read: {
      readonly artifact: ArtifactRecord
      readonly version: ArtifactVersionRecord
    },
    options: { readonly keep?: boolean } = {}
  ): Promise<string | null> => {
    const { version } = read
    const entry = version.files.find((file) => file.path === DOCUMENT_HTML_ENTRY)
    if (version.outline.kind !== "document" || !entry) return null

    const html = await readArtifactText(blobStorage, entry, ARTIFACT_LIMITS.maxDocumentBytes)
    const reads = documentData().reads(documentMarks(html))
    if (!reads.holder && reads.queries.length === 0) return null
    if (version.frozenAt) return frozenDocumentHtml(html)

    // What the caller may not read, or no one object holds, keeps its written text; anything
    // else that fails is thrown, never written in as text that stays.
    const answer = (name: string) =>
      runQuery(read, name).then(
        (result) => result as DocumentQueryResult,
        (error: unknown) => {
          if (error instanceof AuthorizationError || error instanceof ArtifactRequestError) {
            return undefined
          }
          throw error
        }
      )
    const [holder, ...results] = await Promise.all([
      reads.holder ? answer(DOCUMENT_HOLDER_QUERY) : undefined,
      ...reads.queries.map(answer),
    ])
    const queries: Record<string, DocumentQueryResult> = {}
    reads.queries.forEach((name, index) => {
      const result = results[index]
      if (result) queries[name] = result
    })
    const row = holder?.objects?.[0]
    return fillDocumentHtml(
      html,
      { ...(row ? { holder: row } : {}), queries },
      options.keep ? { keep: true } : { plain: true }
    )
  }

  /**
   * The one object of the type a designed document names that holds it, as the caller reads it.
   * Throws `holder_not_found` when none does, or several do: its fields keep their written text.
   */
  const requireHolder = async (
    artifactId: string,
    holder: DocumentHolder
  ): Promise<{ readonly objectTypeId: string; readonly primaryId: string }> => {
    const found = new Set<string>()
    const holdings = readableHoldings({
      runtime,
      reader: runtime.objectReader,
      objects: runtime.storage.objects,
      artifactId,
    })
    for await (const holding of holdings) {
      if (holding.objectTypeId === holder.objectTypeId) found.add(holding.primaryId)
      if (found.size > 1) break
    }
    const [primaryId] = found
    if (found.size !== 1 || primaryId === undefined) {
      throw new ArtifactRequestError(
        "holder_not_found",
        `[Sixb] No one ${holder.objectTypeId} you read holds artifact '${artifactId}', so its fields show what is written in them.`
      )
    }
    return { objectTypeId: holder.objectTypeId, primaryId }
  }
  const mediaContext = (storage: ArtifactStorage) => ({
    storage,
    jobs: runtime.storage.jobs,
    transcribes: options.transcribesMedia === true,
  })
  const requestPreviews: BoardPreviewRequester = async (version, requestOptions) => {
    const storage = runtime.storage.artifacts
    if (!options.rendersInSandboxes || !storage) return

    // Each video and sound of any kind, once for every file with its bytes, and each a video
    // plays from another artifact: its frame plays their proxies too.
    const borrowed = await borrowedRecordings(version)
    await requestArtifactMedia(mediaContext(storage), {
      ...version,
      files: [...version.files, ...borrowed],
    })

    // A video's scenes, each at its middle, with what it plays from other artifacts as whoever
    // published it reads them.
    await requestVideoStills(
      {
        storage,
        jobs: runtime.storage.jobs,
        read: (id, number) => artifacts.getVersion(id, number),
      },
      version
    )

    // Its queries are answered as whoever published it, who is this runtime's caller.
    await requestBoardPreviews(
      {
        storage,
        jobs: runtime.storage.jobs,
        blobStorage,
        query: (name) =>
          artifacts.query(version.artifactId, name, { version: artifactVersionRef(version) }),
      },
      version,
      requestOptions
    )
  }

  /**
   * The videos and sounds a video plays from other artifacts, at the versions its addresses
   * resolved to when it was published, as the caller reads them. One that cannot be read now is
   * left out: it plays as it is.
   */
  const borrowedRecordings = async (version: ArtifactVersionRecord): Promise<ArtifactFile[]> => {
    if (version.outline.kind !== "video") return []

    const recordings: ArtifactFile[] = []
    try {
      for (const reference of version.references) {
        const address = parseArtifactAddress(reference.address)
        if (reference.as !== "embed" || !address?.path) continue

        const lender = await readVersion(address.artifactId, reference.resolvedVersion)
        const file = lender?.version.files.find((candidate) => candidate.path === address.path)
        if (file && isMediaFile(file)) recordings.push(file)
      }
    } catch (error) {
      console.error(
        `[Sixb] Could not read the recordings version ${version.version} of '${version.artifactId}' plays from other artifacts; they play as they are.`,
        error
      )
    }
    return recordings
  }

  /** The artifact with what the caller may do with it; `null` when there is none. */
  const reach = async (
    artifactId: string
  ): Promise<{ readonly artifact: ArtifactRecord; readonly access: ArtifactAccess } | null> => {
    const artifact = await requireStorage().get({ projectId: runtime.projectId, id: artifactId })
    return artifact ? { artifact, access: await rule().accessTo(artifact) } : null
  }
  const getReadable = async (artifactId: string): Promise<ArtifactRecord | null> => {
    const reached = await reach(artifactId)
    return reached && reached.access !== "none" ? reached.artifact : null
  }

  /**
   * A link to the artifact shows its guest only the latest version: what its owner removes is gone
   * from their view too.
   */
  const latestOnly = (artifactId: string): boolean =>
    authority.type === "delegated" && authority.artifactRead.includes(artifactId)

  /**
   * The version, or the restore point, with its artifact; `null` when the caller cannot read it or
   * there is none. A guest, of a link to the artifact or to what shares it, reads no restore point.
   */
  const readVersion = async (artifactId: string, asked: ArtifactVersionRef | "latest") => {
    const artifact = await getReadable(artifactId)
    if (!artifact) return null
    const ref = asked === "latest" ? artifact.latestVersion : asked
    if (restorePointRevision(ref) !== null && authority.type === "delegated") return null
    if (ref !== artifact.latestVersion && latestOnly(artifactId)) return null

    const version = await readArtifactVersion(
      requireStorage(),
      { projectId: runtime.projectId, artifactId },
      ref
    )
    return version ? { artifact, version } : null
  }

  /** What an address in a version may name: one artifact the caller reads, by one rule. */
  const readableBy = (access: ArtifactAccessRule) => async (artifact: ArtifactRecord) =>
    (await access.accessTo(artifact)) !== "none"

  /** The artifact, refused unless the caller may update it. */
  const requireUpdatable = async (artifactId: string): Promise<ArtifactRecord> => {
    const reached = await reach(artifactId)
    if (!reached) throw notFound(artifactId)
    assertUpdatable(artifactId, reached.access)
    return reached.artifact
  }

  /**
   * Stores in one transaction, which checks again what the caller may do: a participant removed,
   * or an object that no longer holds the artifact, while the files were checked publishes nothing.
   */
  const store = async (prepared: PreparedArtifactVersion) => {
    const ruleIn = await transactionArtifactAccessRules(runtime)

    return writeVersion((tx, storage) =>
      storeArtifactVersion(
        { projectId: runtime.projectId, storage, blobStorage },
        prepared,
        (artifact) => ruleIn(tx).publishAccess(artifact)
      )
    )
  }

  /** Writes an artifact's latest version and logs that it changed, when `changes` says it did. */
  const writeVersion = <T extends PublishedArtifactVersion>(
    write: (tx: StorageTransaction, storage: ArtifactStorage) => Promise<T>,
    changes: (written: T) => boolean = () => true
  ): Promise<T> =>
    writeWithEvents(
      { projectId: runtime.projectId, storage: runtime.storage },
      (tx) => {
        if (!tx.artifacts) throw new Error("[Sixb] Storage transactions hold no artifacts.")
        return write(tx, tx.artifacts)
      },
      (written) => (changes(written) ? artifactUpdatedEvents([written.version]) : [])
    )

  /**
   * Changes an artifact the caller may update, in one transaction that decides it there, so a
   * participant removed, or an object changed, meanwhile changes nothing.
   */
  const change = async (
    artifactId: string,
    write: (storage: ArtifactStorage, author: Principal) => Promise<PublishedArtifactVersion>,
    changes?: (written: PublishedArtifactVersion) => boolean
  ) => {
    const author = requireCaller()
    requireStorage()
    const ruleIn = await transactionArtifactAccessRules(runtime)

    return writeVersion(async (tx, storage) => {
      const artifact = await storage.get({ projectId: runtime.projectId, id: artifactId })
      if (!artifact) throw notFound(artifactId)
      assertUpdatable(artifactId, await ruleIn(tx).publishAccess(artifact))

      try {
        return await write(storage, author)
      } catch (error) {
        throw artifactRequestError(error)
      }
    }, changes)
  }

  /**
   * The version's files with its `queries` stored among them. Publishing then checks each one as
   * it checks a query file.
   */
  const contentFiles = async (input: ArtifactContentInput): Promise<readonly ArtifactFile[]> => {
    if (!input.queries) return input.files

    const files = [...input.files]
    for (const [name, query] of Object.entries(input.queries)) {
      const path = artifactQueryPath(name)
      if (input.files.some((file) => file.path === path)) {
        throw invalidArtifact(`'${path}' is both a file and a query; give it once.`)
      }

      const body = new TextEncoder().encode(JSON.stringify(queryFile(query)))
      const file = await blobStorage.put({
        body,
        expectedSizeBytes: body.byteLength,
        fileName: `${name}.json`,
        mediaType: "application/json",
      })
      files.push({ path, file })
    }
    return files
  }

  /**
   * Stores the latest version, authored by the caller, who may update the artifact. One that
   * keeps a document, written since the base, is merged into, not refused: the merge is checked.
   */
  const write = async (
    input: ArtifactWrite & { readonly title: string; readonly restorePoint?: false }
  ): Promise<PublishedArtifact> => {
    const author = requireCaller()
    const context = { projectId: runtime.projectId, storage: requireStorage(), blobStorage }

    return withMergedWrite(context, input, async (merged) => {
      const prepared = await prepareArtifactVersion(context, {
        artifactId: input.artifactId,
        kind: input.kind,
        title: merged.title ?? input.title,
        files: merged.files,
        ...(merged.baseRevision === undefined ? {} : { baseRevision: merged.baseRevision }),
        ...(merged.document ? { document: merged.document } : {}),
        ...(input.restorePoint === false ? { restorePoint: false } : {}),
        author,
        readable: readableBy(rule()),
        checkQuery,
      })
      const stored = await store(prepared)
      await requestPreviews(stored.version)

      return {
        ...stored,
        warnings: await artifactVersionWarnings(context, prepared, stored),
        ...(merged.merged ? { merged: true as const } : {}),
      }
    })
  }

  /** A live room's write-back: only a canvas or a document keeps one to merge it into. */
  const writeLive = async (
    artifactId: string,
    input: LiveArtifactWrite
  ): Promise<PublishedArtifact> => {
    const artifact = await requireUpdatable(artifactId)
    if (!keepsDocument(artifact.kind)) {
      throw invalidArtifact(
        `Artifact '${artifactId}' is a ${artifact.kind} that is not edited live: publish its files.`
      )
    }

    return write({ artifactId, kind: artifact.kind, ...input })
  }

  const artifacts: ArtifactsRuntime = {
    comments: createArtifactCommentsRuntime({
      projectId: runtime.projectId,
      storage: requireStorage,
      transactions: runtime.storage,
      author: commentAuthor,
      manager: requireCaller,
      reach,
      ...(authority.type === "delegated"
        ? { guest: { grantId: authority.delegation?.grantId } }
        : {}),
    }),

    async create(input) {
      const author = requireCaller()
      const files = await contentFiles(input)
      const document = await firstArtifactDocument(blobStorage, input.kind, files)

      const published = await publishArtifact(
        { projectId: runtime.projectId, storage: requireStorage(), blobStorage },
        {
          kind: input.kind,
          title: input.title,
          files,
          ...(document ? { document } : {}),
          author,
          readable: readableBy(rule()),
          checkQuery,
        },
        (artifact) => rule().publishAccess(artifact)
      )
      await requestPreviews(published.version)

      return published
    },

    async update(artifactId, input) {
      await requireUpdatable(artifactId)

      return write({
        artifactId,
        kind: input.kind,
        files: await contentFiles(input),
        ...(input.baseRevision === undefined ? {} : { baseRevision: input.baseRevision }),
        ...(input.baseFiles === undefined ? {} : { baseFiles: input.baseFiles }),
        title: input.title,
        ...(input.baseTitle === undefined ? {} : { baseTitle: input.baseTitle }),
      })
    },

    async freeze(artifactId, input = {}) {
      // A designed document's fields are written in first, as the person freezing reads them, and
      // stay marked: the version it closes shows those values, which are never read again, and
      // the next version, opened from it, reads them anew.
      let baseRevision = input.baseRevision
      const open = await readVersion(artifactId, "latest")
      const filled = open && !open.version.frozenAt ? await writtenIn(open, { keep: true }) : null
      if (open && filled !== null) {
        await requireUpdatable(artifactId)
        const document = await blobStorage.put({
          body: new TextEncoder().encode(filled),
          fileName: DOCUMENT_HTML_ENTRY,
          mediaType: "text/html",
        })
        const written = await write({
          artifactId,
          kind: "document",
          files: open.version.files.map((file) =>
            file.path === DOCUMENT_HTML_ENTRY ? { path: file.path, file: document } : file
          ),
          baseRevision: baseRevision ?? open.version.revision,
          title: open.version.title,
          restorePoint: false,
        })
        baseRevision = written.version.revision
      }

      const frozenAt = new Date()
      return change(
        artifactId,
        (storage, author) =>
          storage.freeze({
            projectId: runtime.projectId,
            artifactId,
            ...(baseRevision === undefined ? {} : { baseRevision }),
            frozenAt,
            frozenBy: author,
          }),
        // A version frozen before changes nothing.
        (frozen) => frozen.version.frozenAt?.getTime() === frozenAt.getTime()
      )
    },

    async listRestorePoints(artifactId) {
      if (!(await getReadable(artifactId))) return null
      if (authority.type === "delegated") return []
      return requireStorage().listRestorePoints({ projectId: runtime.projectId, id: artifactId })
    },

    async restore(artifactId, version, input = {}) {
      // A live document takes the restored content as a change, so editors keep theirs.
      const context = { projectId: runtime.projectId, storage: requireStorage(), blobStorage }
      const from = await readArtifactVersion(
        context.storage,
        { projectId: runtime.projectId, artifactId },
        version
      )
      const restored = await withDocumentHolding(
        context,
        artifactId,
        from?.files ?? null,
        input.baseRevision,
        (held) =>
          change(artifactId, (storage, author) =>
            storage.restoreTo({
              projectId: runtime.projectId,
              artifactId,
              from: version,
              ...held,
              author,
              restoredAt: new Date(),
            })
          )
      )

      // Pictures of live boards show their author's data: a restore by someone else leaves the
      // ones it misses to the boards that read none.
      await requestPreviews(
        restored.version,
        boardsReadLiveData(restored.version) ? { withoutAnswers: true } : {}
      )
      return restored
    },

    async access(artifactId) {
      return (await reach(artifactId))?.access ?? null
    },

    get: getReadable,

    async list(input = {}) {
      if (!caller) return { artifacts: [], hasMore: false, total: 0 }

      if (input.sharedWithMe === true) {
        const context = authority.type === "principal" ? authority.context : null
        if (context?.principal.type !== "user") return { artifacts: [], hasMore: false, total: 0 }
        return requireStorage().list({
          projectId: runtime.projectId,
          sharedWith: { user: context.principal, groupIds: context.groupIds },
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.offset === undefined ? {} : { offset: input.offset }),
        })
      }

      // Whoever reads a conversation reads every artifact it shares; anyone else, their own in it.
      const everyShared =
        input.threadId !== undefined && (await rule().conversation(input.threadId)) !== null
      const ownerFilter = authority.type === "principal" && !everyShared ? caller : null

      return requireStorage().list({
        projectId: runtime.projectId,
        ...(ownerFilter ? { owner: ownerFilter } : {}),
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        ...(input.offset === undefined ? {} : { offset: input.offset }),
      })
    },

    async holders(artifactId) {
      if (!(await getReadable(artifactId))) return null

      const holders: ArtifactHolderObject[] = []
      const holdings = readableHoldings({
        runtime,
        reader: runtime.objectReader,
        objects: runtime.storage.objects,
        artifactId,
      })

      // One past the page says whether there are more.
      for await (const holding of holdings) {
        if (holders.length === ARTIFACT_HOLDERS_LIMIT) return { holders, hasMore: true }
        holders.push(holderObject(runtime, holding))
      }
      return { holders, hasMore: false }
    },

    async sharing(artifactId) {
      const access = rule()
      const artifact = await requireStorage().get({ projectId: runtime.projectId, id: artifactId })
      const reaches = artifact ? await access.accessTo(artifact) : "none"
      if (!artifact || reaches === "none") return null

      const conversations: ArtifactSharingConversation[] = []
      const threadIds = await requireStorage().listThreadIds({
        projectId: runtime.projectId,
        id: artifactId,
      })
      const readable: string[] = []
      for (const threadId of threadIds) {
        if ((await access.conversation(threadId)) !== null) readable.push(threadId)
      }
      if (readable.length > 0 && runtime.storage.agents) {
        const threads = await runtime.storage.agents.threads.getByIds({
          projectId: runtime.projectId,
          ids: readable,
        })
        const titles = new Map(threads.map((thread) => [thread.id, thread.title]))
        for (const threadId of readable) {
          const title = titles.get(threadId)
          conversations.push({ threadId, ...(title ? { title } : {}) })
        }
      }

      const [people, holders, links] = await Promise.all([
        requireStorage().listAccess({ projectId: runtime.projectId, id: artifactId }),
        artifacts.holders(artifactId),
        reaches === "owner" || reaches === "update" ? listArtifactLinks(runtime, artifactId) : [],
      ])
      return {
        owner: artifact.owner,
        people,
        conversations,
        holders: holders ?? { holders: [], hasMore: false },
        links,
      }
    },

    async share(artifactId, entries) {
      const sharer = requireCaller()
      const reached = await reach(artifactId)
      if (!reached) throw notFound(artifactId)
      assertSharer(artifactId, reached.access)

      const checked = await checkShareEntries({
        runtime,
        security: options.security,
        artifact: reached.artifact,
        entries,
      })
      const storage = requireStorage()
      assertWithinSharingLimit(
        await storage.listAccess({ projectId: runtime.projectId, id: artifactId }),
        checked
      )

      const addedAt = new Date()
      await storage.putAccess({
        projectId: runtime.projectId,
        artifactId,
        entries: checked.map((entry) => ({ ...entry, addedBy: sharer, addedAt })),
      })
      return storage.listAccess({ projectId: runtime.projectId, id: artifactId })
    },

    async unshare(artifactId, principal) {
      const reached = await reach(artifactId)
      if (!reached) throw notFound(artifactId)
      assertSharer(artifactId, reached.access)

      return requireStorage().deleteAccess({
        projectId: runtime.projectId,
        artifactId,
        principal: shareablePrincipal(principal),
      })
    },

    links: {
      async create(artifactId) {
        const reached = await reach(artifactId)
        if (!reached) throw notFound(artifactId)
        assertSharer(artifactId, reached.access)

        return createArtifactLink({
          runtime,
          artifact: reached.artifact,
          signsInThroughProduction: options.signsInThroughProduction ?? false,
        })
      },

      async revoke(linkId) {
        const link = await getArtifactLink(runtime, linkId)
        // Not the caller's to revoke reads as no link at all.
        if (!link || (await reach(link.artifactId))?.access !== "owner") return null
        return revokeArtifactLink(runtime, link.id, requireCaller())
      },
    },

    async getVersion(artifactId, version) {
      return (await readVersion(artifactId, version))?.version ?? null
    },

    async pdf(artifactId, pdfOptions = {}) {
      const read = await readVersion(artifactId, pdfOptions.version ?? "latest")
      if (!read) return null

      const { version } = read
      if (!documentPdfKey(version)) {
        throw invalidArtifact(
          `Version ${version.version} of '${artifactId}' is not a designed document, which alone prints to PDF.`
        )
      }
      // A document that shows live data prints the values the caller reads, written in, and its
      // key names them; a frozen one prints those written in when it was frozen. Asked with its
      // key, it is the PDF of those values, and they are not read again.
      const { key } = pdfOptions
      const filled = key !== undefined ? null : await writtenIn(read)
      const printed = filled === null ? null : new TextEncoder().encode(filled)
      const digest = key ?? (printed ? computeBlobDigest(printed) : undefined)
      const keyed = digest ? { key: digest } : {}
      const renderKey = documentPdfKey(version, digest ? { digest } : undefined) as string
      const storage = requireStorage()
      const kept = await storage.getPdf({ projectId: runtime.projectId, renderKey })
      if (kept && !("failure" in kept)) {
        return { status: "ready", file: kept.file, pages: kept.pages, ...keyed }
      }
      if (kept && (!pdfOptions.retry || key !== undefined)) {
        return { status: "failed", reason: kept.failure, ...keyed }
      }
      // The ask that gave the key asked for it to be printed.
      if (pdfOptions.print === false || key !== undefined) return { status: "printing", ...keyed }
      if (!options.rendersInSandboxes) {
        throw new ArtifactRequestError(
          "pdf_unavailable",
          "[Sixb] A document prints to PDF in a sandbox, and this project has no sandbox provider."
        )
      }

      const document = printed
        ? await blobStorage.put({
            body: printed,
            fileName: DOCUMENT_HTML_ENTRY,
            mediaType: "text/html",
          })
        : undefined
      await requestDocumentPdf({ storage, jobs: runtime.storage.jobs }, version, {
        ...(document ? { document } : {}),
        retry: pdfOptions.retry === true,
      })
      return { status: "printing", ...keyed }
    },

    async media(artifactId, mediaOptions) {
      const read = await readVersion(artifactId, mediaOptions.version ?? "latest")
      if (!read) return null

      const { version } = read
      const file = version.files.find((candidate) => candidate.path === mediaOptions.path)
      if (!file || !isMediaFile(file)) {
        throw invalidArtifact(
          `Version ${version.version} of '${artifactId}' holds no video or sound at '${mediaOptions.path}'.`
        )
      }

      const storage = requireStorage()
      const media = { version: version.version, path: file.path, file: file.file }
      const [kept] = await storage.listMedia({
        projectId: runtime.projectId,
        digests: [file.file.digest],
      })
      if (!options.rendersInSandboxes) {
        const reason = "This project has no sandboxes to derive it in."
        const lacking = { status: "unavailable", reason, lacks: "sandboxes" } as const
        return { ...media, parts: kept?.parts ?? unmadeMediaParts(() => lacking) }
      }

      const context = mediaContext(storage)
      if (kept && mediaOptions.retry) {
        return { ...media, parts: await retryArtifactMedia(context, kept, file.file) }
      }
      if (kept && mediaOptions.derive === false) return { ...media, parts: kept.parts }
      if (kept) return { ...media, parts: await refreshArtifactMedia(context, kept, file.file) }

      // Published before media were derived, or asked for when its job could not be: ask now.
      if (mediaOptions.derive !== false) await requestArtifactMedia(context, version)
      return { ...media, parts: unmadeMediaParts(() => ({ status: "pending" })) }
    },

    async video(artifactId, videoOptions = {}) {
      const read = await readVersion(artifactId, videoOptions.version ?? "latest")
      if (!read) return null

      const { version } = read
      const { outline } = version
      if (outline.kind !== "video") {
        throw invalidArtifact(
          `Version ${version.version} of '${artifactId}' is not a video, which alone renders to MP4.`
        )
      }

      // What it plays from other artifacts, as the caller reads them, is in its keys.
      const media = await resolveVideoMedia(version, (id, number) =>
        artifacts.getVersion(id, number)
      )
      const source = { outline, files: version.files, references: version.references, media }
      const plan = videoExportPlan(source)
      const storage = requireStorage()
      const kept = await storage.listVideoRenders({
        projectId: runtime.projectId,
        keys: videoExportKeys(plan),
      })
      const status = videoExportStatus(plan, kept)
      // How far it has come, what failed asked for again.
      const progress = () => videoExportProgress(plan, kept)
      if (status.status === "ready") {
        // Kept for every version made the same, it downloads named after this one's title.
        const fileName = `${titleFileName(version.title, "Video")}.mp4`
        return {
          status: "ready",
          file: { ...status.file, fileName },
          durationMs: outline.durationMs,
          sizeBytes: status.file.sizeBytes,
        }
      }
      if (status.status === "failed" && !videoOptions.retry) return status
      if (videoOptions.render === false) {
        // What its segments' keys hold may have been rendered for another video made in part the
        // same: only an ask says it renders.
        const asked = await storage.getVideoExportAsk({
          projectId: runtime.projectId,
          key: plan.key,
        })
        return asked ? { status: "rendering", progress: progress() } : { status: "idle" }
      }
      if (!options.rendersInSandboxes) {
        throw new ArtifactRequestError(
          "video_unavailable",
          "[Sixb] A video renders to MP4 in sandboxes, and this project has no sandbox provider."
        )
      }

      const retry = status.status === "failed"
      await requestVideoExport({ storage, jobs: runtime.storage.jobs }, version, source, {
        plan,
        retry,
      })
      return { status: "rendering", progress: progress() }
    },

    async query(artifactId, name, options = {}) {
      const read = await readVersion(artifactId, options.version ?? "latest")
      if (!read) return null

      return runQuery(read, name)
    },

    async listVersions(artifactId, input = {}) {
      if (!(await getReadable(artifactId))) return null
      if (latestOnly(artifactId)) {
        const latest = await readVersion(artifactId, "latest")
        const versions = latest && (input.offset ?? 0) === 0 ? [latest.version] : []
        return { versions, hasMore: false, total: latest ? 1 : 0 }
      }
      return requireStorage().listVersions({ projectId: runtime.projectId, artifactId, ...input })
    },

    async delete(artifactId) {
      if ((await reach(artifactId))?.access !== "owner") return false
      const deleted = await requireStorage().delete({
        projectId: runtime.projectId,
        id: artifactId,
      })
      // Its links open nothing now; revoked, they say so wherever they are listed.
      if (deleted) await revokeArtifactLinks(runtime, artifactId, requireCaller())
      return deleted
    },

    state(artifactId) {
      // The reader is the caller; an observer reads the page but keeps nothing in it.
      const scope = async () => {
        const principal = requireCaller()
        await requireUpdatable(artifactId)
        return { projectId: runtime.projectId, artifactId, principal }
      }
      return {
        async get(key) {
          const entry = await requireStorage().getState({ ...(await scope()), key: stateKey(key) })
          return entry ? JSON.parse(entry.value) : undefined
        },
        async set(key, value) {
          const at = { ...(await scope()), key: stateKey(key) }
          const text = stateValue(value)
          const updatedAt = new Date()
          try {
            await requireStorage().setState({ ...at, value: text, updatedAt })
          } catch (error) {
            if (error instanceof ArtifactStorageError && error.code === "artifact_state_full") {
              throw new ArtifactRequestError("state_full", error.message)
            }
            throw error
          }
          // As read back: what JSON keeps of it.
          return { key: at.key, value: JSON.parse(text), updatedAt }
        },
        async delete(key) {
          return requireStorage().deleteState({ ...(await scope()), key: stateKey(key) })
        },
        async entries() {
          const entries = await requireStorage().listState(await scope())
          return entries.map((entry) => ({
            key: entry.key,
            value: JSON.parse(entry.value),
            updatedAt: entry.updatedAt,
          }))
        },
        async clear() {
          return requireStorage().clearState(await scope())
        },
      }
    },
  }

  publishers.set(artifacts, {
    rule,
    transactionRules: () => transactionArtifactAccessRules(runtime),
    checkQuery,
    requestPreviews,
    writeLive,
  })
  return artifacts
}

/**
 * A key a page names a value by: a short line of text. Not `.` or `..`, which a page could never
 * reach: the API takes the key in its path, where those name another route.
 */
function stateKey(key: string): string {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > ARTIFACT_STATE_LIMITS.maxKeyLength ||
    /\p{Cc}/u.test(key) ||
    key === "." ||
    key === ".."
  ) {
    throw new ArtifactRequestError(
      "invalid_state",
      `[Sixb] A key is 1 to ${ARTIFACT_STATE_LIMITS.maxKeyLength} characters on one line, such as "filters".`
    )
  }
  return key
}

/** A value as JSON text, refused when JSON has no way to write it. */
function stateValue(value: unknown): string {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    text = undefined
  }
  if (text === undefined) {
    throw new ArtifactRequestError(
      "invalid_state",
      "[Sixb] A page keeps JSON values: text, numbers, true and false, null, lists, and objects of them."
    )
  }
  return text
}

/** What a query file holds for a query from the builders: its IR, with any facets by id. */
function queryFile(query: ArtifactQueryInput): unknown {
  if ("ir" in query) return query.ir

  return {
    query: query.query.ir,
    facets: query.facets.map((facet) => ({ propertyId: facet.property.id, limit: facet.limit })),
  }
}

/** A holding as `holders` returns it: where it is, with the object's title when it has one. */
function holderObject(runtime: SixbRuntimeContext, holding: ArtifactHolding): ArtifactHolderObject {
  const { objectTypeId, primaryId, propertyId, object } = holding
  const titleId = runtime.ontology.getObjectTypeById(objectTypeId)?.search?.title
  const value = titleId === undefined ? undefined : object.properties[titleId]
  const title = typeof value === "string" || typeof value === "number" ? String(value).trim() : ""

  return { objectTypeId, primaryId, propertyId, ...(title ? { title } : {}) }
}

/**
 * The guest a shared link's session comments as: the name its visitor gave, kept by the session.
 * Refused with `name_required` until they give one.
 */
async function sharedLinkGuest(
  runtime: SixbRuntimeContext,
  delegation: SharedAccessDelegationRef
): Promise<ArtifactGuest> {
  const session = await runtime.storage.shareSessions?.getById({
    projectId: runtime.projectId,
    id: delegation.sessionId,
  })

  const name = session?.grantId === delegation.grantId ? session.guestName : undefined
  if (!name) {
    throw new ArtifactRequestError(
      "name_required",
      "[Sixb] A shared link's guest gives their name before they comment."
    )
  }

  return { type: "guest", id: delegation.sessionId, name, grantId: delegation.grantId }
}

function notFound(artifactId: string): ArtifactRequestError {
  return new ArtifactRequestError(
    "artifact_not_found",
    `[Sixb] Artifact '${artifactId}' was not found.`
  )
}
