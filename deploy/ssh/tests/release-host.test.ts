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
  // Reproduce: resolve a path other than the `@sixb/sixb/command` export in resolveProjectSixb.
  test("resolves the project's sixb entry from source, as Bun runs it", async () => {
    const installed = join(project, "node_modules", "@sixb", "sixb")
    await mkdir(join(installed, "src"), { recursive: true })
    await writeFile(
      join(installed, "package.json"),
      JSON.stringify({
        name: "@sixb/sixb",
        exports: { "./command": { bun: "./src/index.ts" } },
      })
    )
    await writeFile(join(installed, "src", "index.ts"), "")

    expect(createReleaseHost().projectSixb(project)).toEndWith(
      "/node_modules/@sixb/sixb/src/index.ts"
    )
  })

  test("says what to add when the project has none", () => {
    expect(() => createReleaseHost().projectSixb(project)).toThrow(
      `[SshTarget] ${project} has no @sixb/sixb installed, which runs its services. ` +
        "Add `@sixb/sixb` to the project's dependencies."
    )
  })
})
