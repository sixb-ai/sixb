import type { BranchView, SixbHostView } from "@sixb/core"
import { branchesUnavailable } from "@sixb/core/internal/branches"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  BranchListResponseSchema,
  BranchNameBodySchema,
  BranchNameQuerySchema,
  BranchSchema,
  BranchSignInResponseSchema,
} from "../schemas/branches"
import { ErrorResponseSchema } from "../schemas/common"
import { handleRouteError } from "../utils/http"

const errors = {
  400: ErrorResponseSchema,
  403: ErrorResponseSchema,
  409: ErrorResponseSchema,
}

/**
 * The branches that run next to production. Each call says what is wanted; the branch worker does
 * the work. A branch's name is in the body or the query, since a git branch name holds slashes.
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
            now: new Date().toISOString(),
          }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        response: { 200: BranchListResponseSchema, ...errors },
        detail: {
          summary: "List the branches that run next to production",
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
          summary: "Start a git branch next to production, branching its data when it has none yet",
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
          summary: "Branch a branch again from production, discarding what it wrote",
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
          summary: "Stop a branch's runtime; its copy stays",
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
        response: { 200: BranchSignInResponseSchema, ...errors },
        detail: {
          summary: "Sign into a running branch: a one-time URL on the branch's own origin",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "signIntoBranch",
          security: accessTokenSecurityRequirement("signIntoBranch"),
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
    data: branch.data && { takenAt: branch.data.takenAt.toISOString() },
    refreshRequestedAt: branch.refreshRequestedAt?.toISOString() ?? null,
    openedAt: branch.openedAt.toISOString(),
    lastSeenAt: branch.lastSeenAt.toISOString(),
  }
}
