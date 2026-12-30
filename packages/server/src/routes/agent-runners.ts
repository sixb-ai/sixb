import { principalsEqual, type SixbHostView, SYSTEM_PRINCIPAL } from "@sixb/core"
import {
  AgentRunRefusedError,
  type AgentRunSessionHost,
  agentRunSessionHost,
  claimAgentRunForRunner,
  encodeWireError,
  encodeWireValue,
  isAgentRunnerToken,
  serveAgentRunSession,
} from "@sixb/core/internal/agents"
import type { Elysia } from "elysia"
import { requestActor, requireRequestSixb } from "../auth/scope"
import { liftRequestBodyCap } from "../utils/request-body"
import { computerClaiming } from "./agent-computers"

// A runner outside the worker, such as one on a person's computer, runs a turn through the API:
// it claims the turn as the person who asked for it, then reaches the turn's session with the
// runner token the claim returns (see serveAgentRunSession). Neither route is part of the public
// API.

/** The part of Bun's server a session request needs: its per-request idle timeout. */
export interface RunnerSessionServer {
  timeout(request: Request, seconds: number): void
}

/**
 * Answer a runner's session request before the API parses it: its runner token speaks only for its
 * run's session, and any other route refuses it. Null for any other request.
 */
export function agentRunSessionHandler(
  host: SixbHostView
): (request: Request, server?: RunnerSessionServer | null) => Promise<Response | null> {
  let sessions: AgentRunSessionHost | null | undefined
  return async (request, server) => {
    sessions ??= agentRunSessionHost(host)
    const served = sessions
      ? await serveAgentRunSession(sessions, request, {
          admitted: () => {
            // The session reads its runner's body within its own limit, past the server's cap.
            liftRequestBodyCap(request)
            // A model call streams nothing while the model thinks, which on a long conversation
            // outlasts Bun's 10-second idle timeout: Bun would close the socket mid-stream and the
            // runner would read ECONNRESET. A worker calls its model in process and never meets it.
            server?.timeout(request, 0)
          },
        })
      : null
    if (served) return served

    // It carries the runner's authority over its run, not anyone's over the project.
    const token = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1]
    if (token === undefined || !isAgentRunnerToken(token)) return null
    const { pathname } = new URL(request.url)
    return Response.json(
      {
        error: `[SixbServer] A runner token cannot call ${request.method} ${pathname}: it reaches only its run's session.`,
      },
      { status: 403 }
    )
  }
}

export function registerAgentRunnerRoutes(app: Elysia, host: SixbHostView) {
  return app.post(
    "/api/agent-runs/:runId/claim",
    async (context) => {
      const sessions = agentRunSessionHost(host)
      if (!sessions) return answer({ error: notAvailable() }, 501)
      try {
        const sixb = requireRequestSixb(context)
        const runId = (context.params as { readonly runId: string }).runId
        // Elysia parsed it already: a lease is a plain string, nothing the wire tags.
        const { leaseExpiresAt, claimId } = (context.body ?? {}) as {
          readonly leaseExpiresAt?: string
          readonly claimId?: unknown
        }
        if (typeof leaseExpiresAt !== "string") {
          return answer(
            { error: { kind: "Error", message: "[SixbServer] A claim names its lease." } },
            400
          )
        }
        // As its reader: a run the caller cannot read is none of theirs.
        const visible = await sixb.agent.runs.getById(runId)
        const run = visible
          ? await sessions.storage.agents.runs.getById({ projectId: host.id, id: runId })
          : null
        const execution =
          run &&
          (await sessions.storage.executions.getById({ projectId: host.id, id: run.executionId }))
        // With sign-in off, no one asked for a turn: the system did, as such a request acts.
        if (
          run?.kind !== "conversation" ||
          !execution ||
          !principalsEqual(execution.requestedBy ?? SYSTEM_PRINCIPAL, requestActor(sixb))
        ) {
          return answer(
            {
              error: {
                kind: "AgentRunRefusedError",
                message: `[SixbServer] Only the person who asked for agent run '${runId}' runs it.`,
              },
            },
            403
          )
        }
        // A cloud turn is the agent worker's: a runner here would race it, and skip the sandbox
        // the thread chose.
        if (run.spec?.runsOn !== "computer") {
          return answer(
            {
              error: {
                kind: "AgentRunRefusedError",
                message: `[SixbServer] Agent run '${runId}' runs in the cloud: only a computer's turns are claimed here.`,
              },
            },
            403
          )
        }
        const claimed = await computerClaiming(sessions, run, context.body)
        if ("refused" in claimed)
          return answer({ error: claimed.refused.error }, claimed.refused.status)
        return answer({
          result: await claimAgentRunForRunner(sessions, {
            run,
            leaseExpiresAt,
            ...(typeof claimId === "string" ? { claimId } : {}),
            onComputer: claimed.computer,
          }),
        })
      } catch (error) {
        // A turn whose runner stopped ends interrupted rather than being claimed again.
        return answer(
          { error: encodeWireError(error) },
          error instanceof AgentRunRefusedError ? 409 : 400
        )
      }
    },
    { detail: { hide: true } }
  )
}

function notAvailable() {
  return {
    kind: "Error",
    message: "[SixbServer] Agent runs are not available: this runtime stores none.",
  }
}

function answer(body: unknown, status = 200): Response {
  return new Response(encodeWireValue(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}
