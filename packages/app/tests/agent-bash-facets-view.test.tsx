import { expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { coerceBashOutput } from "../src/agent/bash/interpret"
import { FacetsView } from "../src/agent/bash/renderers"
import { projectGroupsQueryOptions } from "../src/pages/project-groups"

// Reproduce: drop `valueLabel` from FacetsView; each bar reads as an id, or as `[object Object]`.
test("names the group or the member each bar counts", () => {
  const facet = (propertyId: string, value: unknown) => ({
    propertyId,
    buckets: [{ value, count: 3 }],
  })
  const facets = [
    facet("team", { type: "group", id: "support" }),
    facet("assignee", { type: "user", id: "usr_ava" }),
    facet("status", "open"),
  ]
  const parsed = coerceBashOutput({ stdout: JSON.stringify({ facets }), exitCode: 0 })
  if (!parsed) throw new Error("Bash output did not parse.")

  const queryClient = new QueryClient()
  queryClient.setQueryData(projectGroupsQueryOptions.queryKey, [
    { id: "support", label: "Customer support" },
  ])
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <FacetsView parsed={parsed} />
    </QueryClientProvider>
  )

  expect(markup).toContain("Customer support")
  expect(markup).toContain("usr_ava")
  expect(markup).toContain(">open<")
  expect(markup).not.toContain("[object Object]")
})
