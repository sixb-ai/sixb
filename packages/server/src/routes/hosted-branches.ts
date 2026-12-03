import type { BranchAttachment, BranchAttachmentView, BranchView, SixbHostView } from "@sixb/core"
import { branchesUnavailable, branchSandboxUnavailable } from "@sixb/core/internal/branches"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  BranchAttachBodySchema,
  BranchAttachedResponseSchema,
  BranchAttachmentBodySchema,
  BranchAttachmentReleasedResponseSchema,
  BranchAttachmentRenewedResponseSchema,
  BranchAttachWaitingResponseSchema,
  BranchCliSignInResponseSchema,
  BranchListResponseSchema,
  BranchNameBodySchema,
  BranchNameQuerySchema,
  BranchSchema,
  BranchSignInResponseSchema,
} from "../schemas/branches"
import { codedErrorResponseSchema, ErrorResponseSchema } from "../schemas/common"
import { handleRouteError } from "../utils/http"

const errors = {
  400: ErrorResponseSchema,
  403: ErrorResponseSchema,
  409: ErrorResponseSchema,
}

/** A machine's routes say why with a code: the CLI offers a takeover, or attaches again. */
const attachmentErrors = {
  ...errors,
  409: codedErrorResponseSchema(["branch.attached", "branch.attachment_ended", "branch.refused"]),
}

/**
 * The branches next to production. Each call says what is wanted; the branch worker does the
 * work. A branch's name is in the body or the query, since a git branch name holds slashes.
 */
