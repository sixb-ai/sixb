import { expect, spyOn, test } from "bun:test"
import { branchNetwork, type ResolveHost } from "../src/network"

// What a branch's sandbox may reach, its TCP hosts resolved by an injected resolver: no real DNS.

const dns: ResolveHost = async (hostname) => {
  if (hostname === "db.shop.internal") return ["10.0.0.7", "fd00::7"]
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" })
}

const base = { gitUrl: "/repository", resolve: dns } as const

test("names a TCP service by each of its addresses, on its port", async () => {
  const network = await branchNetwork({
    ...base,
    endpoints: [{ name: "PostgreSQL", url: "db.shop.internal:5432" }],
  })

  expect(network).toMatchObject({
    allow: expect.arrayContaining([
      { name: "PostgreSQL", origin: "https://10.0.0.7:5432" },
      { name: "PostgreSQL", origin: "https://[fd00::7]:5432" },
    ]),
  })
})

test("fails, naming it, when a provider the branch needs does not resolve", async () => {
  const failed = await branchNetwork({
    ...base,
    endpoints: [{ name: "Redis", url: "redis.shop.internal:6379" }],
  }).catch((error: unknown) => error)

  expect(String(failed)).toContain(
    "The branch cannot reach production's Redis: redis.shop.internal:6379 does not resolve."
  )
})

// One stale SIXB_BRANCH_ALLOW entry once kept every branch from opening. Guard check: drop the
// `.catch` from the `allow` loop of `branchNetwork` (`network.ts`).
test("leaves out, with a warning, what SIXB_BRANCH_ALLOW names and does not resolve", async () => {
  const warned: string[] = []
  const warn = spyOn(console, "warn").mockImplementation((message: unknown) => {
    warned.push(String(message))
  })

  const network = await branchNetwork({
    ...base,
    endpoints: [],
    allow: [
      { name: "search", url: "search.shop.internal:9200" },
      { name: "db", url: "db.shop.internal:5432" },
    ],
  }).finally(() => warn.mockRestore())

  expect(JSON.stringify(network)).not.toContain("search")
  expect(network).toMatchObject({
    allow: expect.arrayContaining([{ name: "db", origin: "https://10.0.0.7:5432" }]),
  })
  expect(warned[0]).toContain(
    "SIXB_BRANCH_ALLOW names search.shop.internal:9200, which does not resolve"
  )
})
