import { afterEach, describe, expect, test } from "bun:test"
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DeployConfig, DeployRelease, DeployTarget } from "@sixb/core/deploy"
import { branchNamespaceName } from "@sixb/core/internal/branches"
import { runDeployCheck, runDeployLogs, runDeployStatus } from "../src/commands/deploy"
import { runDeployPreview, runDestroyPreview } from "../src/commands/deploy-preview"
import { parseCliArgs } from "../src/lib/command-line"
import { errorRemediation } from "../src/lib/errors"
import {
  assertPreviewsApart,
  buildPreviewRelease,
  type PreviewReleaseOptions,
  previewOf,
} from "../src/lib/preview-release"
import { runInProcess } from "./shared/in-process"

// `sixb deploy --preview`: what it ships, and what it asks of production in what order. Production
// answers here as the test says; its own side is in `core/tests/branch-previews.test.ts`, and the
// target's in `deploy/ssh/tests`.

const BRANCH = "feature/churn"
const NAMESPACE = branchNamespaceName(BRANCH)
const COPY = `${BRANCH}@1a2b3c4d`
const TAKEN_AT = "2026-12-24T12:00:00.000Z"
const LOGIN = { user: "sixb_branch_1a2b", password: "drawn-for-it" }
const KEY = "signs-people-in"
const OPENED = {
  copy: COPY,
  branch: BRANCH,
  takenAt: TAKEN_AT,
  login: LOGIN,
  key: KEY,
  url: `https://${NAMESPACE}.shop-previews.dev`,
}

const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function target(location: string): DeployTarget {
  return {
    kind: "test",
    location,
    listenAddress: () => ({ host: "127.0.0.1", port: 3001 }),
    deploy: async () => {},
    status: async () => ({ release: null, running: false, processes: [] }),
    logs: async () => {},
    control: async () => {},
    check: async () => [],
    destroy: async () => {},
    previews: async () => [],
  }
}

function config(overrides: Partial<DeployConfig> = {}): DeployConfig {
  return {
    name: "northline",
    domain: "example.com",
    target: target("sixb@server"),
    previews: { target: target("previews@server"), domain: "shop-previews.dev" },
    ...overrides,
  }
}

function built(
  overrides: Partial<DeployConfig> = {},
  options: Partial<PreviewReleaseOptions> = {}
): DeployRelease {
  return buildPreviewRelease(config(overrides), {
    bunVersion: "1.4.2",
    preview: previewOf(BRANCH),
    ...options,
  })
}

function service(release: DeployRelease, name: string) {
  const found = release.services.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`No ${name} service in the release.`)
  return found
}

