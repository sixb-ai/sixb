import type { Session } from "@vercel/sandbox"
import type { VercelRunCommandParams, VercelSandboxClient } from "./vercel-sandbox"

/**
 * When a session ends unless it is extended. It counts from the session's creation, a little
 * before it started running, so an extension comes early rather than late.
 */
export function sessionExpiry(session: {
  readonly createdAt?: Date
  readonly timeout?: number
}): Date | undefined {
  if (session.createdAt === undefined || session.timeout === undefined) return undefined
  return new Date(session.createdAt.getTime() + session.timeout)
}

/**
 * The session's `runCommand` as {@link VercelSandboxClient} calls it: detached, it answers once
 * the command starts; otherwise in one request that streams the command's output to its end.
 */
export function sessionRunCommand(
  session: Pick<Session, "runCommand">
): VercelSandboxClient["runCommand"] {
  return ((params: VercelRunCommandParams) =>
    session.runCommand({
      ...params,
      args: [...(params.args ?? [])],
    })) as VercelSandboxClient["runCommand"]
}
