import { ArtifactRequestError } from "../artifacts/errors"
import { artifactUpdatedEvents } from "../artifacts/events"
import {
  artifactAccessRule,
  artifactPreviewRequester,
  artifactQueryChecker,
  artifactTransactionRules,
} from "../artifacts/execution"
import type { ArtifactKind } from "../artifacts/kinds"
import { appendArtifactLive, changedBoards } from "../artifacts/live/presence"
import { firstArtifactDocument } from "../artifacts/live/state"
import { withMergedWrite } from "../artifacts/publish/merge"
import {
  artifactVersionWarnings,
  type PublishedArtifact,
  prepareArtifactVersion,
  storeArtifactVersion,
} from "../artifacts/publish/publish"
import { type Principal, principalsEqual } from "../auth/types"
import type { FileRef } from "../blob-storage"
import type { Broker } from "../broker"
import { writeWithEvents } from "../events/log-entries"
import type { Sixb } from "../runtime/sixb"
import type { Storage, StorageTransaction } from "../storage"
import type { AgentStorage, ConversationAgentRunRecord, SubagentRunRecord } from "../storage/agents"
import type {
  ArtifactFile,
  ArtifactRecord,
  ArtifactStorage,
  ArtifactVersionRecord,
} from "../storage/artifacts/types"
import type { AgentPublishedArtifact } from "./message"
import { assertAgentRunOwned } from "./run-fence"
import { agentRunStreamEventBase, appendAgentRunEvent } from "./streams/internal"
import { conversationThreadId } from "./thread-access"

// A run's artifacts are its conversation's: what it publishes, with `sixb artifacts publish` in its
// sandbox, lands there, owned by the conversation's owner. It reads any its requester reads, through
// the API as they do.

/** A version a run publishes: of a new artifact of `kind`, or of the artifact `artifactId`. */
export type AgentRunArtifactPublish = {
  readonly title: string
  readonly files: readonly ArtifactFile[]
} & (
  | { readonly kind: ArtifactKind }
  | {
      readonly artifactId: string
      /** The artifact's kind, when the caller names one: another is refused. */
      readonly kind?: ArtifactKind
      /**
       * The revision this content was made from: publishing fails with `artifact_moved` past it,
       * unless it is a canvas's, which takes what changed from `baseFiles` into what it holds now.
       */
      readonly baseRevision?: number
      /** The files of `baseRevision`: the copy the run started from. */
      readonly baseFiles?: readonly ArtifactFile[]
    }
)

export interface AgentRunArtifactsHost {
  readonly projectId: string
  readonly storage: Storage
  /** Where what the turn publishes goes live, for whoever follows it or has the artifact open. */
  readonly broker: Pick<Broker, "ensureStream" | "append">
}

/** The SDK a run acts through, bound to its execution: as its requester. */
export type AgentRunSdk = Pick<Sixb, "artifacts" | "blobs" | "execution">

/** The run that publishes: a conversation's turn, or a child of one. */
export type AgentRunArtifactsRun =
  | Pick<ConversationAgentRunRecord, "id" | "projectId" | "kind" | "threadId">
  | Pick<SubagentRunRecord, "id" | "projectId" | "kind" | "threadId" | "parentRunId">

/**
 * Publish as the run: a new artifact owned by the conversation's owner, or the latest version of
 * one it may write, authored by the requester, with the run and its conversation as origin. A
 * write replaces the open version's content, or opens the next version after a frozen one; the
 * turn's first write to an artifact keeps a restore point, and a retry of the turn undoes its
 * writes. Nothing is stored once the run lost its execution ({@link AgentExecutionLostError}),
 * or a child's parent ended. Refusals are {@link ArtifactRequestError}s.
 */