describe("a preview's release", () => {
  test("is the deployment's services at the preview's address, on its own copy", () => {
    const release = built({}, { opened: OPENED, envFromSource: true })

    expect(release.target).toEqual({ kind: "test", location: "previews@server" })
    expect(release.preview).toEqual({
      branch: BRANCH,
      namespace: NAMESPACE,
      max: 3,
      memory: "2G",
    })
    expect(release.services.map(({ name }) => name)).toEqual(["web", "orchestrator", "workers"])
    expect(service(release, "web").http).toMatchObject({
      domain: `${NAMESPACE}.shop-previews.dev`,
      publicOrigin: OPENED.url,
    })
    expect(release.steps.env?.args).toEqual(["env", "pull", "--env", "preview"])
    // Its steps run on the copy too: they check and migrate it before anything starts.
    for (const env of [release.env, ...release.services.map((entry) => entry.env)]) {
      expect(env).toMatchObject({
        SIXB_BRANCH_COPY: COPY,
        SIXB_BRANCH_KEY: KEY,
        SIXB_BRANCH_COPIED_AT: TAKEN_AT,
        SIXB_BRANCH_PUBLIC_ORIGIN: OPENED.url,
        SIXB_BRANCH_PRODUCTION_ORIGIN: "https://northline.example.com",
      })
      expect(JSON.stringify(env)).toContain(LOGIN.password)
    }
  })

  // Reproduce: spread `service.env` after `branch` in `buildPreviewRelease`: a project's own
  // `env` then starts the preview as production.
  test("keeps the branch's variables over the project's own", () => {
    const release = built(
      {
        env: { SIXB_BRANCH_COPY: "", CURRENCY: "EUR" },
        services: { workers: { env: { SIXB_BRANCH_COPY: "" } } },
      },
      { opened: OPENED }
    )

    for (const { env } of release.services) {
      expect(env).toMatchObject({ SIXB_BRANCH_COPY: COPY, CURRENCY: "EUR" })
    }
  })

  // Reproduce: drop `withoutConnections`: each process of a preview opens as many as production's.
  test("leaves production's database connections to production", () => {
    const release = built({
      env: { SIXB_DB_CONNECTIONS: "20" },
      services: { workers: { env: { SIXB_DB_CONNECTIONS: "30", CURRENCY: "EUR" } } },
    })

    for (const { env } of [release, ...release.services]) {
      expect(env).not.toHaveProperty("SIXB_DB_CONNECTIONS")
    }
    expect(service(release, "workers").env).toHaveProperty("CURRENCY", "EUR")
  })

  // Reproduce: drop `toLowerCase` from `previewsOf`: production expects the preview elsewhere.
  test("is served where production expects it, however its domain is written", () => {
    const domain = "Shop-Previews.dev"
    const release = built({ previews: { target: target("previews@server"), domain } })

    expect(service(release, "web").http?.domain).toBe(`${NAMESPACE}.shop-previews.dev`)
  })

  // Reproduce: pass `services.workers` through as it is: a branch with production's own worker, or
  // two of each process, takes twice the connections the docs count.
  test("runs one of each process, without production's own worker, scripts or shared links", () => {
    const release = built({
      shares: { domain: "share.example.com" },
      processes: { watcher: { entrypoint: "scripts/watch.ts" } },
      services: {
        workers: {
          types: ["sync", "agent", "branches"],
          concurrency: { agent: 4, branches: 2 },
          process: { instances: 3, maxMemory: "1G" },
        },
      },
    })

    expect(release.services.map(({ name }) => name)).toEqual(["web", "orchestrator", "workers"])
    const { command, process, instances } = service(release, "workers")
    expect(command.args.join(" ")).not.toContain("branches")
    expect(command.args.join(" ")).toContain("agent")
    expect(instances).toBe(1)
    expect(process.maxMemory).toBe("1G")
    expect(release.env).not.toHaveProperty("SIXB_SHARE_PUBLIC_ORIGIN")
    // Only production signs people into previews.
    expect(release.env).not.toHaveProperty("SIXB_PREVIEW_DOMAIN")

    const alone = built({ services: { workers: { types: ["branches"] } } })
    expect(alone.services.map(({ name }) => name)).toEqual(["web", "orchestrator"])
  })

  test("takes the limits and the room the project gives previews", () => {
    const { previews } = config()
    const release = built({
      previews: { ...previews!, max: 5, limits: { memory: " 3G", cpu: 0.5 } },
    })

    expect(release.preview).toMatchObject({ max: 5, memory: "3G", cpu: 0.5 })
  })

  test("needs `previews`, a web service, and a domain apart from production's", () => {
    expect(() => built({ previews: undefined })).toThrow("says nothing of previews")
    expect(() => built({ services: { web: false } })).toThrow("needs the web service")

    const { previews } = config()
    const beside = config({ previews: { ...previews!, domain: "previews.example.com" } })
    expect(() => assertPreviewsApart(beside)).toThrow("previews.domain")
    expect(() => assertPreviewsApart(config())).not.toThrow()
  })
})

