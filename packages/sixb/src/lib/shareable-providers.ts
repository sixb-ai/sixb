import { SixbCliError } from "./errors"
import type { LoadedSixbHost } from "./loadSixb"
import { type ProductionRole, productionRoleFacts } from "./production-roles"

/**
 * The provider slots that can hold state no other process sees.
 *
 * Each declares its own scope. Work waits in storage's rows, so a role on an in-memory storage
 * claims only what it wrote itself. A file-backed storage declares none, because whether a
 * directory is a shared mount is not something the runtime can know, and a guess would either
 * block a single-node deployment or give false confidence about a multi-replica one.
 */
const SLOTS = [
  {
    name: "storage",
    isProcessLocal: (sixb: LoadedSixbHost) => sixb.storage.scope === "process",
    configured: (sixb: LoadedSixbHost) => providerName(sixb.storage),
    replacements: "@sixb/pg",
  },
  {
    name: "broker",
    isProcessLocal: (sixb: LoadedSixbHost) => sixb.broker.scope === "process",
    configured: (sixb: LoadedSixbHost) => providerName(sixb.broker),
    replacements: "@sixb/broker-redis or @sixb/broker-nats",
  },
] as const

export interface ProcessLocalProvider {
  /** The config slot: `storage` or `broker`. */
  readonly slot: string
  /** The configured class, so an operator can find it in `sixb.config.ts`. */
  readonly configured: string
  readonly replacements: string
}

/** The same detection as {@link assertShareableProviders}, without the refusal. */
export function findProcessLocalProviders(sixb: LoadedSixbHost): readonly ProcessLocalProvider[] {
  return SLOTS.filter((slot) => slot.isProcessLocal(sixb)).map((slot) => ({
    slot: slot.name,
    configured: slot.configured(sixb),
    replacements: slot.replacements,
  }))
}

/**
 * Refuses to start a production role whose storage or broker cannot cross a process boundary.
 *
 * Deployed unchanged, the scaffolded in-memory providers give each role a private copy: the
 * orchestrator queues runs, the worker claims from an empty table, and nothing reports a problem.
 * Throws rather than warns, because an inert deployment is indistinguishable from an idle one.
 */
export function assertShareableProviders(sixb: LoadedSixbHost, role: ProductionRole): void {
  if (!productionRoleFacts(role).onEventPlane) return

  const command = role === "worker" ? "sixb worker" : `sixb serve ${role}`
  for (const offender of findProcessLocalProviders(sixb)) {
    throw new SixbCliError(
      `[SixbCLI] \`${command}\` requires a ${offender.slot} provider that can be shared ` +
        `across processes, but this project configures ${offender.configured}, which only works ` +
        `inside one process. Work and events written here would be invisible to every other role.`,
      {
        remediation: `Use ${offender.replacements}, or keep the in-memory provider for \`sixb dev\` only.`,
      }
    )
  }
}

/** `?.constructor`: the contracts are structural, so a prototype-less object satisfies them. */
function providerName(provider: object): string {
  return provider.constructor?.name ?? "a process-local provider"
}