export async function publishRunArtifact(
  host: AgentRunArtifactsHost,
  publisher: {
    readonly run: AgentRunArtifactsRun
    /** The execution the run published under: one reclaimed since stores nothing. */
    readonly executionToken: string
    /** The SDK bound to the run's requester. */
    readonly sdk: AgentRunSdk
  },
  input: AgentRunArtifactPublish
): Promise<PublishedArtifact> {
  const { projectId, storage } = host
  const { run, executionToken } = publisher
  const { artifacts: reader, blobs, execution } = publisher.sdk
  const { threadId, owner } = await readConversation(host, run)
  const fence = { projectId, id: run.id, executionToken }
  // A child writes as the turn it works under: one restore point per turn, undone by its retry.
  const turnRunId = run.kind === "subagent" ? run.parentRunId : run.id
  // Whoever asked for the turn is each version's author.
  const author = execution.requestedBy ?? owner
  await assertAgentRunOwned(requireAgents(storage), fence)

  let kind = input.kind
  if ("artifactId" in input) {
    // One the requester owns, or that the conversation shares and they take part in. Another is
    // refused, even one they could update elsewhere: writing it here would share it in this one.
    const artifact = await requireArtifacts(storage).get({ projectId, id: input.artifactId })
    const access = artifact && (await artifactAccessRule(reader).publishAccess(artifact, threadId))
    if (!artifact || (access !== "owner" && access !== "update")) {
      throw new ArtifactRequestError(
        "artifact_not_found",
        `[Sixb] There is no artifact '${input.artifactId}' in this conversation.`
      )
    }
    kind ??= artifact.kind
  }
  if (!kind) throw new Error("[Sixb] A new artifact needs a kind.")

  // Validation reads the files back and parses them, so it runs before the transaction, which
  // checks again that the run holds its conversation and the requester may still publish.
  const context = { projectId, storage: requireArtifacts(storage), blobStorage: blobs }
  const reading = artifactAccessRule(reader)
  const write = async (
    files: readonly ArtifactFile[],
    baseRevision?: number,
    document?: FileRef
  ) => {
    const prepared = await prepareArtifactVersion(context, {
      ...("artifactId" in input
        ? {
            artifactId: input.artifactId,
            ...(baseRevision === undefined ? {} : { baseRevision }),
          }
        : {}),
      kind,
      title: input.title,
      files,
      author,
      owner,
      readable: async (artifact) => (await reading.accessTo(artifact)) !== "none",
      // As the requester, so a query never reads what they cannot.
      checkQuery: artifactQueryChecker(reader),
      origin: { threadId, runId: run.id },
      turnRunId,
      ...(document ? { document } : {}),
    })
    const ruleIn = await artifactTransactionRules(reader)
    const publish = async (tx: StorageTransaction) => {
      await assertAgentRunOwned(requireAgents(tx), fence)
      if (run.kind === "subagent") await assertParentActive(requireAgents(tx), run)
      if (execution.requestedBy) {
        await assertTakesPart(
          requireAgents(tx),
          { projectId, threadId, owner },
          execution.requestedBy
        )
      }
      // The owner may have deleted it since, or removed the requester from the conversation.
      return storeArtifactVersion({ ...context, storage: requireArtifacts(tx) }, prepared, (each) =>
        ruleIn(tx).publishAccess(each, threadId)
      )
    }
    const stored = await writeWithEvents({ projectId, storage }, publish, ({ version }) =>
      "artifactId" in input ? artifactUpdatedEvents([version]) : []
    )
    return { prepared, stored }
  }

  // What a canvas or a video showed before, so that its viewers learn which boards or scenes
  // the turn changes.
  const announces = kind === "canvas" || kind === "video"
  const before =
    announces && "artifactId" in input
      ? await latestVersionOf(requireArtifacts(storage), projectId, input.artifactId)
      : null

  // A canvas written since the copy the run started from is merged into, not refused.
  const { prepared, stored, merged } =
    "artifactId" in input
      ? await withMergedWrite(
          context,
          {
            artifactId: input.artifactId,
            kind,
            files: input.files,
            ...(input.baseRevision === undefined ? {} : { baseRevision: input.baseRevision }),
            ...(input.baseFiles === undefined ? {} : { baseFiles: input.baseFiles }),
          },
          async (each) => ({
            ...(await write(each.files, each.baseRevision, each.document)),
            merged: each.merged,
          })
        )
      : {
          ...(await write(
            input.files,
            undefined,
            await firstArtifactDocument(blobs, kind, input.files)
          )),
          merged: false,
        }
  await announcePublished(host, turnRunId, stored.version.artifactId)
  if (announces) await announceAgentBoards(host, turnRunId, before, stored.version)

  // The render worker pictures what the boards miss, with their queries answered now, as the
  // requester, and derives what its media need.
  await artifactPreviewRequester(reader)(stored.version)

  return {
    ...stored,
    warnings: await artifactVersionWarnings(context, prepared, stored),
    ...(merged ? { merged: true as const } : {}),
  }
}