describe("sixb deploy --preview", () => {
  const deployConfig = `
import { appendFileSync } from "node:fs"
const record = (value) => appendFileSync(process.env.DEPLOY_RECORD, JSON.stringify(value) + "\\n")
const of = (context) => context.preview?.branch ?? "production"
const target = (location) => ({
  kind: "test",
  location,
  listenAddress: () => ({ host: "127.0.0.1", port: 3001 }),
  async deploy(release, source, context) {
    record({ deploy: of(context), commit: source.commit, ref: source.ref, copy: release.env.SIXB_BRANCH_COPY })
    if (process.env.DEPLOY_FAIL) throw new Error("the build broke")
  },
  async status(context) {
    return { release: { commit: "abc", ref: of(context), deployedAt: new Date().toISOString(), deployedBy: "ci" }, running: true, processes: [] }
  },
  async logs(options, context) { options.write("logs of " + of(context) + " on " + location) },
  async control() {},
  async check(release, context) {
    record({ check: of(context), copy: release.env.SIXB_BRANCH_COPY })
    const blocked = context.preview && process.env.DEPLOY_BLOCK
    return blocked
      ? [{ id: "previews", label: "Previews", status: "fail", detail: "3 already run" }]
      : [{ id: "ssh", label: "SSH", status: "ok", detail: location }]
  },
  async destroy(context) { record({ destroy: of(context) }) },
  async previews() {
    if (process.env.PREVIEWS_FAIL) throw new Error("[SshTarget] Could not connect to previews@server.")
    return [{ branch: "feature/pricing", namespace: "pricing", release: { commit: "def", ref: "feature/pricing", deployedAt: new Date().toISOString(), deployedBy: "ci" } }]
  },
})
export default {
  name: "northline",
  domain: "example.com",
  target: target("sixb@server"),
  previews: { target: target("previews@server"), domain: "shop-previews.dev" },
}
`

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "sixb-deploy-preview-"))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const author = { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com" }
    const committer = { GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" }
    const child = Bun.spawn(["git", ...args], {
      cwd,
      env: { ...process.env, ...author, ...committer },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed`)
    return stdout.trim()
  }

  type Answer = (call: string) => Response | undefined

  /**
   * A project whose `feature/churn` is one commit ahead of the `main` checked out, and a production
   * that answers its preview's routes. What the target and production are asked goes to one record.
   */
  async function project(answer: Answer = () => undefined) {
    const root = await tempDir()
    const recordPath = join(await tempDir(), "record.jsonl")
    await git(root, "init", "--quiet", "--initial-branch=main")
    await writeFile(join(root, "package.json"), '{"packageManager":"bun@1.4.2"}')
    await writeFile(join(root, "sixb.deploy.ts"), deployConfig)
    await git(root, "add", ".")
    await git(root, "commit", "--quiet", "-m", "init")
    await git(root, "checkout", "--quiet", "-b", BRANCH)
    await writeFile(join(root, "churn.ts"), "export {}\n")
    await git(root, "add", ".")
    await git(root, "commit", "--quiet", "-m", "churn")
    const commit = await git(root, "rev-parse", "HEAD")
    await git(root, "checkout", "--quiet", "main")

    const production = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url)
        const call = `${request.method} ${pathname}`
        const sent = request.method === "POST" ? await request.json() : undefined
        await appendFile(
          recordPath,
          `${JSON.stringify({ call, sent: sent ?? { name: searchParams.get("name") } })}\n`
        )
        const said = answer(call)
        if (said) return said
        if (call === "POST /api/branches/previews/open") {
          return Response.json({ status: "open", opened: OPENED })
        }
        return Response.json({}, { status: request.method === "DELETE" ? 200 : 201 })
      },
    })
    cleanups.push(async () => production.stop(true))

    const records = async () =>
      (await readFile(recordPath, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    const run = (command: () => Promise<unknown>, env: Record<string, string> = {}) =>
      runInProcess(() => {
        Object.assign(process.env, {
          DEPLOY_RECORD: recordPath,
          SIXB_API_URL: `http://127.0.0.1:${production.port}`,
          SIXB_API_TOKEN: "ci",
          ...env,
        })
        return command()
      })
    return { root, commit, records, run }
  }

  /** The order of what was asked, by target operation or route. */
  function order(records: readonly Record<string, unknown>[]): string[] {
    return records.map(
      ({ call, deploy, check, destroy }) =>
        (call as string | undefined) ??
        (deploy ? "deploy" : check ? "check" : destroy ? "destroy" : "unknown")
    )
  }

  test("checks the target, opens the copy, ships the branch's commit on it, then reports it", async () => {
    const { root, commit, records, run } = await project()

    const result = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }))

    expect(result.error).toBeUndefined()
    expect(result.output).toContain(`Preview of ${BRANCH} deployed`)
    expect(result.output).toContain(OPENED.url)
    const asked = await records()
    expect(order(asked)).toEqual([
      "check",
      "POST /api/branches",
      "POST /api/branches/previews/open",
      "deploy",
      "POST /api/branches/previews/deployed",
    ])
    // The branch's own commit, whatever is checked out, as CI's checkout of a push.
    expect(asked[3]).toEqual({ deploy: BRANCH, commit, ref: BRANCH, copy: COPY })
    expect(asked[4]?.sent).toEqual({ name: BRANCH, commit })
  })

  test("waits for a copy production still makes, saying so once", async () => {
    let asked = 0
    const copy = {
      name: COPY,
      branch: BRANCH,
      holder: { kind: "preview" },
      requestedBy: { type: "serviceAccount", id: "sva_ci" },
      data: { state: "copying", startedAt: TAKEN_AT },
      runtime: null,
      createdAt: TAKEN_AT,
      lastUsedAt: TAKEN_AT,
    }
    const { root, records, run } = await project((call) => {
      if (call !== "POST /api/branches/previews/open") return undefined
      asked += 1
      return asked < 3
        ? Response.json({ status: "waiting", copy, retryAfterMs: 1 }, { status: 202 })
        : undefined
    })

    const result = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }))

    expect(result.error).toBeUndefined()
    expect(result.output.split("Copying production's data").length - 1).toBe(1)
    expect(order(await records()).filter((call) => call.endsWith("/open"))).toHaveLength(3)
  })

  // Reproduce: open the copy before the target's checks: production then copies its data for a
  // preview the server has no room for.
  test("asks nothing of production for a preview its server can't run", async () => {
    const { root, records, run } = await project()

    const result = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }), {
      DEPLOY_BLOCK: "1",
    })

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("3 already run")
    expect(order(await records())).toEqual(["check"])
  })

  // Reproduce: report the release before `shipRelease` returns: production then signs people into a
  // preview that serves nothing.
  test("says nothing to production of a release that failed", async () => {
    const { root, records, run } = await project()

    const result = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }), {
      DEPLOY_FAIL: "1",
    })

    expect(result.exitCode).toBe(1)
    expect(result.output).toContain("the build broke")
    expect(order(await records()).at(-1)).toBe("deploy")
  })

  test("takes a new copy with --refresh, once the preview is off the last one", async () => {
    const { root, records, run } = await project()

    const result = await run(() => runDeployPreview({ branch: BRANCH, refresh: true, cwd: root }))

    expect(result.error).toBeUndefined()
    expect(order(await records())).toEqual([
      "check",
      "destroy",
      "DELETE /api/branches/previews",
      "POST /api/branches",
      "POST /api/branches/previews/open",
      "deploy",
      "POST /api/branches/previews/deployed",
    ])
  })

  // Production and `sixb.deploy.ts` may disagree on the domain until production is deployed: the
  // preview would answer where nobody is signed in.
  test("ships nothing when production expects the preview somewhere else", async () => {
    const { root, records, run } = await project((call) =>
      call.endsWith("/open")
        ? Response.json({
            status: "open",
            opened: { ...OPENED, url: `https://${NAMESPACE}.old-previews.dev` },
          })
        : undefined
    )

    const result = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }))

    expect(String(result.error)).toContain("old-previews.dev")
    expect(errorRemediation(result.error)).toContain("Deploy production")
    expect(order(await records())).not.toContain("deploy")
  })

  test("names a branch that isn't here, and how CI signs in", async () => {
    const { root, run } = await project()

    const unknown = await run(() => runDeployPreview({ branch: "feature/none", cwd: root }))
    expect(String(unknown.error)).toContain("There is no git branch 'feature/none'")

    const signedOut = await run(() => runDeployPreview({ branch: BRANCH, cwd: root }), {
      SIXB_API_TOKEN: "",
    })
    expect(errorRemediation(signedOut.error)).toContain("set SIXB_API_URL and SIXB_API_TOKEN")
  })

  test("plans without asking anyone, and shows no login", async () => {
    const { root, records, run } = await project()

    const result = await run(() =>
      runDeployPreview({ branch: BRANCH, dryRun: true, json: true, cwd: root })
    )

    const release = JSON.parse(result.output) as DeployRelease
    expect(release.preview?.branch).toBe(BRANCH)
    expect(release.env).not.toHaveProperty("SIXB_BRANCH_KEY")
    expect(await records()).toEqual([])
  })

  // Reproduce: swap the two calls in `takeDown`: a copy is then dropped under the processes on it.
  test("--destroy-preview takes the processes down, then the copy", async () => {
    const { root, records, run } = await project()

    const result = await run(() => runDestroyPreview({ branch: BRANCH, cwd: root }))

    expect(result.error).toBeUndefined()
    expect(result.output).toContain(`Preview of ${BRANCH} taken down`)
    const asked = await records()
    expect(order(asked)).toEqual(["destroy", "DELETE /api/branches/previews"])
    expect(asked[1]?.sent).toEqual({ name: BRANCH })
  })

  test("status lists the previews; status and logs of one answer for it alone", async () => {
    const { root, run } = await project()

    const all = await run(() => runDeployStatus({ cwd: root }))
    expect(all.output).toContain("northline is running")
    expect(all.output).toContain("feature/pricing")

    const one = await run(() => runDeployStatus({ preview: BRANCH, cwd: root }))
    expect(one.output).toContain(`The preview of ${BRANCH} is running`)
    expect(one.output).not.toContain("feature/pricing")

    const logs = await run(() => runDeployLogs({ preview: BRANCH, cwd: root }))
    expect(logs.output).toContain(`logs of ${BRANCH} on previews@server`)
  })

  // Reproduce: let `runningPreviews` (`commands/deploy.ts`) throw: nothing says how production does.
  test("status answers for production while the previews' account does not", async () => {
    const { root, run } = await project()
    const unreachable = { PREVIEWS_FAIL: "1" }

    const shown = await run(() => runDeployStatus({ cwd: root }), unreachable)
    expect(shown.error).toBeUndefined()
    expect(shown.output).toContain("northline is running")
    expect(shown.output).toContain(
      "Previews unknown: [SshTarget] Could not connect to previews@server."
    )

    const { output } = await run(() => runDeployStatus({ json: true, cwd: root }), unreachable)
    expect(JSON.parse(output)).toMatchObject({
      running: true,
      previews: [],
      previewsError: "[SshTarget] Could not connect to previews@server.",
    })
  })

  test("check covers production, then its previews", async () => {
    const { root, records, run } = await project()

    const passed = await run(() => runDeployCheck({ cwd: root }))
    expect(passed.error).toBeUndefined()
    expect(passed.exitCode ?? 0).toBe(0)
    expect(passed.output).toContain("sixb deploy --preview <branch>")
    // As one already there: a full server still updates it.
    expect((await records()).map(({ check }) => check)).toEqual(["production", "feature/pricing"])

    const blocked = await run(() => runDeployCheck({ json: true, cwd: root }), {
      DEPLOY_BLOCK: "1",
    })
    expect(blocked.exitCode).toBe(1)
    expect(JSON.parse(blocked.output)).toContainEqual(
      expect.objectContaining({ id: "previews.previews", status: "fail" })
    )
  })
})

