import { useCallback } from "react"
import { groupRefId, projectGroupLabel, useProjectGroups } from "../../../project-groups"
import { formatValue } from "./format-value"
import { namesGroups, type QueryProperty } from "./object-query"

/** How a filter on these properties names a value: a group by its label, others as written. */
export function useValueLabel(
  properties: ReadonlyMap<string, QueryProperty>
): (value: unknown) => string {
  const { byId } = useProjectGroups([...properties.values()].some(namesGroups))

  return useCallback(
    (value) => {
      const groupId = groupRefId(value)
      return groupId === null
        ? formatValue(value)
        : projectGroupLabel(byId.get(groupId) ?? { id: groupId })
    },
    [byId]
  )
}
