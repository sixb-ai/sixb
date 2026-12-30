import { assertAuthorized } from "../authorization"
import type { SixbRuntimeContext } from "../runtime/types"
import type { LogCount } from "../storage"
import type {
  LoggingService,
  LogsCountInput,
  LogsPage,
  LogsReadInput,
  LogsTailInput,
} from "./service"

export interface LogsRuntime {
  assertObservable(): void
  read(input?: LogsReadInput): Promise<LogsPage>
  tail(input?: LogsTailInput): Promise<LogsPage>
  count(input: LogsCountInput): Promise<readonly LogCount[]>
}

export function createLogsRuntime(
  runtime: SixbRuntimeContext,
  source: LoggingService
): LogsRuntime {
  const assertObservable = () => assertAuthorized(runtime, { kind: "logs.observe" })

  return {
    assertObservable,
    read: (input) => {
      assertObservable()
      return source.read(input)
    },
    tail: (input) => {
      assertObservable()
      return source.tail(input)
    },
    count: (input) => {
      assertObservable()
      return source.count(input)
    },
  }
}