/**
 * The artifacts a turn published, its sub-agents' publishes among them, each as the turn last wrote
 * it: the ones it created in the order it did, among the others by their last write.
 */
export async function readTurnArtifacts(
  storage: ArtifactStorage,
  turn: { readonly projectId: string; readonly turnRunId: string }
): Promise<AgentPublishedArtifact[]> {
  const { projectId } = turn
  const writes = await storage.listTurnWrites(turn)
  const published = await Promise.all(
    writes.map(async ({ artifactId, created, revision }) => {
      const artifact = await storage.get({ projectId, id: artifactId })
      const written = artifact && (await versionAtRevision(storage, artifact, revision))
      // Deleted since it was written.
      if (!artifact || !written) return []

      const { kind } = artifact
      const { title, version } = written
      return [
        {
          at: created ? artifact.createdAt : written.updatedAt,
          artifact: { artifactId, kind, title, version, revision, created },
        },
      ]
    })
  )
  return published
    .flat()
    .sort((left, right) => left.at.getTime() - right.at.getTime())
    .map(({ artifact }) => artifact)
}

/** The version a write left at `revision`: the latest, unless someone opened another since. */
async function versionAtRevision(
  storage: ArtifactStorage,
  artifact: ArtifactRecord,
  revision: number
): Promise<ArtifactVersionRecord | null> {
  const read = (version: number) =>
    storage.getVersion({ projectId: artifact.projectId, artifactId: artifact.id, version })

  let written = await read(artifact.latestVersion)
  while (written && written.version > 1) {
    const earlier = await read(written.version - 1)
    if (!earlier || earlier.revision < revision) break
    written = earlier
  }
  return written
}

/**
 * Tells whoever follows the turn what it just published. The write is stored by now: a broker that
 * refuses only leaves them without it until the turn's reply, which holds it too.
 */
async function announcePublished(
  host: AgentRunArtifactsHost,
  turnRunId: string,
  artifactId: string
): Promise<void> {
  const { projectId, storage, broker } = host
  try {
    const turn = await requireAgents(storage).runs.getById({ projectId, id: turnRunId })
    const published = await readTurnArtifacts(requireArtifacts(storage), { projectId, turnRunId })
    const artifact = published.find((each) => each.artifactId === artifactId)
    if (!turn || !artifact) return

    await appendAgentRunEvent(broker, {
      ...agentRunStreamEventBase(turn),
      type: "agent.artifact.published",
      artifact,
    })
  } catch (error) {
    console.warn(`[Sixb] Could not tell who follows turn '${turnRunId}' what it published:`, error)
  }
}

/** The latest version of an artifact, or null without one. */
async function latestVersionOf(
  storage: ArtifactStorage,
  projectId: string,
  artifactId: string
): Promise<ArtifactVersionRecord | null> {
  const artifact = await storage.get({ projectId, id: artifactId })
  if (!artifact) return null
  return storage.getVersion({ projectId, artifactId, version: artifact.latestVersion })
}

/**
 * Tells whoever has the canvas or the video open which boards or scenes the turn is changing. The
 * write is stored by now: a broker that refuses only leaves its viewers without the notice.
 */
