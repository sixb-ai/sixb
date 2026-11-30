export { runApiCommand } from "./cli"
export type { CliAssets } from "./cli-assets"
export { loadCliAssets } from "./cli-assets"
export { renderHelp, renderInstanceHelp } from "./commands/metadata"
export type { StatusReport } from "./commands/status"
export type { AgentMemoryManifest, AgentMemoryRepo } from "./memory"
export {
  AGENT_MEMORY_ENTRY,
  AGENT_MEMORY_MANIFEST,
  AGENT_MEMORY_STARTER,
  agentMemoryFileHash,
} from "./memory"
export { CliError, EXIT_API, INSTANCE_CLI_VERSION, reportError, writeJson } from "./output"
export {
  type ProfileStoreOptions,
  ProfileUnansweredError,
  profileSessionStore,
  type ResolvedProfile,
  type ResolveProfileInput,
  readConfig,
  resolveConfigPath,
  resolveProfile,
  type SixbConfigFile,
  type SixbProfile,
  updateConfig,
} from "./profiles"
export type { ApiConnection, RunInstanceCliInput } from "./run"
export { runInstanceCli } from "./run"
export { normalizeApiUrl, type SixbSessionStore, type SixbSessionTokens } from "./session"
