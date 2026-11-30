import type { SixbHostView } from "@sixb/core"
import { authorizeBranchCredential, branchCredentialSlice } from "@sixb/core/internal/branches"
import { dropLakeSlice, issueLakeSliceToken } from "@sixb/core/internal/lake-slices"
import type { Elysia } from "elysia"
import { requireRequestSixb } from "../auth/scope"

interface BranchRouteContext {
  readonly request: Request
  readonly body?: unknown
  readonly set: { status?: number | string }
}

/**
 * What a branch asks production for, with the credential its copy gave it, which nothing else
 * takes: it renews its lake token and deletes its slice. No client builds these routes.
 */
export function registerBranchRoutes(app: Elysia, host: SixbHostView) {
  return app
    .post("/api/branches/lake-token", (context) => lakeTokenResponse(host, context), {
      detail: { hide: true },
    })
    .delete("/api/branches/slices/:sliceId", (context) => dropSliceResponse(host, context), {
      detail: { hide: true },
    })
}

/** The slice of the branch credential a request carries, or null: these routes take no other. */
async function credentialSlice(host: SixbHostView, request: Request) {
  return (await authorizeBranchCredential(host, bearerOf(request)))?.slice ?? null
}

function bearerOf(request: Request): string {
  const authorization = request.headers.get("authorization") ?? ""
  return authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : ""
}

async function lakeTokenResponse(host: SixbHostView, context: BranchRouteContext) {
  const slice = await credentialSlice(host, context.request)
  const sliceId = fieldsOf(context.body).sliceId
  if (!slice || sliceId !== slice.id) {
    context.set.status = 404
    return { error: "[SixbServer] This branch has no such lake slice. Take a new copy." }
  }

  try {
    const { token, expiresAt } = await issueLakeSliceToken(host, requireRequestSixb(context), {
      sliceId,
    })
    return { token, expiresAt: expiresAt.toISOString() }
  } catch (error) {
    // The person no longer reads a version of the slice in full: they take a new copy.
    context.set.status = 403
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Releasing reads nothing: the slice's credential may, whatever its person may still read. */
async function dropSliceResponse(
  host: SixbHostView,
  context: BranchRouteContext & { readonly params: { readonly sliceId: string } }
) {
  const slice = await branchCredentialSlice(host, bearerOf(context.request))
  if (!slice || slice.id !== context.params.sliceId) {
    context.set.status = 404
    return { error: "[SixbServer] This branch has no such lake slice." }
  }

  await dropLakeSlice(host, slice.id)
  context.set.status = 204
  return null
}

function fieldsOf(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
}
