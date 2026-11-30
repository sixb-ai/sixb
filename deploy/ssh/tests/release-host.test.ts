import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createReleaseHost } from "../src/server/release-host"

let project: string

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "sixb-release-host-"))
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "northline" }))
})

afterEach(async () => {
  await rm(project, { recursive: true, force: true })
})

describe("the release host's project CLI", () => {
  // Reproduce: return `${project}/node_modules/.bin/sixb` here, as the supervisor once ran it. That
  // is `@sixb/cli`'s shell launcher, which Bun refuses to run, so no service would start.
  test("resolves the project's @sixb/project-cli entry from source, as Bun runs it", async () => {
    const installed = join(project, "node_modules", "@sixb", "project-cli")
    await mkdir(join(installed, "src"), { recursive: true })
    await writeFile(
      join(installed, "package.json"),
      JSON.stringify({
        name: "@sixb/project-cli",
        exports: { "./command": { bun: "./src/index.tsx" } },
      })
    )
    await writeFile(join(installed, "src", "index.tsx"), "")

    expect(createReleaseHost().projectCli(project)).toEndWith(
      "/node_modules/@sixb/project-cli/src/index.tsx"
    )
  })

  test("says what to add when the project has none", () => {
    expect(() => createReleaseHost().projectCli(project)).toThrow(
      `[SshTarget] ${project} has no @sixb/project-cli installed, which runs its services. ` +
        "Add it to the project's dependencies."
    )
  })
})
