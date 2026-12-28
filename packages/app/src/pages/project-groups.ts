import { listGroups, type ListGroupsResponse } from "@sixb/client"
import { queryOptions, useQuery } from "@tanstack/react-query"
import { useMemo } from "react"

export type ProjectGroup = ListGroupsResponse["groups"][number]

const NO_GROUPS: readonly ProjectGroup[] = []

/** The name people read for a group: its label, or the id of one that declares none. */
export function projectGroupLabel(group: ProjectGroup): string {
  return group.label ?? group.id
}

/** The id a `{ type: "group", id }` value holds, or `null` for any other value. */
export function groupRefId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null

  const { type, id } = value as { readonly type?: unknown; readonly id?: unknown }
  return type === "group" && typeof id === "string" && id ? id : null
}

/**
 * The groups the project defines, by the name people read; `null` when the reader may not read the
 * member directory, which lists them. A refusal is an answer, cached like one: a page of chips
 * asks once either way.
 */
export const projectGroupsQueryOptions = queryOptions({
  queryKey: ["project-groups"],
  queryFn: async ({ signal }): Promise<readonly ProjectGroup[] | null> => {
    const { data, error, response } = await listGroups({
      signal,
      responseStyle: "fields",
      throwOnError: false,
    })
    if (response?.status === 403) return null
    if (error !== undefined || !data) throw error ?? new Error("[SixbApp] No groups were returned.")

    return [...data.groups].sort((left, right) =>
      projectGroupLabel(left).localeCompare(projectGroupLabel(right))
    )
  },
  // Groups live in the code: a deployment changes them, and nothing else.
  staleTime: 5 * 60_000,
  retry: false,
})

/**
 * The project's groups, read once for every picker and chip of a page. A page that may show no
 * group passes whether it does, and asks for nothing otherwise.
 */
export function useProjectGroups(enabled = true) {
  const query = useQuery({ ...projectGroupsQueryOptions, enabled })
  const groups = query.data ?? NO_GROUPS
  const byId = useMemo(() => new Map(groups.map((group) => [group.id, group])), [groups])

  return {
    groups,
    byId,
    /** Whether `groups` is every group of the project, so one missing from it is gone. */
    loaded: !!query.data,
    loading: query.isPending,
    failed: query.isError,
    denied: query.data === null,
  }
}
