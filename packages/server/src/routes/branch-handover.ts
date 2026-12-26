import { timingSafeEqual } from "node:crypto"
import type { SixbHostView } from "@sixb/core"
import { getRequestClientAddress } from "@sixb/core/internal/auth"
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  BRANCH_HANDOVER_TOKEN_PATH,
  BRANCH_KEY_HEADER,
  BranchHandover,
  branchRuntimeOf,
} from "@sixb/core/internal/branches"
import type { Elysia } from "elysia"
import { z } from "zod"
import {
  branchSignInPageResponse,
  htmlMessageResponse,
  sessionCallbackCompletionResponse,
} from "./auth"

const TokenRequestSchema = z.object({
  code: z.string().min(1),
  /** How the person's sessions list names it: "sixb use on ada-mbp". */
  clientName: z.string().trim().min(1).max(200),
})

const PersonSchema = z.object({
  id: z.string().min(1),
  email: z.string().min(3),
  displayName: z.string().nullable(),
  groupIds: z.array(z.string()),
})

/**
 * A branch: how a person gets in. Whoever started it, with the branch's key, asks for a code for a
 * person it lets in (production for a branch it runs, `sixb dev --branch` for the developer
 * running it on their computer); that person's browser trades the code, on the
 * branch's own origin, for a session of the branch's, or their CLI for a branch CLI token, a
 * bearer session of the same length. The browser's link opens a page that posts the code: a GET
 * spends nothing. Nothing else signs anyone in here: the project's strategy is replaced by one
 * that signs nobody in (`branchHandoverAuth`). `packages/core/src/branches/handover.ts` holds the
 * codes.
 */
export function registerBranchHandoverRoutes(
  app: Elysia,
  host: SixbHostView,
  options: {
    readonly key: string
    readonly apiOrigin: (request: Request) => string
    /** Where a browser goes once signed in: the branch's app. Its API's own root without one. */
    readonly appOrigin: string | null
  }
) {
  const handover = new BranchHandover(host)
  // A branch `sixb dev --branch` runs answers no origin of its own: its supervisor signs people in.
  const anotherLink = branchRuntimeOf(host)?.origin
    ? "Open the branch again from production."
    : `Run \`sixb preview ${host.branch?.name} --local\` in the project for another.`
  const usedLink = () =>
    htmlMessageResponse(
      `This link was used already, or it expired. ${anotherLink}`,
      400,
      "You can't sign in"
    )
  const key = Buffer.from(options.key)
  const fromProduction = (request: Request) => {
    const given = Buffer.from(request.headers.get(BRANCH_KEY_HEADER) ?? "")
    return given.length === key.length && timingSafeEqual(given, key)
  }

  return app
    .post(
      BRANCH_HANDOVER_PREPARE_PATH,
      async ({ request, body, set }) => {
        if (!fromProduction(request)) {
          set.status = 401
          return { error: "Only production prepares a session here." }
        }

        const person = PersonSchema.safeParse(body)
        if (!person.success) {
          set.status = 400
          return { error: "A handover names the person: id, email, displayName and groupIds." }
        }

        try {
          const prepared = await handover.prepare(person.data)
          return { code: prepared.code, expiresAt: prepared.expiresAt.toISOString() }
        } catch (error) {
          set.status = 403
          return { error: error instanceof Error ? error.message : String(error) }
        }
      },
      { detail: { hide: true } }
    )
    .get(
      BRANCH_HANDOVER_SIGN_IN_PATH,
      ({ request }) => {
        const code = new URL(request.url).searchParams.get("code") ?? ""
        if (!code) return usedLink()

        return branchSignInPageResponse({ action: BRANCH_HANDOVER_SIGN_IN_PATH, code })
      },
      { detail: { hide: true } }
    )
    .post(
      BRANCH_HANDOVER_SIGN_IN_PATH,
      async ({ request, body }) => {
        const code = body.code?.trim() ?? ""
        const session = await handover.exchange(code, {
          userAgent: request.headers.get("user-agent")?.trim() || undefined,
          ipAddress: getRequestClientAddress(request),
        })
        if (!session) return usedLink()

        return sessionCallbackCompletionResponse({
          host,
          request,
          apiOrigin: options.apiOrigin(request),
          sessionCredential: session.credential,
          expiresAt: session.expiresAt,
          returnTo: options.appOrigin ? `${options.appOrigin}/` : "/",
        })
      },
      {
        body: z.object({ code: z.string().max(200).optional() }),
        parse: "urlencoded",
        detail: { hide: true },
      }
    )
    .post(
      BRANCH_HANDOVER_TOKEN_PATH,
      async ({ request, body, set }) => {
        const input = TokenRequestSchema.safeParse(body)
        if (!input.success) {
          set.status = 400
          return { error: "A token request names its code and its clientName." }
        }

        const token = await handover.exchangeForToken(input.data.code, {
          clientName: input.data.clientName,
          userAgent: request.headers.get("user-agent")?.trim() || undefined,
          ipAddress: getRequestClientAddress(request),
        })
        if (!token) {
          set.status = 400
          return { error: "This code was used already, or it expired. Ask production for another." }
        }

        set.headers["cache-control"] = "no-store"
        return { token: token.token, expiresAt: token.expiresAt.toISOString() }
      },
      { detail: { hide: true } }
    )
}
