import { posix } from "node:path"
import type { Sandbox } from "@sixb/core"
import { SANDBOX_CONTEXT_DIRECTORY } from "@sixb/core/internal/agents"

/** The sandbox plus its run-scoped environment, resolved lazily when first needed. */
export interface AgentSandboxHandle {
  readonly sandbox: Sandbox
  /**
   * Where the run's files are installed: skills, ontology docs, memory, attachments,
   * children's files and the agent's `sixb`. As the agent names it: relative to the working
   * directory, or absolute.
   */
  readonly contextDirectory: string
  readonly env?: Readonly<Record<string, string>>
}

/** A path in the run's context directory, absolute in the sandbox. */
export function contextPath(handle: AgentSandboxHandle, ...segments: string[]): string {
  return posix.resolve(handle.sandbox.workingDirectory, handle.contextDirectory, ...segments)
}

/**
 * A path as the agent gave it, where it leads in this sandbox. On a computer the run's files lie
 * outside the user's folder, but skills, instructions and earlier cloud turns name them as a cloud
 * sandbox does, in the working directory: `.sixb/agent/…` leads to them there too.
 */
export function agentPath(handle: AgentSandboxHandle, path: string): string {
  const root = posix.resolve(handle.sandbox.workingDirectory)
  if (`${contextPath(handle)}/`.startsWith(`${root}/`)) return path

  const relative = posix.normalize(path)
  if (
    relative !== SANDBOX_CONTEXT_DIRECTORY &&
    !relative.startsWith(`${SANDBOX_CONTEXT_DIRECTORY}/`)
  ) {
    return path
  }
  return contextPath(handle, posix.relative(SANDBOX_CONTEXT_DIRECTORY, relative))
}
