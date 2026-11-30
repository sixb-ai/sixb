import { afterEach, describe, expect, test } from "bun:test"
import { createInstanceApiClient, renderInstanceHelp } from "../src"
import { renderHelp } from "../src/commands/metadata"

let server: ReturnType<typeof Bun.serve> | undefined

afterEach(() => {
  server?.stop(true)
  server = undefined
})

describe("instance CLI connections", () => {
  test("the main help lists the unified commands without sandbox-only context", () => {
    expect(renderInstanceHelp()).toContain("sixb status")
    expect(renderInstanceHelp()).toContain("sixb threads")
    expect(renderInstanceHelp()).toContain("sixb memory")
    expect(renderInstanceHelp()).not.toContain("sixb context")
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
    expect(people).not.toContain("$SIXB_ONTOLOGY_DIR")

    // The agent cannot sign in or run a project's servers from its sandbox: its prompt says neither.
    const agent = renderInstanceHelp()
    expect(agent).not.toContain("sixb login")
    expect(agent).not.toContain("sixb serve")
    expect(agent).toContain("$SIXB_ONTOLOGY_DIR")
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
