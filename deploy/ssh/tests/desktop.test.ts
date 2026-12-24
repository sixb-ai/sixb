import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { publishDesktopRelease } from "../src/operations"
import { LocalShell } from "../src/transport"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sixb-deploy-desktop-"))
  tempDirs.push(dir)
  return dir
}

async function release(files: Record<string, string>): Promise<string> {
  const dir = await tempDir()
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return dir
}

describe("publishing a desktop release", () => {
  test("serves the new release in place of the last, and leaves nothing else behind", async () => {
    const home = await tempDir()
    const shell = new LocalShell({ HOME: home })
    const desktop = join(home, "northline", "desktop")

    await publishDesktopRelease(shell, "northline", {
      platform: "darwin",
      version: "1.0.0",
      dir: await release({ "install.dmg": "v1", "app-1.0.0.zip": "z1", "releases.json": "{}" }),
    })
    await publishDesktopRelease(shell, "northline", {
      platform: "darwin",
      version: "1.1.0",
      dir: await release({ "install.dmg": "v2", "app-1.1.0.zip": "z2", "releases.json": "{}" }),
    })

    expect((await readdir(join(desktop, "darwin"))).sort()).toEqual([
      "app-1.1.0.zip",
      "install.dmg",
      "releases.json",
    ])
    expect(await readFile(join(desktop, "darwin", "install.dmg"), "utf8")).toBe("v2")
    expect(await readdir(desktop)).toEqual(["darwin"])
  })

  // Guard check: drop the `mv "$previous" "$served"` after a failed rename, and nothing is served.
  test("keeps serving the last release when the new one can't take its place", async () => {
    const home = await tempDir()
    const bin = await tempDir()
    const desktop = join(home, "northline", "desktop")
    const publish = async (shell: LocalShell, content: string) =>
      publishDesktopRelease(shell, "northline", {
        platform: "darwin",
        version: "1.0.0",
        dir: await release({ "install.dmg": content }),
      })
    await publish(new LocalShell({ HOME: home }), "v1")

    // A `mv` that can't move an upload into place.
    await writeFile(
      join(bin, "mv"),
      '#!/bin/sh\ncase "$1" in */.darwin.previous) ;; */.darwin.*) exit 1 ;; esac\nexec /bin/mv "$@"\n',
      { mode: 0o755 }
    )
    const failing = new LocalShell({ HOME: home, PATH: `${bin}:${process.env.PATH}` })
    const error = await publish(failing, "v2").catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(await readFile(join(desktop, "darwin", "install.dmg"), "utf8")).toBe("v1")
  })

  // Guard check: drop the line that puts back `$previous` first, and the failed publish deletes it.
  test("puts back a release that an interrupted publish moved away", async () => {
    const home = await tempDir()
    const bin = await tempDir()
    const desktop = join(home, "northline", "desktop")
    await mkdir(join(desktop, ".darwin.previous"), { recursive: true })
    await writeFile(join(desktop, ".darwin.previous", "install.dmg"), "v1")
    await writeFile(
      join(bin, "mv"),
      '#!/bin/sh\ncase "$1" in */.darwin.previous) ;; */.darwin.*) exit 1 ;; esac\nexec /bin/mv "$@"\n',
      { mode: 0o755 }
    )

    const error = await publishDesktopRelease(
      new LocalShell({ HOME: home, PATH: `${bin}:${process.env.PATH}` }),
      "northline",
      { platform: "darwin", version: "1.1.0", dir: await release({ "install.dmg": "v2" }) }
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(await readFile(join(desktop, "darwin", "install.dmg"), "utf8")).toBe("v1")
  })

  test("leaves another system's release as it was", async () => {
    const home = await tempDir()
    const shell = new LocalShell({ HOME: home })
    const desktop = join(home, "northline", "desktop")
    await mkdir(join(desktop, "win32"), { recursive: true })
    await writeFile(join(desktop, "win32", "install.exe"), "windows")

    await publishDesktopRelease(shell, "northline", {
      platform: "darwin",
      version: "1.0.0",
      dir: await release({ "install.dmg": "mac" }),
    })

    expect((await readdir(desktop)).sort()).toEqual(["darwin", "win32"])
    expect(await readFile(join(desktop, "win32", "install.exe"), "utf8")).toBe("windows")
  })
})
