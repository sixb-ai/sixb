import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import type { ProductionRole } from "./production-roles"
import type { WorkerType } from "./worker-registry"

const STORAGE_REPLACEMENT = "@sixb/pg"
const BROKER_REPLACEMENTS =
  "PostgresBroker from @sixb/pg, or to @sixb/broker-redis or @sixb/broker-nats"

/**
 * Whether storage holds its rows in this process, where no other role sees them.
 *
 * A file-backed storage declares no scope, because whether a directory is a shared mount is not
 * something the runtime can know, and a guess would either block a single-node deployment or give
 * false confidence about a multi-replica one.
 */
function isStorageProcessLocal(sixb: LoadedSixbHost): boolean {
  return sixb.storage.scope === "process"
}

/** A broker that reaches this process alone: nothing is lost with it, some of it shows later. */
export function isBrokerProcessLocal(sixb: LoadedSixbHost): boolean {
  return sixb.broker.scope === "process"
}

/**
 * Refuses to start a production role whose storage cannot cross a process boundary.
 *
 * Deployed unchanged, in-memory storage gives each role a private copy: the orchestrator queues
 * runs, the worker claims from an empty table, and nothing reports a problem. Throws rather than
 * warns, because an inert deployment is indistinguishable from an idle one.
 */
export function assertShareableStorage(sixb: LoadedSixbHost, role: ProductionRole): void {
  if (!isStorageProcessLocal(sixb)) return

  throw new SixbCliError(
    `[SixbCLI] \`sixb serve ${role}\` requires a storage provider that can be shared across ` +
      `processes, but this project configures ${providerName(sixb.storage)}, which only works ` +
      `inside one process. Work and events written here would be invisible to every other role.`,
    {
      remediation: `Use ${STORAGE_REPLACEMENT}, or keep the in-memory provider for \`sixb dev\` only.`,
    }
  )
}

/** What `sixb check` says of the providers no other process reaches. */
export function processLocalWarnings(sixb: LoadedSixbHost): readonly string[] {
  if (!isStorageProcessLocal(sixb)) return []

  return [
    `storage is ${providerName(sixb.storage)}, which only works inside one process. ` +
      `\`sixb dev\` is fine; production roles will refuse to start. Use ${STORAGE_REPLACEMENT}.`,
  ]
}

/** What a worker that runs apart from the app cannot show there without a shared broker. */
export function separateBrokerWarnings(
  sixb: LoadedSixbHost,
  workerTypes: readonly WorkerType[]
): readonly string[] {
  if (!isBrokerProcessLocal(sixb) || !workerTypes.includes("agent")) return []

  return [
    "This project has no broker that its processes share. Agent replies from this worker show in " +
      "the app once they end, not word by word. To show them as they are written, set `broker` to " +
      `${BROKER_REPLACEMENTS}.`,
  ]
}

/** `?.constructor`: the contracts are structural, so a prototype-less object satisfies them. */
function providerName(provider: object): string {
  return provider.constructor?.name ?? "a process-local provider"
}
