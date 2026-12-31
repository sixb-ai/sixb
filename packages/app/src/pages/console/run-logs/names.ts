import {
  listActionsOptions,
  listPipelinesOptions,
  listProjectionsOptions,
  listSyncsOptions,
  listWorkflowsOptions,
} from "@sixb/client/hooks"
import type { SixbLogLine } from "@sixb/client/logs"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useMemo } from "react"
import { useDefinitionMessages } from "../definitions/messages"
import { rowAlone } from "../definitions/tree"

type LoggedRun = SixbLogLine["context"]["run"]

export interface RunName {
  /** Its folder, or a webhook's connector. */
  readonly within?: string
  readonly name: string
}

/**
 * Names what a run runs as the Console's lists do, by its folder and short name. What the reader
 * may not list, or a deploy removed, goes by its id.
 */
export function useRunNames(): (run: LoggedRun) => RunName {
  const { kinds } = useDefinitionMessages()
  const quiet = { retry: false, staleTime: 60_000 }
  const { data: syncs } = useQuery({ ...listSyncsOptions(), ...quiet })
  const { data: pipelines } = useQuery({ ...listPipelinesOptions(), ...quiet })
  const { data: projections } = useQuery({ ...listProjectionsOptions(), ...quiet })
  const { data: workflows } = useQuery({ ...listWorkflowsOptions(), ...quiet })
  const { data: actions } = useQuery({ ...listActionsOptions(), ...quiet })

  const names = useMemo(() => {
    const lists = {
      sync: syncs,
      pipeline: pipelines,
      projection: projections && Object.values(projections).flat(),
      workflow: workflows,
      action: actions,
    }
    const named = new Map<string, RunName>()
    for (const [kind, definitions] of Object.entries(lists)) {
      for (const { id, folder } of definitions ?? []) {
        const { name, within } = rowAlone({ id, folder }, kind)
        named.set(`${kind}:${id}`, { name, within })
      }
    }
    return named
  }, [syncs, pipelines, projections, workflows, actions])

  return useCallback(
    ({ kind, id, definitionId }) => {
      // An agent runs no definition, and lines written before they said theirs have none either.
      if (definitionId === undefined) return { name: kind === "agent" ? kinds.agent : id }

      const known = names.get(`${kind}:${definitionId}`)
      if (known) return known

      const [connector, webhook] = kind === "webhook" ? definitionId.split("/") : []
      return webhook
        ? { within: connector, name: webhook }
        : { name: rowAlone({ id: definitionId }, kind).name }
    },
    [names, kinds]
  )
}
