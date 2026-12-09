import { type Principal, SYSTEM_PRINCIPAL } from "../auth"
import type { AuthorizablePrincipal } from "../execution"

/**
 * Whom a turn runs as: whoever asked for it, or the system when no one signed in did.
 *
 * With sign-in off every request runs as the system and no execution records who asked. The system
 * is then who sends each message and who each turn answers, so a turn reads the steers sent to it
 * and its end starts the messages that waited, as it does for a person who signed in.
 */
export function turnRequester(execution: {
  readonly requestedBy?: AuthorizablePrincipal
}): Principal {
  return execution.requestedBy ?? SYSTEM_PRINCIPAL
}
