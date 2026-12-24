import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { controlServices, destroyPreview, readPreviews, readStatus } from "../src/operations"
import { LocalShell } from "../src/transport"

// Operations on previews, through the scripts the server runs, in a home of their own. What a
// deploy does there is in `release.test.ts` and `bootstrap.test.ts`.

const homes: string[] = []

afterEach(async () => {
  await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** An account with previews `churn` and `pricing`, each with a release and a unit. */
async function account() {
  const home = await mkdtemp(join(tmpdir(), "sixb-previews-"))
  homes.push(home)
  const previews = join(home, "northline", "previews")
  const units = join(home, ".config", "systemd", "user")
  const tools = join(home, "tools")
  await mkdir(join(home, "northline", "deploy"), { recursive: true })
  await mkdir(units, { recursive: true })
  await mkdir(tools)
  for (const namespace of ["churn", "pricing"]) {
    const deploy = join(previews, namespace, "deploy")
    await mkdir(deploy, { recursive: true })
    await writeFile(join(deploy, "release.json"), JSON.stringify(record(`feature/${namespace}`)))
    await writeFile(join(units, `sixb-northline--${namespace}@.service`), "[Service]\n")
    for (const slot of ["blue", "green"]) {
      const limits = join(units, `sixb-northline--${namespace}@${slot}.service.d`)
      await mkdir(limits)
      await writeFile(join(limits, "limits.conf"), "[Service]\n")
    }
  }
  for (const tool of ["flock", "systemctl", "sudo"]) {
    const script = `#!/bin/sh\necho "${tool} $*" >> "${home}/calls.log"\n`
    await writeFile(join(tools, tool), script, { mode: 0o755 })
  }

  const shell = new LocalShell({ HOME: home, PATH: `${tools}:${process.env.PATH}` })
  const calls = () => readFile(join(home, "calls.log"), "utf8").catch(() => "")
  return { home, previews, units, shell, calls }
}

function record(branch: string) {
  return {
    branch,
    commit: "c2c2c2",
    ref: branch,
    deployedAt: "2026-12-24T12:00:00.000Z",
    deployedBy: "ci",
  }
}

function named(namespace: string) {
  return { name: "northline", preview: { branch: `feature/${namespace}`, namespace } }
}

describe("previews on their server", () => {
  test("are listed by the branch each release records", async () => {
    const { shell, previews } = await account()
    // A first deploy that never made it to a release.
    await mkdir(join(previews, "failed", "deploy"), { recursive: true })

    expect(await readPreviews(shell, "northline")).toEqual([
      { namespace: "churn", branch: "feature/churn", release: record("feature/churn") },
      { namespace: "pricing", branch: "feature/pricing", release: record("feature/pricing") },
    ])
    expect(await readPreviews(shell, "shop")).toEqual([])
  })

  test("answer for themselves, never for the deployment or one another", async () => {
    const { shell, previews } = await account()
    await writeFile(
      join(previews, "churn", "deploy", "ctl"),
      `#!/bin/sh\necho '{"release":null,"running":true,"processes":[]}'\n`,
      { mode: 0o755 }
    )

    expect((await readStatus(shell, named("churn"))).running).toBe(true)
    expect((await readStatus(shell, named("pricing"))).running).toBe(false)
    const refused = await controlServices(shell, named("pricing"), "stop", undefined).catch(
      (error) => error
    )
    expect(String(refused)).toContain("Nothing named northline--pricing is deployed")
  })

  // Reproduce: remove `rm -rf "$root"` or the unit's in `destroy.sh`, or name both after `$name`
  // alone: the other preview goes too, or this one comes back at the next boot.
  test("are taken off alone: processes, unit and files, once their deploys are over", async () => {
    const { shell, previews, units, calls } = await account()

    await destroyPreview(shell, named("churn"))

    expect(await readdir(previews)).toEqual(["pricing"])
    expect((await readdir(units)).sort()).toEqual([
      "sixb-northline--pricing@.service",
      "sixb-northline--pricing@blue.service.d",
      "sixb-northline--pricing@green.service.d",
    ])
    const made = (await calls()).trim().split("\n")
    expect(made[0]).toBe("flock -w 1800 9")
    for (const slot of ["blue", "green"]) {
      const unit = `sixb-northline--churn@${slot}.service`
      expect(made).toContain(`systemctl --user kill --signal=SIGKILL ${unit}`)
      expect(made).toContain(`systemctl --user stop ${unit}`)
    }
    expect(made.slice(-2)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user reset-failed sixb-northline--churn@*.service",
    ])
    expect(made.join("\n")).not.toContain("pricing")
  })

  // Reproduce: reload Caddy only when the routes' file is there: cut short between the two, the next
  // one leaves Caddy serving a preview that is gone.
  test("leave Caddy's routes even when one was cut short after their file went", async () => {
    const { shell, calls } = await account()

    await destroyPreview(shell, named("churn"))

    const made = (await calls()).trim().split("\n")
    expect(made[1]).toBe("sudo -n /usr/bin/systemctl reload caddy")
    expect(made.filter((call) => call.startsWith("sudo"))).toHaveLength(1)
  })

  test("are taken off twice, or never there, without a word", async () => {
    const { shell, previews } = await account()

    await destroyPreview(shell, named("churn"))
    await destroyPreview(shell, named("churn"))
    await destroyPreview(shell, { ...named("churn"), name: "shop" })

    expect(await readdir(previews)).toEqual(["pricing"])
  })
})
