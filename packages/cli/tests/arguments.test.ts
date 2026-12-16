import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { CliError, runApiCommand } from "../src"

const CONNECTION = ["--api-url", "http://unused.test"]

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
let stdoutSpy: ReturnType<typeof spyOn<typeof process.stdout, "write">>

beforeEach(() => {
  fetchSpy = spyOn(globalThis, "fetch")
  stdoutSpy = spyOn(process.stdout, "write")
})

afterEach(() => {
  fetchSpy.mockRestore()
  stdoutSpy.mockRestore()
})

// Regression proof: run this file against the parent revision of the parser fix.
// Duplicate options reach fetch, and trailing --help is treated as an object id.
describe("instance command argument admission", () => {
  test.each(
    [
      ["actions", "request", "example", "--run-id", "first", "--run-id", "second"],
      ["objects", "list", "--limit", "1", "--limit", "2"],
      ["objects", "inspect", "Customer", "alice", "--depth", "1", "--depth", "2"],
      ["objects", "links", "Customer", "alice", "--link", "a", "--link", "b"],
      ["objects", "get", "Customer", "alice", "--unknown"],
      ["ontology", "get", "--unknown"],
      ["ontology", "retry-vectors"],
      ["actions", "get", "--unknown"],
      ["workflows", "get", "--unknown"],
      ["action-runs", "get", "--unknown"],
      ["telemetry", "latest", "Customer", "alice", "--unknown"],
      ["objects", "list", "--type", "--limit", "2"],
    ].map((args) => ({ args }))
  )("rejects invalid arguments before HTTP or file reads: %j", async ({ args }) => {
    fetchSpy.mockResolvedValue(Response.json({ ok: true }))
    stdoutSpy.mockImplementation(() => true)
    let caught: unknown
    try {
      await runApiCommand([...CONNECTION, ...args])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CliError)
    expect(caught).toMatchObject({ body: { code: "invalid_arguments" }, exitCode: 2 })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test("rejects duplicate file options before opening either file", async () => {
    fetchSpy.mockResolvedValue(Response.json({ ok: true }))
    stdoutSpy.mockImplementation(() => true)
    await expect(
      runApiCommand([
        ...CONNECTION,
        ...["objects", "query", "--file", "missing.json", "--file", "also-missing.json"],
      ])
    ).rejects.toMatchObject({
      body: { code: "invalid_arguments", message: "--file may only be provided once." },
      exitCode: 2,
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test.each(
    [
      ["objects", "get", "Customer", "alice", "--help"],
      ["objects", "inspect", "Customer", "alice", "--help"],
      ["actions", "request", "example", "--file", "missing.json", "--help"],
      ["workflows", "start", "example", "--file", "missing.json", "--help"],
      ["files", "upload", "missing.file", "--help"],
      ["ontology", "get", "Customer", "--help"],
      ["telemetry", "latest", "Customer", "alice", "temperature", "-h"],
      ["action-runs", "get", "run", "--help"],
    ].map((args) => ({ args }))
  )("prints trailing help without effects: %j", async ({ args }) => {
    fetchSpy.mockResolvedValue(Response.json({ ok: true }))
    stdoutSpy.mockImplementation(() => true)
    await runApiCommand(args)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(stdoutSpy).toHaveBeenCalled()
    expect(stdoutSpy.mock.calls[0]?.[0]).toContain("Usage:")
  })

  test("keeps option-looking ids after the separator literal", async () => {
    fetchSpy.mockResolvedValue(Response.json({ objects: [] }))
    stdoutSpy.mockImplementation(() => true)
    await runApiCommand([
      ...CONNECTION,
      ...["objects", "get", "Customer", "--", "--help", "--profile"],
    ])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const body = fetchSpy.mock.calls[0]?.[1]?.body
    expect(typeof body).toBe("string")
    expect(JSON.parse(String(body)).query.refs).toEqual([
      { objectTypeId: "Customer", primaryId: "--help" },
      { objectTypeId: "Customer", primaryId: "--profile" },
    ])
  })

  test.each([
    [["objects", "list", "--token", "a", "--token", "b"], "--token may only be provided once."],
    [["objects", "list", "--profile"], "--profile requires a value."],
    [["objects", "list", "--profile", "--json"], "--profile requires a value."],
    [
      ["--profile", "prod", "objects", "list", "--api-url", "http://unused.test"],
      "--api-url and --profile cannot be used together.",
    ],
    [["--profile", "prod"], "Connection flags go with a command: sixb status --profile <name>."],
  ])("refuses connection flags %j", async (args, message) => {
    const error = await runApiCommand(args).catch((error: unknown) => error)
    expect(error).toMatchObject({ body: { code: "invalid_arguments", message }, exitCode: 2 })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test.each([
    [["--token", "t", "--api-url", "http://unused.test", "project", "show"]],
    [["--api-url=http://unused.test", "project", "--token=t", "show"]],
    [["project", "show", "--token", "t", "--api-url", "http://unused.test"]],
  ])("takes connection flags anywhere: %j", async (args) => {
    fetchSpy.mockResolvedValue(Response.json({ id: "p" }))
    stdoutSpy.mockImplementation(() => true)
    expect(await runApiCommand(args)).toBe(true)
    const [url, init] = fetchSpy.mock.calls[0] ?? []
    expect(String(url)).toBe("http://unused.test/api/project")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer t")
  })

  test("takes a connection flag before help and account commands", async () => {
    const output: string[] = []
    stdoutSpy.mockImplementation((chunk) => output.push(String(chunk)) > 0)
    expect(await runApiCommand(["--profile", "prod", "--help"])).toBe(true)
    expect(await runApiCommand(["--profile", "prod", "logout", "--help"])).toBe(true)
    expect(output[0]).toContain("sixb login <api-url>")
    expect(output[1]).toContain("sixb logout [--profile <name>]")
  })
})
