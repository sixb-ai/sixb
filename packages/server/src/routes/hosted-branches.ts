import type { BranchCopyOpened, BranchCopyView, BranchView, SixbHostView } from "@sixb/core"
import { branchesUnavailable, branchSandboxUnavailable } from "@sixb/core/internal/branches"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  BranchCliSignInResponseSchema,
  BranchCopyClosedResponseSchema,
  BranchCopyCreateBodySchema,
  BranchCopyDeletedResponseSchema,
  BranchCopyKeptOpenResponseSchema,
  BranchCopyOpenBodySchema,
  BranchCopyOpenResponseSchema,
  BranchCopyQuerySchema,
  BranchCopyRuntimeBodySchema,
  BranchCopySchema,
  BranchCopyWaitingResponseSchema,
  BranchListResponseSchema,
  BranchNameBodySchema,
  BranchNameQuerySchema,
  BranchPreviewClosedResponseSchema,
  BranchPreviewDeployedBodySchema,
  BranchPreviewOpenResponseSchema,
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

/** A runtime's routes say why with a code: the CLI stops, or opens its copy again. */
const copyErrors = {
  ...errors,
  409: codedErrorResponseSchema(["branch.copy_open", "branch.copy_closed", "branch.refused"]),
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
          summary: "Create a git branch's preview, on its own copy of production",
          description:
            "Production copies its data, as it is now, in its own providers: the preview's copy reads `copying` until it is done. A preview that exists stays as it is, except one whose copy failed, which is copied again. Nothing runs yet: start it.",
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
          summary: "Run a branch's preview in its sandbox, from its pushed git branch",
          description:
            "It runs once its copy of production is made, which this asks for when there is none or it failed, and stops after 20 minutes nobody reaches it.",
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
          summary: "Copy production again for a branch's preview, discarding what it wrote",
          description:
            "A running preview starts again on the new copy. The copies people run on their computers stay as they are.",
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
          summary: "Stop a branch's preview, which keeps its data",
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
        response: { 200: BranchCliSignInResponseSchema, ...errors },
        detail: {
          summary: "Sign a program into a running branch: a one-time code for a branch CLI token",
          description:
            "The code is good once, within a minute: the program trades it on the branch's `origin`, `POST /api/branch-handover/token` with `{ code, clientName }`, for a bearer token of the branch's that lasts 4 hours at most.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "signIntoBranchFromCli",
          security: accessTokenSecurityRequirement("signIntoBranchFromCli"),
        },
      }
    )
    .post(
      "/api/branches/copies",
      async (context) => {
        try {
          const { name, refresh = false } = context.body
          const copy = await requireRequestSixb(context).branches.copies.create(name, { refresh })

          context.set.status = 202
          return serializeCopy(copy)
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchCopyCreateBodySchema,
        response: { 202: BranchCopySchema, ...copyErrors },
        detail: {
          summary: "Ask for your own copy of production on a branch",
          description:
            "You have one per branch, which nobody else's runtime reaches; an agent's is its conversation's. One you have stays as it is, except one that failed, which is copied again. `refresh` takes a new one, refused with `branch.copy_open` while a runtime is on it.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "createBranchCopy",
          security: accessTokenSecurityRequirement("createBranchCopy"),
        },
      }
    )
    .post(
      "/api/branches/copies/open",
      async (context) => {
        try {
          const { name, machine } = context.body
          const { copies } = requireRequestSixb(context).branches
          const result = await copies.open(name, { machine })

          if (result.status === "waiting") {
            context.set.status = 202
            return { ...result, copy: serializeCopy(result.copy) }
          }
          // It holds the copy's password.
          context.set.headers["cache-control"] = "no-store"
          return { status: result.status, opened: serializeOpened(result.opened) }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchCopyOpenBodySchema,
        response: {
          200: BranchCopyOpenResponseSchema,
          202: BranchCopyWaitingResponseSchema,
          ...copyErrors,
        },
        detail: {
          summary: "Open your copy of production for a runtime on your machine",
          description:
            "Create the copy first. While production makes it, answers 202 with the copy: ask again after `retryAfterMs`, and stop once its data reads `failed`. The runtime then says it is still there every `keepOpenEveryMs`: production takes it for gone after a minute without a word. A copy a runtime of another machine is on is refused with `branch.copy_open`.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "openBranchCopy",
          security: accessTokenSecurityRequirement("openBranchCopy"),
        },
      }
    )
    .post(
      "/api/branches/copies/keep-open",
      async (context) => {
        try {
          await requireRequestSixb(context).branches.copies.keepOpen(context.body)
          return { open: true as const }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchCopyRuntimeBodySchema,
        response: { 200: BranchCopyKeptOpenResponseSchema, ...copyErrors },
        detail: {
          summary: "Say a runtime is still on its copy of production",
          description:
            "Refused with `branch.copy_closed` once the copy was refreshed, deleted or opened again elsewhere, and with 403 once you may manage branches no more: the runtime then stops.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "keepBranchCopyOpen",
          security: accessTokenSecurityRequirement("keepBranchCopyOpen"),
        },
      }
    )
    .post(
      "/api/branches/copies/close",
      async (context) => {
        try {
          await requireRequestSixb(context).branches.copies.close(context.body)
          return { closed: true as const }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchCopyRuntimeBodySchema,
        response: { 200: BranchCopyClosedResponseSchema, ...errors },
        detail: {
          summary: "Say a runtime left its copy of production, which keeps its data",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "closeBranchCopy",
          security: accessTokenSecurityRequirement("closeBranchCopy"),
        },
      }
    )
    .delete(
      "/api/branches/copies",
      async (context) => {
        try {
          await requireRequestSixb(context).branches.copies.delete(context.query.copy)

          context.set.status = 202
          return { deleted: true as const }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        query: BranchCopyQuerySchema,
        response: { 202: BranchCopyDeletedResponseSchema, ...errors },
        detail: {
          summary: "Delete someone's copy of production on a branch",
          description:
            "A runtime on it stops within a minute, then production drops it. The preview's copy goes with its branch.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "deleteBranchCopy",
          security: accessTokenSecurityRequirement("deleteBranchCopy"),
        },
      }
    )
    .post(
      "/api/branches/previews/open",
      async (context) => {
        try {
          const result = await requireRequestSixb(context).branches.previews.open(context.body.name)
          if (result.status === "waiting") {
            context.set.status = 202
            return { ...result, copy: serializeCopy(result.copy) }
          }

          // It carries the copy's login and the preview's key.
          context.set.headers["cache-control"] = "no-store"
          return {
            status: result.status,
            opened: { ...result.opened, takenAt: result.opened.takenAt.toISOString() },
          }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchNameBodySchema,
        response: {
          200: BranchPreviewOpenResponseSchema,
          202: BranchCopyWaitingResponseSchema,
          ...errors,
        },
        detail: {
          summary: "Open a preview's copy of production, to deploy the preview on it",
          description:
            "What `sixb deploy --preview` runs the branch's code with. While production makes the copy, it answers 202 with how long to wait.",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "openBranchPreview",
          security: accessTokenSecurityRequirement("openBranchPreview"),
        },
      }
    )
    .post(
      "/api/branches/previews/deployed",
      async (context) => {
        try {
          const { name, commit } = context.body
          const { previews } = requireRequestSixb(context).branches
          return serializeBranch(await previews.deployed(name, { commit }))
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        body: BranchPreviewDeployedBodySchema,
        response: { 200: BranchSchema, ...errors },
        detail: {
          summary: "Say a preview is deployed: production signs people into it from then on",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "reportBranchPreviewDeployed",
          security: accessTokenSecurityRequirement("reportBranchPreviewDeployed"),
        },
      }
    )
    .delete(
      "/api/branches/previews",
      async (context) => {
        try {
          await requireRequestSixb(context).branches.previews.close(context.query.name)

          context.set.status = 202
          return { closed: true as const }
        } catch (error) {
          return handleRouteError(error, context.set)
        }
      },
      {
        query: BranchNameQuerySchema,
        response: { 202: BranchPreviewClosedResponseSchema, ...errors },
        detail: {
          summary: "Drop the copy of a preview that was taken down",
          tags: [OPENAPI_TAGS.branches.name],
          operationId: "closeBranchPreview",
          security: accessTokenSecurityRequirement("closeBranchPreview"),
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
          summary: "Delete a branch: its sandbox, and all of its copies of production",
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
    deployment: branch.deployment && {
      ...branch.deployment,
      deployedAt: branch.deployment.deployedAt.toISOString(),
    },
    copies: branch.copies.map(serializeCopy),
    openedAt: branch.openedAt.toISOString(),
    lastSeenAt: branch.lastSeenAt.toISOString(),
  }
}

function serializeCopy(copy: BranchCopyView) {
  const { data, runtime } = copy
  return {
    ...copy,
    data: serializeCopyData(data),
    runtime: runtime && { ...runtime, openedAt: runtime.openedAt.toISOString() },
    createdAt: copy.createdAt.toISOString(),
    lastUsedAt: copy.lastUsedAt.toISOString(),
  }
}

function serializeCopyData(data: BranchCopyView["data"]) {
  switch (data.state) {
    case "copying":
      return { state: data.state, startedAt: data.startedAt?.toISOString() ?? null }
    case "ready":
      return { state: data.state, takenAt: data.takenAt.toISOString() }
    default:
      return data
  }
}

function serializeOpened(opened: BranchCopyOpened) {
  return {
    ...opened,
    takenAt: opened.takenAt.toISOString(),
    person: { ...opened.person, groupIds: [...opened.person.groupIds] },
  }
}
