/**
 * Procore reads nested parameters the Rails way: `filters[by_status]=Active`, and a list as
 * `filters[id][]=1&filters[id][]=2`. A null or undefined value is left out.
 */
export function withQuery(path: string, query: object | undefined): string {
  const params = new URLSearchParams()

  for (const [key, value] of Object.entries(query ?? {})) append(params, key, value)

  const search = params.toString()

  return search ? `${path}?${search}` : path
}

function append(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null) return

  if (Array.isArray(value)) {
    for (const entry of value) params.append(`${key}[]`, String(entry))
    return
  }

  if (typeof value === "object") {
    for (const [name, nested] of Object.entries(value)) append(params, `${key}[${name}]`, nested)
    return
  }

  params.append(key, String(value))
}
