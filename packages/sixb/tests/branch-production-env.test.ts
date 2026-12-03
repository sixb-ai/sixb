import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { branchAllowedTargets, branchProductionEnv } from "../src/lib/branch-production-env"

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

async function project(files: Readonly<Record<string, string>>): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "sixb-branch-env-"))
  folders.push(folder)
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(folder, name), contents)
  }
  return folder
}

// A branch runs with the values production started with: its `.env`, and what the deployment set
// in its environment for the variables sixb.env.ts declares, which wins as it did in production.
test("gives a branch the values production started with", async () => {
  const root = await project({
    ".env": "DATABASE_URL=postgres://db.shop.example/shop\nS3_BUCKET=from-file\n",
    "sixb.env.ts": 'export default { vars: { S3_BUCKET: "required", API_KEY: "prod" } }\n',
  })

  const values = await branchProductionEnv(root, {
    S3_BUCKET: "from-environment",
    API_KEY: "key",
    HOME: "/home/sixb",
  })()

  expect(values).toEqual({
    DATABASE_URL: "postgres://db.shop.example/shop",
    S3_BUCKET: "from-environment",
    API_KEY: "key",
  })
})

test("refuses to start a branch production has no values to give", async () => {
  const root = await project({})

  const refused = await branchProductionEnv(root, { HOME: "/home/sixb" })().catch(
    (error: unknown) => error
  )

  expect(String(refused)).toContain("A branch runs with production's values")
})

test("allows the HTTPS origins and TCP services SIXB_BRANCH_ALLOW names", () => {
  expect(
    branchAllowedTargets(
      " https://search.dev.shop.example/path , https://api.dev:8443, Redis.dev.shop.example:6379, [fd00::7]:4222"
    )
  ).toEqual([
    { name: "search.dev.shop.example", url: "https://search.dev.shop.example" },
    { name: "api.dev:8443", url: "https://api.dev:8443" },
    { name: "redis.dev.shop.example:6379", url: "redis.dev.shop.example:6379" },
    { name: "[fd00::7]:4222", url: "[fd00::7]:4222" },
  ])
  expect(branchAllowedTargets(undefined)).toEqual([])
})

// `redis://…` once became the origin "null": the provider allowed nothing, and said nothing.
// Guard check: return `{ protocol: "https", url: parsed.origin }` for any scheme in
// `parseBranchEndpoint` (`packages/core/src/branches/endpoints.ts`).
test.each([
  "redis://redis.dev:6379",
  "postgres://db.dev:5432",
  "http://api.dev:8080",
  "redis.dev",
  "redis.dev:6379/0",
  "user@redis.dev:6379",
])("refuses %s, which is neither an https:// origin nor host:port", (entry) => {
  expect(() => branchAllowedTargets(entry)).toThrow("neither an https:// origin nor a TCP service")
})

test("refuses what is no address", () => {
  expect(() => branchAllowedTargets("not an origin")).toThrow("neither an https:// origin")
})
