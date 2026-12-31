import { useQuery } from "@tanstack/react-query"
import { runLogs } from "../run-logs/builders"
import { isRunFailure, type LogKind } from "../run-logs/lines"

/** A run ends a moment before the last line of its logs is stored: how often it is looked for. */
const LOOK_AGAIN_MS = 2_000
const LOOKS = 5

/**
 * What a run failed with, from the last line of its logs. Its record keeps only what everyone may
 * read, such as "Sync execution failed.", and that is all there is for someone who may not see
 * logs, or once the line has aged out.
 */
export function useRunFailure(
  kind: LogKind | undefined,
  runId: string | undefined
): { readonly message?: string; readonly pending: boolean } {
  const query = useQuery({
    queryKey: ["console", "logs", "run-failure", kind, runId],
    queryFn: async () => {
      if (!kind || !runId) return null
      const { lines } = await runLogs(kind, runId).levels("error").tail({ limit: 1 })
      return lines.find(isRunFailure)?.message ?? null
    },
    enabled: kind !== undefined && runId !== undefined,
    retry: false,
    // A run that ended writes nothing more: its line is read once.
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: ({ state }) =>
      state.data === null && state.dataUpdateCount < LOOKS ? LOOK_AGAIN_MS : false,
  })

  return { message: query.data ?? undefined, pending: query.isLoading }
}
