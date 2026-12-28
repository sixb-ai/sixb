import type { SixbHostView } from "@sixb/core"
import { AVATAR_ROUTE_PREFIX } from "@sixb/core/internal/auth"
import type { Elysia } from "elysia"
import { createFileContentResponse } from "../files/content"

interface AvatarContext {
  readonly params: { readonly userId: string; readonly file: string }
  readonly request: Request
  readonly set: { status?: number | string }
}

/**
 * Serves the pictures people upload. Public, like the ones identity providers host: an `<img>`
 * cannot send a token, and a message sent elsewhere may show one. The URL names the picture by its
 * SHA-256, so only someone who was shown the picture knows it, and it stops working once the
 * member replaces or removes the picture.
 *
 * Hidden from OpenAPI like file downloads: clients read these URLs, they never build them.
 */
export function registerAvatarRoutes(app: Elysia, host: SixbHostView) {
  const path = `${AVATAR_ROUTE_PREFIX}:userId/:file`
  return app
    .get(path, (context) => avatarResponse(host, context), { detail: { hide: true } })
    .head(path, (context) => avatarResponse(host, context, { head: true }), {
      detail: { hide: true },
    })
}

async function avatarResponse(
  host: SixbHostView,
  { params, request, set }: AvatarContext,
  options: { readonly head?: boolean } = {}
): Promise<Response | { readonly error: string }> {
  const fileRef = await host.auth.getUploadedAvatar(params.userId, params.file)
  const response =
    fileRef &&
    (await createFileContentResponse({
      blobStorage: host.blobStorage,
      fileRef,
      head: options.head,
      request,
    }))
  if (!response) {
    set.status = 404
    return { error: "Picture not found" }
  }

  // A URL only ever shows one picture, so a page need not ask again. For a day, and in the browser
  // alone: past that, a picture its owner removed is gone.
  response.headers.set("cache-control", "private, max-age=86400, immutable")
  return response
}
