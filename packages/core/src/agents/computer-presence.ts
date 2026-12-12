import type { Broker } from "../broker"
import type {
  AgentComputerSessionRecord,
  AgentStorage,
  AgentThreadComputer,
  Principal,
} from "../storage"
import { sameComputerPlace } from "../storage/agents/provider"
import { publishAgentComputerActivity } from "./streams/protocol"

// A computer is online while one `sixb` open there holds a session, a lease it renews. The web
// follows presence from what is announced here.

/** Ends the sessions no `sixb` renewed, and says so for each folder left with none. */
export async function endLapsedComputerSessions(
  host: ComputerAnnouncer,
  agents: AgentStorage
): Promise<void> {
  const lapsed = await agents.computers.removeLapsed({ projectId: host.id, now: new Date() })
  await announceComputersOffline(host, agents, lapsed)
}

/** Where computer presence is announced. */
export interface ComputerAnnouncer {
  readonly id: string
  readonly broker: Broker
}

/**
 * For each folder these sessions held, says it went offline when no other session holds it, and
 * that its background commands stopped when the session that ended ran some.
 */
export async function announceComputersOffline(
  host: ComputerAnnouncer,
  agents: AgentStorage,
  ended: readonly AgentComputerSessionRecord[]
): Promise<void> {
  const now = new Date()
  const byOwner = new Map<string, AgentComputerSessionRecord[]>()
  for (const session of ended) {
    const key = `${session.ownerPrincipal.type}:${session.ownerPrincipal.id}`
    const sessions = byOwner.get(key)
    if (sessions) sessions.push(session)
    else byOwner.set(key, [session])
  }

  for (const [first, ...rest] of byOwner.values()) {
    if (!first) continue
    const { ownerPrincipal } = first
    const live = await agents.computers.listLive({ projectId: host.id, ownerPrincipal, now })
    const announced: AgentThreadComputer[] = []
    for (const { computer, backgroundCommands = [] } of [first, ...rest]) {
      if (announced.some((other) => sameComputerPlace(other, computer))) continue

      // Another sixb still holds the folder: the web reads it again for the commands that stopped.
      const online = live.some((other) => sameComputerPlace(other.computer, computer))
      if (online && backgroundCommands.length === 0) continue

      announced.push(computer)
      await announceComputer(host, ownerPrincipal, computer, online)
    }
  }
}

/** Presence is a hint the web follows: a lost announcement only delays its badge. */
export async function announceComputer(
  host: ComputerAnnouncer,
  ownerPrincipal: Principal,
  computer: AgentThreadComputer,
  online: boolean
): Promise<void> {
  await publishAgentComputerActivity(host.broker, {
    projectId: host.id,
    ownerPrincipal,
    computerId: computer.id,
    folder: computer.folder,
    online,
  }).catch((error: unknown) => {
    console.error("[Sixb] Could not announce a computer session.", error)
  })
}