describe("the command line", () => {
  test("takes a preview's branch on deploy and what acts on a deployment", () => {
    expect(parseCliArgs(["deploy", "--preview", BRANCH, "--refresh"])).toMatchObject({
      id: "deploy",
      options: { preview: BRANCH, refresh: true },
    })
    expect(parseCliArgs(["deploy", "--destroy-preview", BRANCH])).toMatchObject({
      options: { "destroy-preview": BRANCH },
    })
    expect(parseCliArgs(["deploy", "logs", "web", "--preview", BRANCH])).toMatchObject({
      id: "deploy:logs",
      options: { preview: BRANCH },
    })
    expect(parseCliArgs(["deploy", "restart", "--preview", BRANCH])).toMatchObject({
      id: "deploy:restart",
      options: { preview: BRANCH },
    })
  })

  // Reproduce: drop `misusedDeployOption`: the first deploys production, the others are ignored.
  test.each([
    [["--refresh"], "--refresh requires --preview."],
    [["--destroy-preview", BRANCH, "--preview", BRANCH], "--preview cannot be used together"],
    [["--destroy-preview", BRANCH, "--dry-run"], "--dry-run cannot be used together"],
    [["--destroy-preview", BRANCH, "--ref", "main"], "--ref cannot be used together"],
    [["--destroy-preview", BRANCH, "--refresh"], "--refresh requires --preview."],
  ])("refuses deploy %j", (args, message) => {
    expect(() => parseCliArgs(["deploy", ...args])).toThrow(message)
  })

  // `--preview` names a file on `sixb env init`, and `--refresh` a copy of one's own on `sixb dev`.
  test("says what its options mean here", () => {
    const help = JSON.stringify(parseCliArgs(["deploy", "--help"]))

    expect(help).toContain("--preview <branch>")
    expect(help).not.toContain("--preview <file>")
    expect(JSON.stringify(parseCliArgs(["env", "init", "--help"]))).toContain("--preview <file>")
  })
})
