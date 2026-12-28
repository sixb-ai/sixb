/** The form value of a list of groups: a JSON array of their ids, and `""` for a field left alone. */
export function groupIdsToFormValue(groupIds: readonly string[]): string {
  return JSON.stringify([...new Set(groupIds)])
}

export function groupIdsFromFormValue(value: string): string[] {
  if (!value) return []

  const parsed: unknown = JSON.parse(value)
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []
}

/** The references a request carries for a list of groups. */
export function groupRefsFromFormValue(value: string): { type: "group"; id: string }[] {
  return groupIdsFromFormValue(value).map((id) => ({ type: "group", id }))
}