async function announceAgentBoards(
  host: AgentRunArtifactsHost,
  turnRunId: string,
  before: ArtifactVersionRecord | null,
  after: ArtifactVersionRecord
): Promise<void> {
  const boards = changedBoards(before, after)
  if (boards.length === 0) return

  try {
    await appendArtifactLive(host.broker, host.projectId, after.artifactId, {
      name: "agent",
      payload: { runId: turnRunId, boards, at: new Date().toISOString() },
    })
  } catch (error) {
    console.warn(
      `[Sixb] Could not tell the viewers of '${after.artifactId}' what the Agent changes:`,
      error
    )
  }
}

/**
 * Tells whoever has open an artifact a turn wrote that the turn ended, so its presence goes. A
 * turn that ends without saying so is forgotten after `AGENT_PRESENCE_MS`.
 */
export async function announceAgentTurnEnded(
  host: AgentRunArtifactsHost,
  turnRunId: string
): Promise<void> {
  try {
    const writes = await requireArtifacts(host.storage).listTurnWrites({
      projectId: host.projectId,
      turnRunId,
    })
    for (const { artifactId } of writes) {
      await appendArtifactLive(host.broker, host.projectId, artifactId, {
        name: "agent-ended",
        payload: { runId: turnRunId },
      })
    }
  } catch (error) {
    console.warn(`[Sixb] Could not tell the viewers of turn '${turnRunId}' that it ended:`, error)
  }
}

interface RunConversation {
  /** The conversation's thread: a child publishes into its parent's. */
  readonly threadId: string
  /** The conversation's owner, who owns what the run creates. */
  readonly owner: Principal
}

async function readConversation(
  host: AgentRunArtifactsHost,
  run: AgentRunArtifactsRun
): Promise<RunConversation> {
  const { projectId } = host
  const agents = requireAgents(host.storage)
  const thread = await agents.threads.getById({ projectId, id: run.threadId })
  const conversation =
    thread && run.kind === "subagent"
      ? await agents.threads.getById({ projectId, id: conversationThreadId(thread) })
      : thread
  if (!conversation) {
    throw new ArtifactRequestError(
      "not_allowed",
      `[Sixb] Agent run '${run.id}' has no conversation to publish artifacts in.`
    )
  }
  return { threadId: conversation.id, owner: conversation.ownerPrincipal }
}

/** The requester may have been removed from the conversation while the run went on. */
async function assertTakesPart(
  agents: AgentStorage,
  conversation: {
    readonly projectId: string
    readonly threadId: string
    readonly owner: Principal
  },
  requester: Principal
): Promise<void> {
  if (principalsEqual(requester, conversation.owner)) return
  const participants = await agents.threads.listParticipants({
    projectId: conversation.projectId,
    threadIds: [conversation.threadId],
  })
  if (participants.some((participant) => principalsEqual(participant.principal, requester))) return
  throw new ArtifactRequestError(
    "not_allowed",
    "[Sixb] The requester no longer takes part in this conversation, so nothing was published."
  )
}

async function assertParentActive(
  agents: AgentStorage,
  run: Extract<AgentRunArtifactsRun, { readonly kind: "subagent" }>
): Promise<void> {
  const parent = await agents.runs.getById({ projectId: run.projectId, id: run.parentRunId })
  // A cancel recorded on the parent ends it, as the run token already reads it.
  if ((parent?.status === "queued" || parent?.status === "running") && !parent.cancelRequestedAt) {
    return
  }

  throw new ArtifactRequestError(
    "not_allowed",
    "[Sixb] The parent Agent run has ended, so nothing was published."
  )
}

function requireArtifacts(storage: Pick<Storage, "artifacts">) {
  if (!storage.artifacts) {
    throw new ArtifactRequestError(
      "storage_unavailable",
      "[Sixb] Artifacts need storage that supports them."
    )
  }
  return storage.artifacts
}

function requireAgents(storage: Pick<Storage, "agents">): AgentStorage {
  if (!storage.agents) throw new Error("[Sixb] Agent runs need storage that holds them.")
  return storage.agents
}
