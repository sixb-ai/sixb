import { join, resolve } from "node:path"
import {
  AGENT_MEMORY_ENTRY,
  AGENT_MEMORY_MANIFEST,
  AGENT_MEMORY_STARTER,
  agentMemoryFileHash,
  type AgentMemoryManifest,
} from "@sixb/cli"
import { cliAssets } from "@sixb/cli/assets"
import type {
  AgentMemoryRepoView,
  AgentProjectFile,
  AgentSkillDefinition,
  Sandbox,
  SandboxFileRecord,
} from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { AGENT_RUNTIME_PROFILE } from "./agent-runtime/profile"
import type { PreparedAgentAttachmentContext } from "./attachments"
import { SEARCH_SCRIPT_SOURCE } from "./search-script"
import { TOOL_OUTPUTS_DIRECTORY } from "./tools/tool-outputs"

export interface AgentSandboxApiContext {
  readonly env: Readonly<Record<string, string>>
}

export interface PrepareAgentSandboxApiContextInput {
  readonly sandbox: Sandbox
  /** Where the run's files go: relative to the working directory, or absolute. */
  readonly contextDirectory: string
  /** The API origin; commands reach it at the sandbox's credentialed address for it. */
  readonly apiBaseUrl: string
  readonly projectId: string
  readonly actorId?: string
  readonly threadId?: string
  readonly runId: string
  /**
   * The requester's IANA time zone, else the project's: where `sixb` reads a date alone, such as
   * `sixb threads search --since 2026-11-20`, as the user's day.
   */
  readonly timeZone?: string
  readonly attachments?: PreparedAgentAttachmentContext
  readonly skills: readonly AgentSkillDefinition[]
  /** The run's ontology reference docs and scripts, by path relative to the ontology directory. */
  readonly ontologyFiles: readonly AgentProjectFile[]
  /** A conversation's memory repos, under `$SIXB_MEMORY_DIR/<repo>/`. */
  readonly memory?: readonly AgentMemoryRepoView[]
}

