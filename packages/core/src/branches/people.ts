import { agentRunConversation } from "../agents/participants"
import { AuthorizationError, assertAuthorized } from "../authorization"
import type { ExecutionContext } from "../execution"
import { resolveRuntimeAuthorization } from "../execution/authorization"
import type { AuthorizablePrincipal } from "../execution/types"
import type { SixbRuntimeContext } from "../runtime/types"
import type { HostedBranchCopyHolder } from "../storage/branches"
import type { Storage } from "../storage/types"
import type { BranchHandoverPerson } from "./handover"

/**
 * Who may create, open, refresh, stop, delete and sign into branches: whoever manages the project's
 * code. A branch holds all of production's data, so the people who reach one are those trusted
 * with all of it.
 */
export function assertMayManageBranches(runtime: SixbRuntimeContext): void {
  assertAuthorized(runtime, { kind: "source.manage" })
}

/**
 * The person opening a copy of their own or managing a branch, themselves or through their agent: a
 * service account's token does none of it, and only looks after previews ({@link previewRequester}).
 */
export function branchPerson(execution: ExecutionContext, doing = "works on a branch"): string {
  const person = execution.requestedBy
  if (person?.type !== "user") {
    throw new AuthorizationError(
      "branch:person",
      `[Sixb] A person ${doing}, not a service account: sign in as one.`
    )
  }
  return person.id
}

/**
 * Who creates, deploys or closes a branch's preview: a person, or the service account the project's
 * CI deploys with.
 */
export function previewRequester(execution: ExecutionContext): AuthorizablePrincipal {
  const requester = execution.requestedBy
  if (!requester) {
    throw new AuthorizationError(
      "branch:preview",
      "[Sixb] A person or a service account manages a branch's preview: sign in as one."
    )
  }
  return { type: requester.type, id: requester.id }
}

/**
 * Whose copy a caller works on: the person's own, or their conversation's when an agent asks, so
 * the two never meet. An agent of a workflow has no conversation, and works on no branch.
 */
export async function callingHolder(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext
): Promise<HostedBranchCopyHolder> {
  const { executor } = execution
  if (executor.type !== "agent") return { kind: "person", userId: branchPerson(execution) }

  const { agents, executions } = runtime.storage
  const run = await agents?.runs.getById({ projectId: runtime.projectId, id: executor.runId })
  if (!agents || !run) {
    throw new AuthorizationError(
      "branch:conversation",
      "[Sixb] An agent works on a branch from a conversation, not from a workflow."
    )
  }

  const { threadId } = await agentRunConversation({ agents, executions }, run)
  return { kind: "agent", threadId }
}

/** The person signing in, as production knows them: who the branch lets in. */
export async function signingInPerson(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext
): Promise<BranchHandoverPerson> {
  const requester = execution.requestedBy
  if (requester?.type !== "user") {
    throw new AuthorizationError("branch:person", "[Sixb] Only a person signs into a branch.")
  }
  const auth = runtime.storage.auth
  if (!auth) throw new Error("[Sixb] Signing into a branch takes storage.auth's members.")

  const user = await auth.users.getById({ projectId: runtime.projectId, id: requester.id })
  if (!user || user.status !== "active") {
    throw new Error(`[Sixb] '${requester.id}' is not an active member.`)
  }
  const memberships = await auth.groupMemberships.listForUser({
    projectId: runtime.projectId,
    userId: user.id,
  })
  const groupIds = memberships.map((membership) => membership.groupId)

  // The branch holds a person in their groups once, for every session of theirs there: all of
  // them, or a narrower token would narrow the browser's session too. A personal access token
  // acting in fewer would let a session in wider than itself, so it signs nobody in.
  const resolved = resolveRuntimeAuthorization(runtime.runtimeAuthorization)
  if (resolved.type === "principal") {
    const acting = new Set(resolved.context.groupIds)
    if (groupIds.some((groupId) => !acting.has(groupId))) {
      const limited = groupIds.filter((groupId) => acting.has(groupId))
      throw new AuthorizationError(
        "branch:all-groups",
        `[Sixb] Signing into a branch needs a token that acts with all your groups: this one is ${
          limited.length > 0 ? `limited to ${wordList(limited)}` : "in none of them"
        }. Sign in again with \`sixb login\`.`
      )
    }
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName ?? null,
    groupIds,
  }
}

/** Where production's members are read: its storage, or one of its transactions. */
export interface ProjectMembers {
  readonly projectId: string
  readonly storage: Pick<Storage, "auth">
}

/** A person as production's members name them, or their id. */
export async function personName(members: ProjectMembers, userId: string): Promise<string> {
  const user = await members.storage.auth?.users
    .getById({ projectId: members.projectId, id: userId })
    .catch(() => null)

  return user?.displayName || user?.email || userId
}

/** `a`, `a and b`, `a, b and c`. */
function wordList(words: readonly string[]): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
}
