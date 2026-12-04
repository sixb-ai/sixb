import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { composeFilesOf } from "../pull-test-images"

let root: string

const files: Record<string, string> = {
  "package.json": JSON.stringify({ workspaces: ["packages/*", "storage/*"] }),
  "packages/server/package.json": JSON.stringify({ name: "@x/server" }),
  "packages/server/docker-compose.yml": "services: {}\n",
  "packages/server/tests/fixtures/queue/docker-compose.yaml": "services: {}\n",
  "packages/server/node_modules/dep/docker-compose.yml": "services: {}\n",
  "packages/core/package.json": JSON.stringify({ name: "@x/core" }),
  "storage/pg/package.json": JSON.stringify({ name: "@x/pg" }),
  "storage/pg/docker-compose.yml": "services: {}\n",
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sixb-pull-test-images-"))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe("the images an E2E suite pulls", () => {
  test("come from every Compose file under its workspace, and none of its dependencies'", async () => {
    expect(await composeFilesOf(root, "@x/server")).toEqual([
      "packages/server/docker-compose.yml",
      "packages/server/tests/fixtures/queue/docker-compose.yaml",
    ])
    expect(await composeFilesOf(root, "@x/pg")).toEqual(["storage/pg/docker-compose.yml"])
  })

  test("are none for a suite that starts no services", async () => {
    expect(await composeFilesOf(root, "@x/core")).toEqual([])
  })

  test("are refused for a name no workspace has", async () => {
    const error = await composeFilesOf(root, "@x/missing").catch((error) => error)
    expect(String(error)).toContain("No workspace is named @x/missing")
  })
})