export async function prepareAgentSandboxApiContext(
  input: PrepareAgentSandboxApiContextInput
): Promise<AgentSandboxApiContext> {
  const contextDir = resolve(input.sandbox.workingDirectory, input.contextDirectory)
  const skillsDir = join(contextDir, "skills")
  const ontologyDir = join(contextDir, "ontology")
  const binDir = join(contextDir, "bin")
  const libDir = join(contextDir, "lib")
  const bashEnvPath = join(contextDir, "context", "bash-env")
  const runtimeProbePath = join(contextDir, "runtime", "read-probe.txt")
  const attachmentsManifestPath = join(contextDir, "context", "attachments.json")
  const attachmentsDir = join(contextDir, "attachments")
  const memoryDir = join(contextDir, "memory")
  const toolOutputsDir = join(contextDir, TOOL_OUTPUTS_DIRECTORY)
  // The run's commands reach the API through the sandbox's credentialed address, which adds the
  // run token on the way out: no command holds it.
  if (!input.sandbox.credentialedUrl) {
    throw createSixbError(
      "agent.execution_failed",
      `[SixbAgent] Sandbox provider "${input.sandbox.provider}" advertises request credentials but its sandbox has no credentialedUrl.`
    )
  }
  // apiBaseUrl arrives already normalized (see worker.ts), so it is used verbatim. No file or env
  // var of the run holds the token: the sandbox adds it to requests to apiBaseUrl.
  const apiBaseUrl = input.sandbox.credentialedUrl(input.apiBaseUrl)

  // Materialize skills, ontology docs and the CLI through the sandbox capability rather than the host
  // filesystem, so any provider (including non-host-path ones like smolvm) places the bytes in the
  // guest. Awaited before sandbox tools run, so the agent never sees an un-provisioned sandbox.
  await input.sandbox.writeFiles([
    ...input.skills.flatMap((skill) => installFiles(join(skillsDir, skill.name), skill.files)),
    ...installFiles(ontologyDir, input.ontologyFiles),
    { path: join(binDir, "sixb"), contents: cliAssets.launcher, mode: 0o755 },
    { path: join(libDir, "sixb.mjs"), contents: cliAssets.artifact, mode: 0o644 },
    // What `glob` and `grep` run.
    { path: join(libDir, "search.mjs"), contents: SEARCH_SCRIPT_SOURCE, mode: 0o644 },
    { path: runtimeProbePath, contents: "first\nsixb-runtime-probe\nthird\n", mode: 0o644 },
    // Bash reads this file in every non-interactive shell, nested ones included. Adding the CLI only
    // when PATH lacks it leaves a nested shell's PATH as its parent ordered it: `bun run <script>`
    // puts `node_modules/.bin` first, so a project's own `sixb` keeps running its scripts.
    {
      path: bashEnvPath,
      contents: [
        "# Installed by Sixb for every sandboxed bash command.",
        `if [ -n "\${SIXB_BIN_DIR:-}" ]; then`,
        '  case ":$PATH:" in',
        '    *":$SIXB_BIN_DIR:"*) ;;',
        '    *) export PATH="$SIXB_BIN_DIR:$PATH" ;;',
        "  esac",
        "fi",
        "export SIXB_BASH_ENV_READY=1",
        "",
      ].join("\n"),
    },
    {
      path: attachmentsManifestPath,
      contents: input.attachments?.manifestJson ?? emptyManifestJson(),
    },
    ...(input.memory
      ? memoryFiles(memoryDir, join(contextDir, AGENT_MEMORY_MANIFEST), input.memory)
      : []),
    ...(input.attachments?.sandboxFiles.map((file) => ({
      path: resolve(input.sandbox.workingDirectory, file.path),
      contents: file.bytes,
    })) ?? []),
  ])

  return {
    env: {
      SIXB_API_URL: apiBaseUrl,
      SIXB_CONTEXT_DIR: contextDir,
      SIXB_SKILLS_DIR: skillsDir,
      SIXB_ONTOLOGY_DIR: ontologyDir,
      SIXB_BIN_DIR: binDir,
      SIXB_AGENT_RUNTIME_PROFILE: AGENT_RUNTIME_PROFILE,
      SIXB_RUNTIME_PROBE_FILE: runtimeProbePath,
      BASH_ENV: bashEnvPath,
      SIXB_ATTACHMENTS: attachmentsManifestPath,
      SIXB_ATTACHMENT_DIR: attachmentsDir,
      SIXB_TOOL_OUTPUTS_DIR: toolOutputsDir,
      ...(input.memory ? { SIXB_MEMORY_DIR: memoryDir } : {}),
      SIXB_PROJECT_ID: input.projectId,
      ...(input.actorId === undefined ? {} : { SIXB_ACTOR_ID: input.actorId }),
      ...(input.threadId ? { SIXB_THREAD_ID: input.threadId } : {}),
      SIXB_RUN_ID: input.runId,
      ...(input.timeZone ? { SIXB_TIME_ZONE: input.timeZone } : {}),
    },
  }
}

/** Records that install project files under `dir`, ready to hand to {@link Sandbox.writeFiles}. */
function installFiles(dir: string, files: readonly AgentProjectFile[]): SandboxFileRecord[] {
  return files.map((file) => ({
    path: join(dir, file.path),
    contents: file.contents,
    ...(file.mode === undefined ? {} : { mode: file.mode }),
  }))
}

/**
 * Each repo's files, a starter MEMORY.md for a repo without one, and the manifest `sixb memory`
 * saves against. The starter is not in the manifest, so the first save stores it.
 */
function memoryFiles(
  dir: string,
  manifestPath: string,
  repos: readonly AgentMemoryRepoView[]
): SandboxFileRecord[] {
  const manifest: AgentMemoryManifest = {
    repos: Object.fromEntries(
      repos.map((repo) => [
        repo.repo,
        {
          revision: repo.revision,
          files: Object.fromEntries(
            repo.files.map((file) => [file.path, agentMemoryFileHash(file.contents)])
          ),
        },
      ])
    ),
  }
  return [
    ...repos.flatMap((repo) => [
      ...repo.files.map((file) => ({
        path: join(dir, repo.repo, ...file.path.split("/")),
        contents: file.contents,
      })),
      ...(repo.files.some((file) => file.path === AGENT_MEMORY_ENTRY)
        ? []
        : [{ path: join(dir, repo.repo, AGENT_MEMORY_ENTRY), contents: AGENT_MEMORY_STARTER }]),
    ]),
    { path: manifestPath, contents: `${JSON.stringify(manifest, null, 2)}\n` },
  ]
}

function emptyManifestJson(): string {
  return JSON.stringify({ attachments: [] }, null, 2)
}
