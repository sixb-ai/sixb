import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectCliUnavailable } from "../src/delegate"

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sixb-cli-delegate-"))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function project(name: string, dependencies: Record<string, string>): Promise<string> {
  const dir = join(root, name)
  await mkdir(join(dir, "app"), { recursive: true })
  await writeFile(join(dir, "sixb.config.ts"), "export const sixb = {}\n")
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, dependencies }))
  return dir
}

describe("projectCliUnavailable", () => {
  // Guard proof: drop the findProjectRoot branch; a project folder then reads as "there is none".
  test("in a project, names the install that adds @sixb/project-cli", async () => {
    const listed = await project("listed", { "@sixb/project-cli": "^0.2.10" })
    expect(projectCliUnavailable("dev", join(listed, "app"))).toEqual({
      message: "This project has no @sixb/project-cli installed, which runs 'sixb dev'.",
      hint: `Run 'bun install' in ${listed}.`,
    })

    const unlisted = await project("unlisted", { "@sixb/core": "^0.2.7" })
    expect(projectCliUnavailable("check", unlisted).hint).toBe(
      `Run 'bun add @sixb/project-cli' in ${unlisted}.`
    )
  })

  test("outside a project, says what each command needs instead", async () => {
    expect(projectCliUnavailable("dev", root)).toEqual({
      message: "'sixb dev' runs a Sixb project, and there is none here.",
      hint: "Run it in a project folder: one with a sixb.config.ts.",
    })
    expect(projectCliUnavailable("init", root).hint).toBe(
      "Run 'bun create sixb <dir>' to create a project."
    )
    for (const command of ["agent", "connect"]) {
      expect(projectCliUnavailable(command, root).hint).toBe(
        "Run 'bun add --global @sixb/project-cli'."
      )
    }
  })
})