export function registerHostedBranchRoutes(app: Elysia, host: SixbHostView) {
  return app
    .get(
      "/api/branches",
      async (context) => {
        try {
          const branches = await requireRequestSixb(context).branches.list()
          return {
            branches: branches.map(serializeBranch),
            unavailable: branchesUnavailable(host),
            sandboxUnavailable: branchSandboxUnavailable(host),
            now: new Date().toISOString(),
          }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        response: { 200: BranchListResponseSchema, ...errors },
        detail: {
          summary: "List the branches next to production",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "listBranches",
          security: accessTokenSecurityRequirement("listBranches"),
        },
      }
    )
    .post(
      "/api/branches",
      async (context) => {
        try {
          const branch = await requireRequestSixb(context).branches.create(context.body.name)

          context.set.status = 202
          return serializeBranch(branch)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 202: BranchSchema, ...errors },
        detail: {
          summary: "Create a branch of production's data for a git branch",
          description:
            "Production branches its data, as it is now, in its own providers: the branch reads `copying` until it is done. A branch that exists stays as it is, except one whose copy failed, which is copied again. Nothing runs it yet: start it, or run it on a computer with `sixb dev --branch`.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "createBranch",
          security: accessTokenSecurityRequirement("createBranch"),
        },
      }
    )
    .post(
      "/api/branches/start",
      async (context) => {
        try {
          const branch = await requireRequestSixb(context).branches.start(context.body.name)

          context.set.status = 202
          return serializeBranch(branch)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 202: BranchSchema, ...errors },
        detail: {
          summary: "Run a branch's code in its sandbox, from its pushed git branch",
          description:
            "The branch runs once its data is copied, and stops after 20 minutes nobody reaches it. A branch whose copy failed waits for a create or a refresh.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "startBranch",
          security: accessTokenSecurityRequirement("startBranch"),
        },
      }
    )
    .post(
      "/api/branches/refresh",
      async (context) => {
        try {
          const branch = await requireRequestSixb(context).branches.refresh(context.body.name)

          context.set.status = 202
          return serializeBranch(branch)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 202: BranchSchema, ...errors },
        detail: {
          summary: "Branch a branch's data again from production, discarding what it wrote",
          description:
            "A computer running the branch stops at its next renewal, and the copy waits for it. A sandbox running it starts again on the new copy.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "refreshBranch",
          security: accessTokenSecurityRequirement("refreshBranch"),
        },
      }
    )
    .post(
      "/api/branches/stop",
      async (context) => {
        try {
          const branch = await requireRequestSixb(context).branches.stop(context.body.name)

          context.set.status = 202
          return serializeBranch(branch)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 202: BranchSchema, ...errors },
        detail: {
          summary: "Stop a branch's sandbox; its data stays, and a computer running it goes on",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "stopBranch",
          security: accessTokenSecurityRequirement("stopBranch"),
        },
      }
    )
    .post(
      "/api/branches/sign-in",
      async (context) => {
        try {
          return await requireRequestSixb(context).branches.signIn(context.body.name)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 200: BranchSignInResponseSchema, ...attachmentErrors },
        detail: {
          summary: "Sign into a running branch: a one-time URL on the branch's own origin",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "signIntoBranch",
          security: accessTokenSecurityRequirement("signIntoBranch"),
        },
      }
    )
    .post(
      "/api/branches/cli-sign-in",
      async (context) => {
        try {
          const prepared = await requireRequestSixb(context).branches.signInCli(context.body.name)

          context.set.headers["cache-control"] = "no-store"
          return prepared
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: { 200: BranchCliSignInResponseSchema, ...attachmentErrors },
        detail: {
          summary: "Sign a program into a running branch: a one-time code for a branch CLI token",
          description:
            "The code is good once, within a minute: the program trades it on the branch's `origin`, `POST /api/branch-handover/token` with `{ code, clientName }`, for a bearer token of the branch's that lasts 4 hours at most. Refused with `branch.attached` while a computer runs the branch.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "signIntoBranchFromCli",
          security: accessTokenSecurityRequirement("signIntoBranchFromCli"),
        },
      }
    )
    .post(
      "/api/branches/attach",
      async (context) => {
        try {
          const { name, machine, takeOver } = context.body
          const result = await requireRequestSixb(context).branches.attach(name, {
            machine,
            ...(takeOver === undefined ? {} : { takeOver }),
          })

          if (result.status === "waiting") {
            context.set.status = 202
            return { ...result, branch: serializeBranch(result.branch) }
          }
          return { status: result.status, attachment: serializeAttachment(result.attachment) }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchAttachBodySchema,
        response: {
          200: BranchAttachedResponseSchema,
          202: BranchAttachWaitingResponseSchema,
          ...attachmentErrors,
        },
        detail: {
          summary: "Run a branch on your machine: a lease on it",
          description:
            "The branch must exist: create it first. While production copies its data, answers 202 with the branch: ask again after `retryAfterMs`, and stop once its data reads `failed`. Then takes a lease for this machine, which stops the branch's sandbox runtime while it lasts; renew it every `renewEveryMs`. The machine runs the branch with production's values, which it reads itself. Another machine's lease is refused with `branch.attached`, unless `takeOver`.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "attachBranch",
          security: accessTokenSecurityRequirement("attachBranch"),
        },
      }
    )
    .post(
      "/api/branches/attachments/renew",
      async (context) => {
        try {
          const { name, id, secret } = context.body
          const renewal = await requireRequestSixb(context).branches.renewAttachment(name, {
            id,
            secret,
          })
          return { ...renewal, expiresAt: renewal.expiresAt.toISOString() }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchAttachmentBodySchema,
        response: { 200: BranchAttachmentRenewedResponseSchema, ...attachmentErrors },
        detail: {
          summary: "Keep a machine's lease on a branch another minute",
          description:
            "Answers where the branch's remote stands too, and whether its sandbox runs it once the machine lets go: a push while the machine holds the branch reaches that sandbox's checkout, not the machine. Refused with `branch.attachment_ended` once the lease lapsed, was taken over, or the branch was refreshed or deleted, and with 403 once you may manage branches no more.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "renewBranchAttachment",
          security: accessTokenSecurityRequirement("renewBranchAttachment"),
        },
      }
    )
    .post(
      "/api/branches/attachments/release",
      async (context) => {
        try {
          const { name, id, secret } = context.body
          await requireRequestSixb(context).branches.releaseAttachment(name, { id, secret })
          return { released: true as const }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchAttachmentBodySchema,
        response: { 200: BranchAttachmentReleasedResponseSchema, ...errors },
        detail: {
          summary:
            "End a machine's lease on a branch: its sandbox, when started, runs its last push",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "releaseBranchAttachment",
          security: accessTokenSecurityRequirement("releaseBranchAttachment"),
        },
      }
    )
    .delete(
      "/api/branches",
      async (context) => {
        try {
          const branch = await requireRequestSixb(context).branches.delete(context.query.name)

          context.set.status = 202
          return serializeBranch(branch)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        query: BranchNameQuerySchema,
        response: { 202: BranchSchema, ...errors },
        detail: {
          summary: "Delete a branch: its sandbox and its data",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "deleteBranch",
          security: accessTokenSecurityRequirement("deleteBranch"),
        },
      }
    )
}

function serializeBranch(branch: BranchView) {
  return {
    ...branch,
    notices: branch.notices.map((notice) => ({ ...notice })),
    attachment: branch.attachment && serializeLease(branch.attachment),
    revokedAttachment: branch.revokedAttachment && serializeLease(branch.revokedAttachment),
    data:
      branch.data.state === "ready"
        ? { state: "ready" as const, takenAt: branch.data.takenAt.toISOString() }
        : branch.data,
    openedAt: branch.openedAt.toISOString(),
    lastSeenAt: branch.lastSeenAt.toISOString(),
  }
}

/** A machine's lease as a branch shows it, its dates as text. */
function serializeLease(lease: BranchAttachmentView) {
  return {
    ...lease,
    attachedAt: lease.attachedAt.toISOString(),
    expiresAt: lease.expiresAt.toISOString(),
  }
}

/** The lease, its dates as text. */
function serializeAttachment(attachment: BranchAttachment) {
  return {
    ...attachment,
    person: { ...attachment.person, groupIds: [...attachment.person.groupIds] },
    expiresAt: attachment.expiresAt.toISOString(),
    copy: { takenAt: attachment.copy.takenAt.toISOString() },
  }
}
