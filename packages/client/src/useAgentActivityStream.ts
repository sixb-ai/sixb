import { useEffect, useRef, useState } from "react"
import {
  type AgentApprovalActivityEvent,
  type AgentComputerActivityEvent,
  type AgentRunActivityEvent,
  type AgentThreadMovedEvent,
  createAgentActivitySocket,
} from "./agent-streams"
import type { Client } from "./generated/client"
import type { ReconnectingSocketState } from "./ws-socket"

export interface UseAgentActivityStreamOptions {
  readonly enabled?: boolean
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  /** The client whose API and credential the socket uses. Defaults to the package's shared client. */
  readonly client?: Client
  readonly onActivity?: (event: AgentRunActivityEvent) => void
  /** One of a turn's held calls was held, decided, ran, or was set aside. */
  readonly onApprovalActivity?: (event: AgentApprovalActivityEvent) => void
  /** `sixb` opened or closed on one of your computers, in a folder. */
  readonly onComputerActivity?: (event: AgentComputerActivityEvent) => void
  readonly onThreadMoved?: (event: AgentThreadMovedEvent) => void
  readonly onSubscribed?: () => void
  readonly onError?: (message: string) => void
}

export interface UseAgentActivityStreamResult extends ReconnectingSocketState {
  /** The feed does not carry every change: read what you show again from time to time. */
  readonly partial: boolean
}

const DISCONNECTED: ReconnectingSocketState = { connected: false, reconnecting: false, error: null }

/** React binding for the single project-level Agent lifecycle subscription. */
export function useAgentActivityStream(
  options: UseAgentActivityStreamOptions
): UseAgentActivityStreamResult {
  const { enabled = true, reconnect, reconnectDelayMs, client } = options
  const onActivityRef = useRef(options.onActivity)
  onActivityRef.current = options.onActivity
  const onApprovalActivityRef = useRef(options.onApprovalActivity)
  onApprovalActivityRef.current = options.onApprovalActivity
  const onComputerActivityRef = useRef(options.onComputerActivity)
  onComputerActivityRef.current = options.onComputerActivity
  const onThreadMovedRef = useRef(options.onThreadMoved)
  onThreadMovedRef.current = options.onThreadMoved
  const onSubscribedRef = useRef(options.onSubscribed)
  onSubscribedRef.current = options.onSubscribed
  const onErrorRef = useRef(options.onError)
  onErrorRef.current = options.onError
  const [state, setState] = useState<ReconnectingSocketState>(DISCONNECTED)
  const [partial, setPartial] = useState(false)

  useEffect(() => {
    if (!enabled) {
      setState(DISCONNECTED)
      return
    }
    const socket = createAgentActivitySocket({
      reconnect,
      reconnectDelayMs,
      client,
      onActivity: (event) => onActivityRef.current?.(event),
      onApprovalActivity: (event) => onApprovalActivityRef.current?.(event),
      onComputerActivity: (event) => onComputerActivityRef.current?.(event),
      onThreadMoved: (event) => onThreadMovedRef.current?.(event),
      onSubscribed: (subscription) => {
        setPartial(subscription.partial)
        onSubscribedRef.current?.()
      },
      onError: (message) => onErrorRef.current?.(message),
      onStateChange: setState,
    })
    return () => socket.close()
  }, [enabled, reconnect, reconnectDelayMs, client])

  return { ...state, partial }
}
