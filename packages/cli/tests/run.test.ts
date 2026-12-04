import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { renderAgentCliCatalog, runApiCommand } from "../src"
import { GROUP_HELP, renderHelp } from "../src/commands/metadata"
import { createInstanceApiClient } from "../src/run"

let server: ReturnType<typeof Bun.serve> | undefined

afterEach(() => {
  server?.stop(true)
  server = undefined
})

describe("instance CLI connections", () => {
  test("the agent's command map lists status, threads and memory", () => {
    expect(renderAgentCliCatalog()).toContain("`status`")
    expect(renderAgentCliCatalog()).toContain("`threads list|get|messages|search`")
    expect(renderAgentCliCatalog()).toContain("`memory`")
  })

  // Guard proof: drop either option's check in renderAgentCliCatalog; its half fails.
  test("the agent's command map gates artifacts and workspace commands by capability", () => {
    const defaultCatalog = renderAgentCliCatalog()
    expect(defaultCatalog).toContain("`artifacts`")
    expect(defaultCatalog).not.toContain("sixb dev")
    expect(defaultCatalog.length).toBeLessThan(renderHelp().length / 2)

    const workflowCatalog = renderAgentCliCatalog({ artifacts: false, workspace: false })
    expect(workflowCatalog).not.toContain("artifacts")
    expect(workflowCatalog).not.toContain("sixb dev")

    const workspaceCatalog = renderAgentCliCatalog({ artifacts: true, workspace: true })
    expect(workspaceCatalog).toContain("`artifacts`")
    expect(workspaceCatalog).toContain("`sixb dev`, `env pull`, `check` and `typegen`")
  })

  // Reproduce: drop `|search` from the threads line in API_COMMANDS (src/commands/metadata.ts);
  // `sixb --help` then hides the command that replaced `sixb history search`.
  test("people's help lists every command each group's help describes", () => {
    const listed = listedCommands(renderHelp())
    const described = Object.entries(GROUP_HELP).flatMap(([group, help]) =>
      [...listedCommands(help)].filter((command) => command.split(" ")[0] === group)
    )

    expect(described.filter((command) => !listed.has(command))).toEqual([])
  })

  // Guard proof: drop ACCOUNT_COMMANDS or PROJECT_COMMANDS_HELP from renderHelp in
  // src/commands/metadata.ts; signing in or the project commands go missing.
  test("people's help adds signing in and the project commands to the agent's", () => {
    const people = renderHelp()
    for (const line of [
      "sixb login <api-url>",
      "sixb profile list|show|use",
      "sixb serve <role>",
    ]) {
      expect(people).toContain(line)
    }
    expect(people).toContain("sixb dev                            Run the project locally")

    // The agent cannot sign in or run a project's servers from its sandbox: its prompt says neither.
    const agent = renderAgentCliCatalog({ workspace: true })
    expect(agent).not.toContain("login")
    expect(agent).not.toContain("serve")
  })

  // Reproduce: drop the leading-connection-flag branch from runApiCommand (src/cli.ts); the command
  // reads as unknown, and a project's sixb is handed `--api-url` as its command.
  test("runs an API command named after the connection flags, and helps with account commands", async () => {
    const paths: string[] = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        paths.push(new URL(request.url).pathname)
        return Response.json({ id: "flagged-project" })
      },
    })
    const output: string[] = []
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output.push(String(chunk))
      return true
    })
    try {
      const apiUrl = `http://127.0.0.1:${server.port}`
      expect(await runApiCommand(["--api-url", apiUrl, "project", "show"])).toBe(true)
      expect(await runApiCommand([`--api-url=${apiUrl}`, "project", "show"])).toBe(true)
      // A connection flag before a project command is the project's to refuse.
      expect(await runApiCommand(["--api-url", apiUrl, "dev"])).toBe(false)
      for (const command of ["login", "logout", "profile"]) {
        expect(await runApiCommand(["help", command])).toBe(true)
      }
    } finally {
      stdout.mockRestore()
    }

    expect(paths).toEqual(["/api/project", "/api/project"])
    expect(output.join("")).toContain("sixb login <api-url>")
    expect(output.join("")).toContain("sixb profile list")
  })

  test("sends the configured bearer token when provided", async () => {
    const authorizations: Array<string | null> = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"))
        return Response.json({ id: "local-project" })
      },
    })

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_pat_test.secret",
    })

    expect(await client.get("/api/project")).toEqual({ id: "local-project" })
    expect(authorizations).toEqual(["Bearer sixb_pat_test.secret"])
  })

  // A branch CLI token expires or dies with a refresh of the branch: `sixb use` mints another.
  // Guard check: drop the 401 branch from `ApiClient.fetch` (`api-client.ts`).
  test("sends a refused request once more, with the token it renewed", async () => {
    const seen: Array<{ authorization: string | null; body: string }> = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const authorization = request.headers.get("authorization")
        seen.push({ authorization, body: await request.text() })
        if (authorization !== "Bearer sixb_at_new") {
          return Response.json({ error: "Unauthorized" }, { status: 401 })
        }
        return Response.json({ ok: true })
      },
    })
    let renewals = 0

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_at_old",
      renewToken: async () => {
        renewals += 1
        return "sixb_at_new"
      },
    })

    expect(await client.post("/api/objects/query", { objectTypeId: "order" })).toEqual({
      ok: true,
    })
    expect(seen).toEqual([
      { authorization: "Bearer sixb_at_old", body: '{"objectTypeId":"order"}' },
      { authorization: "Bearer sixb_at_new", body: '{"objectTypeId":"order"}' },
    ])
    // The next request keeps the new token: one renewal.
    await client.get("/api/project")
    expect(renewals).toBe(1)
  })

  // `objects inspect --full` sends its requests at once: one renewal serves them all.
  // Guard check: call `renewToken` directly in `ApiClient.fetch` (`api-client.ts`).
  test("renews once for requests refused together", async () => {
    // The renewal ends only once every request was refused: none of them may start another.
    let refused = 0
    let allRefused!: () => void
    const together = new Promise<void>((resolve) => {
      allRefused = resolve
    })
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        if (request.headers.get("authorization") === "Bearer sixb_at_new") {
          return Response.json({ ok: true })
        }
        refused += 1
        if (refused === 3) allRefused()
        return Response.json({ error: "Unauthorized" }, { status: 401 })
      },
    })
    let renewals = 0

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_at_old",
      renewToken: async () => {
        renewals += 1
        await together
        return "sixb_at_new"
      },
    })

    const project = () => client.get("/api/project")
    expect(await Promise.all([project(), project(), project()])).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ])
    expect(renewals).toBe(1)
  })

  // A large upload streams its body: nothing to send again.
  test("sends no streamed body twice", async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
    })
    let renewals = 0

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_at_old",
      renewToken: async () => {
        renewals += 1
        return "sixb_at_new"
      },
    })

    const body = new Blob(["bytes"]).stream()
    expect(
      await client.put("/api/files/x", body, 5).catch((error: unknown) => error)
    ).toMatchObject({ body: { status: 401 } })
    expect(renewals).toBe(0)
  })

  test("renews a refused token once, then says the API refused it", async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: "Unauthorized" }, { status: 401 }),
    })
    let renewals = 0

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_at_old",
      renewToken: async () => {
        renewals += 1
        return `sixb_at_${renewals}`
      },
    })

    expect(await client.get("/api/project").catch((error: unknown) => error)).toMatchObject({
      body: { status: 401, message: "Unauthorized" },
    })
    expect(renewals).toBe(1)
  })

  // A proxy in front of the API, a branch's preview say, answers in words, not JSON.
  test("says a short plain-text answer as the error's message", async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          "This branch is running on Ada's computer. It comes back here when they stop.",
          {
            status: 503,
            headers: { "content-type": "text/plain;charset=utf-8" },
          }
        ),
    })

    const client = createInstanceApiClient({ baseUrl: `http://127.0.0.1:${server.port}` })

    expect(await client.get("/api/project").catch((error: unknown) => error)).toMatchObject({
      body: {
        code: "http_error",
        status: 503,
        message: "This branch is running on Ada's computer. It comes back here when they stop.",
      },
    })
  })

  test("omits authorization when no token is configured", async () => {
    const authorizations: Array<string | null> = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"))
        return Response.json({ id: "sandbox-project" })
      },
    })

    const client = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
    })

    expect(await client.get("/api/project")).toEqual({ id: "sandbox-project" })
    expect(authorizations).toEqual([null])
  })
})

/** `sixb threads list|get ...` lists `threads`, `threads list` and `threads get`. */
function listedCommands(help: string): Set<string> {
  const listed = new Set<string>()
  for (const line of help.split("\n")) {
    const [, group, subcommands] = /^\s*sixb ([a-z][\w-]*)(?: ([a-z][\w|-]*))?/.exec(line) ?? []
    if (!group) continue
    listed.add(group)
    for (const subcommand of subcommands?.split("|") ?? []) listed.add(`${group} ${subcommand}`)
  }
  return listed
}
