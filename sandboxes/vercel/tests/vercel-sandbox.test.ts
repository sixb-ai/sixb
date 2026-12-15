import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { SandboxError, SandboxNotRunningError, SandboxRequestRefusedError } from "@sixb/core"
import { runSandboxFileReadsContractSuite } from "@sixb/core/testing"
import { APIError } from "@vercel/sandbox"
import type {
  VercelCommandClient,
  VercelCommandFinishedClient,
  VercelRunCommandParams,
  VercelSandboxClient,
} from "../src/vercel-sandbox"
import {
  COMMAND_MARKER,
  KEEP_ALIVE_EXTENSION_MS,
  KEEP_ALIVE_IDLE_MS,
  KEEP_ALIVE_INTERVAL_MS,
  KEEP_ALIVE_MARGIN_MS,
  KILLED_COMMAND_GRACE_MS,
  VERCEL_MAX_COMMAND_TIMEOUT_MS,
  VercelSandbox,
} from "../src/vercel-sandbox"
import {
  DEFAULT_VERCEL_SANDBOX_RUNTIME,
  type VercelCreateSandbox,
  VercelSandboxFactory,
} from "../src/vercel-sandbox-factory"
import { fixture } from "./vercel-sdk-fixture"

// Over the SDK, with a fake transport that keeps what is written.
runSandboxFileReadsContractSuite("VercelSandbox file reads (ephemeral)", {
  createFactory: () => fixture().factory,
})
runSandboxFileReadsContractSuite("VercelSandbox file reads (persistent)", {
  createFactory: () => {
    const { factory } = fixture()
    return {
      create: (options) => factory.create({ ...options, persistence: { name: "workspace-1" } }),
    }
  },
})

/** Let pending promise callbacks run: under fake timers, a command starts before its timer does. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

class FakeFinished implements VercelCommandFinishedClient {
  constructor(
    readonly exitCode: number,
    private readonly out = "stdout-from-vercel",
    private readonly err = "stderr-from-vercel"
  ) {}

  async stdout(): Promise<string> {
    return this.out
  }

  async stderr(): Promise<string> {
    return this.err
  }
}

class FakeCommand implements VercelCommandClient {
  killed = false
  private release: ((value: VercelCommandFinishedClient) => void) | undefined

  constructor(
    private readonly waitForKill = false,
    /** False for a command whose child outlives the kill and keeps its output open. */
    private readonly endsWhenKilled = true,
    readonly marker?: string
  ) {}

  async wait(): Promise<VercelCommandFinishedClient> {
    if (!this.waitForKill) {
      return new FakeFinished(0)
    }
    if (this.killed) {
      return new FakeFinished(137, "", "killed")
    }
    return await new Promise<VercelCommandFinishedClient>((resolve) => {
      this.release = resolve
    })
  }

  async kill(): Promise<void> {
    this.killed = true
    if (this.endsWhenKilled) this.release?.(new FakeFinished(137, "", "killed"))
  }
}

class FakeVercelClient implements VercelSandboxClient {
  readonly commands: VercelRunCommandParams[] = []
  readonly writes: {
    readonly path: string
    readonly content: string | Uint8Array
    readonly mode?: number
  }[][] = []
  readonly commandHandles: FakeCommand[] = []
  stopCalls = 0
  deleteCalls = 0
  status = "running"
  nextCommandWaitsForKill = false
  nextCommandOutlivesKill = false
  /** Holds the next command's start, as a request still on its way to the sandbox. */
  nextStart: Promise<void> | undefined
  /** What the next runCommand and writeFiles throw, as Vercel answers a sandbox it stopped. */
  failWith: unknown

  constructor(
    readonly name = "vercel-sandbox-1",
    readonly cwd = "/vercel/sandbox"
  ) {}

  runCommand(
    params: VercelRunCommandParams & { readonly detached: true }
  ): Promise<VercelCommandClient>
  runCommand(params: VercelRunCommandParams): Promise<VercelCommandFinishedClient>
  async runCommand(
    params: VercelRunCommandParams
  ): Promise<VercelCommandClient | VercelCommandFinishedClient> {
    this.commands.push(params)
    if (this.failWith) throw this.failWith
    // Simulate killMarkedProcesses terminating the matching streaming command.
    const markerArg = params.args?.find((arg) => arg.startsWith(`${COMMAND_MARKER}=`))
    if (params.cmd === "sh" && markerArg) {
      const targetMarker = markerArg.slice(`${COMMAND_MARKER}=`.length)
      for (const handle of this.commandHandles) {
        if (handle.marker === targetMarker) await handle.kill()
      }
      return new FakeFinished(0, "", "")
    }

    const start = this.nextStart
    this.nextStart = undefined
    await start
    const command = new FakeCommand(
      this.nextCommandWaitsForKill,
      !this.nextCommandOutlivesKill,
      params.env?.[COMMAND_MARKER]
    )
    this.nextCommandWaitsForKill = false
    this.nextCommandOutlivesKill = false
    this.commandHandles.push(command)
    if (params.detached) return command
    return await command.wait()
  }

  async writeFiles(
    files: readonly {
      readonly path: string
      readonly content: string | Uint8Array
      readonly mode?: number
    }[]
  ): Promise<void> {
    if (this.failWith) throw this.failWith
    this.writes.push([...files])
  }

  async stop(): Promise<void> {
    this.status = "stopped"
    this.stopCalls += 1
  }

  async delete(): Promise<void> {
    this.deleteCalls += 1
  }
}

/** A client whose session ends at `expiresAt`, extended as Vercel extends it. */
class ExpiringClient extends FakeVercelClient {
  readonly extensions: number[] = []
  /** What the next extension throws. */
  extendFailure: unknown

  constructor(public expiresAt: Date) {
    super()
  }

  readonly extendTimeout = async (durationMs: number): Promise<void> => {
    this.extensions.push(durationMs)
    if (this.extendFailure) throw this.extendFailure
    this.expiresAt = new Date(this.expiresAt.getTime() + durationMs)
  }
}

// Nothing extended a session while a turn ran: a long turn outlived its VM, and every later
// command failed. These drive the keepalive with fake timers.
describe("VercelSandbox keepalive", () => {
  const NOW = new Date("2026-11-17T19:00:00Z")

  /** A client whose session ends `minutes` from now. */
  function expiringIn(minutes: number): ExpiringClient {
    return new ExpiringClient(new Date(NOW.getTime() + minutes * 60_000))
  }

  /**
   * Let `minutes` of checks run, and each extension they started settle. One through the real SDK
   * takes more callbacks than a fake client: `turns` of them per minute.
   */
  async function pass(minutes: number, turns = 20): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      jest.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS)
      for (let turn = 0; turn < turns; turn++) await Promise.resolve()
    }
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  // Removal proof: drop startKeepAlive from the constructor; the session is never extended.
  test("extends a session that is about to end, until the sandbox stops", async () => {
    const client = expiringIn(5)
    const sandbox = new VercelSandbox({ client })

    await pass(1)
    expect(client.extensions).toEqual([KEEP_ALIVE_EXTENSION_MS])

    // Plenty left: nothing to do.
    await pass(1)
    expect(client.extensions).toHaveLength(1)

    await sandbox.stop()
    await pass(60)
    expect(client.extensions).toHaveLength(1)
  })

  // A run its worker lost never stops its persistent sandbox: extended for as long as the handle
  // lived, its VM ran to the plan's maximum, and the thread could not resume it meanwhile.
  // Removal proof: drop the idle branch in keepAlive; the unused session is extended for hours.
  test("lets an unused session end, and keeps it alive again once used", async () => {
    const client = expiringIn(5)
    const sandbox = new VercelSandbox({ client, keepAliveIdleMs: KEEP_ALIVE_IDLE_MS })

    await pass(3 * 60)
    const whileIdle = client.extensions.length
    expect(whileIdle * KEEP_ALIVE_EXTENSION_MS).toBeLessThanOrEqual(KEEP_ALIVE_IDLE_MS)

    // Used again before Vercel ended it: kept alive at once.
    client.expiresAt = new Date(Date.now() + 60_000)
    await sandbox.runCommand("echo", ["back"])
    await settle()
    expect(client.extensions).toHaveLength(whileIdle + 1)
  })

  // An ephemeral sandbox is destroyed by its run, which may wait an hour on sub-agents working in
  // sandboxes of their own. Removal proof: apply the idle bound when `keepAliveIdleMs` is absent;
  // the waiting run's session ends under it.
  test("keeps an ephemeral sandbox's session alive while it is open, however long unused", async () => {
    const client = expiringIn(5)
    new VercelSandbox({ client })

    await pass(3 * 60)

    expect(client.expiresAt.getTime()).toBeGreaterThan(Date.now())
  })

  // Removal proof: drop `this.inFlight.size === 0 &&` from keepAlive; the session ends under a
  // background command that runs for hours without another call.
  test("keeps the session alive while a command runs, however long", async () => {
    const client = expiringIn(5)
    client.nextCommandWaitsForKill = true
    const sandbox = new VercelSandbox({ client, keepAliveIdleMs: KEEP_ALIVE_IDLE_MS })

    const running = sandbox.runCommand("bun", ["dev"])
    await settle()
    await pass(3 * 60)

    // Each extension adds 15 minutes, asked for once fewer than 5 are left.
    expect(client.extensions.length).toBeGreaterThanOrEqual(12)
    expect(client.expiresAt.getTime()).toBeGreaterThan(Date.now())

    await sandbox.stop()
    await running
  })

  // The model reads a long command's output and thinks before its next call. Removal proof: drop
  // the markUsed at the end of runCommand; idle counts from the command's start, and the session
  // ends right after a long build.
  test("counts a command's end as use", async () => {
    const client = expiringIn(5)
    client.nextCommandWaitsForKill = true
    const sandbox = new VercelSandbox({ client, keepAliveIdleMs: KEEP_ALIVE_IDLE_MS })

    const build = sandbox.runCommand("bun", ["run", "build"], { timeout: 2 * KEEP_ALIVE_IDLE_MS })
    await settle()
    await pass((2 * KEEP_ALIVE_IDLE_MS) / KEEP_ALIVE_INTERVAL_MS)
    await build

    // Twenty minutes later, with no other call: still kept alive.
    const before = client.extensions.length
    await pass(20)
    expect(client.extensions.length).toBeGreaterThan(before)
    expect(client.expiresAt.getTime()).toBeGreaterThan(Date.now())
  })

  // Removal proof: drop the isSessionStopped branch in extensionFailed; the next command reaches
  // Vercel.
  test("a session Vercel ended stops the sandbox, so the next call fails at once", async () => {
    const client = expiringIn(2)
    client.extendFailure = new APIError(new Response(null, { status: 410 }), {
      json: { error: { code: "sandbox_stopped" } },
    })
    const sandbox = new VercelSandbox({ client })

    await pass(1)

    expect(sandbox.status).toBe("stopped")
    const error = await sandbox.runCommand("echo", ["hi"]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SandboxNotRunningError)
    expect(client.commands).toHaveLength(0)
  })

  test("stops asking once Vercel will not extend further, and keeps running", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const client = expiringIn(2)
      client.extendFailure = new APIError(new Response(null, { status: 400 }), {
        json: { error: { code: "bad_request", message: "exceeds the plan's maximum" } },
      })
      const sandbox = new VercelSandbox({ client })

      await pass(3)

      expect(client.extensions).toHaveLength(1)
      expect(sandbox.status).toBe("running")
      expect(String(warn.mock.calls[0]?.[0])).toContain("would not extend the session")
    } finally {
      warn.mockRestore()
    }
  })

  // A 429 once read as Vercel's final word: one rate-limited minute and the session expired
  // mid-turn. Removal proof: treat 429 as a refusal in `refusal`; the 429 case asks once.
  test.each([
    ["a server error", 500],
    ["a rate limit", 429],
  ])("tries again at the next check after %s", async (_label, status) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const client = expiringIn(2)
      client.extendFailure = new APIError(new Response(null, { status }), { json: {} })
      new VercelSandbox({ client })

      await pass(1)
      client.extendFailure = undefined
      await pass(1)

      expect(client.extensions).toHaveLength(2)
      expect(client.expiresAt.getTime()).toBeGreaterThan(Date.now() + KEEP_ALIVE_MARGIN_MS)
      expect(String(warn.mock.calls[0]?.[0])).toContain("trying again")
    } finally {
      warn.mockRestore()
    }
  })

  // The sandboxes a factory creates and resumes reach Vercel's session through the SDK. Removal
  // proof: drop `expiresAt` from createVercelSandbox or bindPersistentSandbox; that case never
  // extends.
  test.each([
    ["an ephemeral sandbox", undefined],
    ["a persistent sandbox", { name: "workspace-1" }],
  ])("%s extends its session through the SDK", async (_label, persistence) => {
    const f = fixture()
    f.startSessionsNow()
    const sandbox = await f.factory.create(persistence ? { persistence } : {})
    const extensions = () =>
      f.requests.filter((request) => request.path.includes("/extend-timeout"))

    // Vercel's 60-second default session: extended at the first check, then not again.
    await pass(2, 200)

    expect(extensions()).toHaveLength(1)
    expect(extensions()[0]?.body).toEqual({ duration: KEEP_ALIVE_EXTENSION_MS })

    await sandbox.stop().catch(() => {})
  })

  // Removal proof: drop `keepAliveIdleMs` from bindPersistentSandbox; the unused persistent
  // session is extended for as long as the handle lives.
  test("a persistent sandbox left unused lets its session end", async () => {
    const f = fixture()
    f.startSessionsNow()
    const sandbox = await f.factory.create({ persistence: { name: "workspace-1" } })
    const extensions = () =>
      f.requests.filter((request) => request.path.includes("/extend-timeout"))

    await pass(3 * 60, 200)

    // Kept alive through its first half hour, then left to end.
    expect(extensions().length * KEEP_ALIVE_EXTENSION_MS).toBeLessThanOrEqual(
      KEEP_ALIVE_IDLE_MS + KEEP_ALIVE_EXTENSION_MS
    )

    await sandbox.stop().catch(() => {})
  })
})

describe("VercelSandbox", () => {
  // Regression check: replace cwd resolution in runCommand with
  // `options.cwd ?? this.workingDirectory`; the relative-path cases must fail.
  test.each([
    ["omitted", undefined, undefined, "/vercel/sandbox"],
    ["dot", "/workspace/custom-run", ".", "/workspace/custom-run"],
    ["nested", "/workspace/custom-run", "nested", "/workspace/custom-run/nested"],
    ["normalized", undefined, "./nested/../other", "/vercel/sandbox/other"],
    ["absolute", "/workspace/custom-run", "/tmp", "/tmp"],
  ] as const)("runCommand resolves %s cwd against the working directory", async (_label, workingDirectory, cwd, expected) => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client, workingDirectory })

    await sandbox.runCommand("pwd", [], { cwd })

    expect(client.commands[0].cwd).toBe(expected)
  })

  test("runCommand forwards cwd/env/timeout and maps output", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client, env: { A: "factory" }, timeout: 5_000 })

    const result = await sandbox.runCommand("bash", ["-lc", "echo hi"], {
      cwd: "/tmp",
      env: { B: "call" },
      timeout: 123,
    })

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "stdout-from-vercel",
      stderr: "stderr-from-vercel",
    })
    expect(client.commands[0]).toEqual({
      cmd: "bash",
      args: ["-lc", "echo hi"],
      cwd: "/tmp",
      env: { A: "factory", B: "call", [COMMAND_MARKER]: expect.any(String) },
      signal: expect.any(AbortSignal),
      timeoutMs: 123,
    })
  })

  test("writeFiles materializes paths within workingDirectory", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client })

    await sandbox.writeFiles([
      { path: `${sandbox.workingDirectory}/a.txt`, contents: "a", mode: 0o644 },
      { path: "nested/b.txt", contents: new Uint8Array([1, 2]) },
    ])

    expect(client.writes[0]).toEqual([
      { path: "/vercel/sandbox/a.txt", content: "a", mode: 0o644 },
      { path: "/vercel/sandbox/nested/b.txt", content: new Uint8Array([1, 2]) },
    ])
    await expect(sandbox.writeFiles([{ path: "/etc/passwd", contents: "nope" }])).rejects.toThrow(
      "escapes"
    )
  })

  test("timeout kills the remote command and marks the result", async () => {
    const client = new FakeVercelClient()
    client.nextCommandWaitsForKill = true
    const sandbox = new VercelSandbox({ client })

    const result = await sandbox.runCommand("sleep", ["30"], { timeout: 5 })

    expect(result.exitCode).toBe(137)
    expect(result.timedOut).toBe(true)
    expect(client.commandHandles[0].killed).toBe(true)
  })

  // Removal proof: drop killMarkedProcesses from kill(); no command kills what the shell started.
  test("timeout also kills every process the command started, by its marker", async () => {
    const client = new FakeVercelClient()
    client.nextCommandWaitsForKill = true
    const sandbox = new VercelSandbox({ client })

    await sandbox.runCommand("bash", ["-lc", "bun server.ts && echo done"], { timeout: 5 })
    await sandbox.runCommand("true")

    const marker = client.commands[0].env?.[COMMAND_MARKER]
    expect(marker).toEqual(expect.any(String))
    expect(client.commands[2].env?.[COMMAND_MARKER]).not.toBe(marker)
    const killer = client.commands[1]
    expect(killer).toMatchObject({ cmd: "sh" })
    expect(killer.detached).toBeUndefined()
    expect(killer.args?.at(-1)).toBe(`${COMMAND_MARKER}=${marker}`)
    expect(killer.env?.[COMMAND_MARKER]).toBeUndefined()
  })

  // A shell's child that outlives the kill keeps the command's output open, and Vercel reports
  // no end. Removal proof: await commandHandle.wait() without the grace race; this never settles.
  test("returns a killed command whose end never comes after a short grace", async () => {
    jest.useFakeTimers()
    try {
      const client = new FakeVercelClient()
      client.nextCommandWaitsForKill = true
      client.nextCommandOutlivesKill = true
      const sandbox = new VercelSandbox({ client })

      let settled = false
      const result = sandbox
        .runCommand("bash", ["-lc", "bun server.ts && echo done"], { timeout: 5 })
        .finally(() => {
          settled = true
        })
      await settle()
      jest.advanceTimersByTime(5)
      await settle()
      jest.advanceTimersByTime(KILLED_COMMAND_GRACE_MS - 1)
      await settle()
      expect(settled).toBe(false)
      jest.advanceTimersByTime(1)

      expect(await result).toMatchObject({ exitCode: 137, timedOut: true })
      expect(client.commandHandles[0].killed).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })

  // Removal proof: let onAbort only call kill(), which a timeout already spent; the stop waits.
  test("returns at once when stopped after a timeout already killed the command", async () => {
    jest.useFakeTimers()
    try {
      const client = new FakeVercelClient()
      client.nextCommandWaitsForKill = true
      client.nextCommandOutlivesKill = true
      const sandbox = new VercelSandbox({ client })
      const stop = new AbortController()

      const result = sandbox.runCommand("bash", ["-lc", "bun server.ts && echo done"], {
        timeout: 5,
        signal: stop.signal,
      })
      await settle()
      jest.advanceTimersByTime(5)
      await settle()
      stop.abort()

      expect(await result).toMatchObject({ exitCode: 137, timedOut: true })
    } finally {
      jest.useRealTimers()
    }
  })

  // One request starts the command and streams its output, so a stop can come while it is on its
  // way, and the kill reach the sandbox before the command does. Removal proof: give up at the
  // end of the grace without killing again; the command is left running.
  test("kills a command stopped before it started once more as it gives it up", async () => {
    jest.useFakeTimers()
    try {
      const client = new FakeVercelClient()
      client.nextCommandWaitsForKill = true
      let start = () => {}
      client.nextStart = new Promise((resolve) => {
        start = resolve
      })
      const sandbox = new VercelSandbox({ client })
      const stop = new AbortController()

      const result = sandbox.runCommand("bash", ["-lc", "bun server.ts"], { signal: stop.signal })
      await settle()
      stop.abort()
      await settle()
      start()
      await settle()
      expect(client.commandHandles[0]?.killed).toBe(false)

      jest.advanceTimersByTime(KILLED_COMMAND_GRACE_MS)
      expect(await result).toMatchObject({ exitCode: 137 })
      await settle()
      expect(client.commandHandles[0]?.killed).toBe(true)
      expect(client.commands.filter((command) => command.cmd === "sh")).toHaveLength(2)
    } finally {
      jest.useRealTimers()
    }
  })

  // Vercel stopped the session, at its time limit: the handle still reads running and each call
  // answers 410. Removal proof: drop isSessionStopped from runCommand; the error stays a generic
  // SandboxError that nothing upstream can tell from a failed command.
  test("a command Vercel refuses with sandbox_stopped stops the sandbox", async () => {
    const client = new FakeVercelClient()
    client.failWith = new APIError(new Response(null, { status: 410 }), {
      json: { error: { code: "sandbox_stopped", message: "Sandbox has stopped execution" } },
    })
    const sandbox = new VercelSandbox({ client })

    await expect(sandbox.runCommand("echo", ["hi"])).rejects.toBeInstanceOf(SandboxNotRunningError)
    expect(sandbox.status).toBe("stopped")
    await expect(sandbox.writeFiles([{ path: "a.txt", contents: "a" }])).rejects.toBeInstanceOf(
      SandboxNotRunningError
    )
    expect(client.commands).toHaveLength(1)
  })

  test("a file write Vercel refuses with sandbox_stopped stops the sandbox", async () => {
    const client = new FakeVercelClient()
    client.failWith = new APIError(new Response(null, { status: 410 }), {
      json: { error: { code: "sandbox_stopped" } },
    })
    const sandbox = new VercelSandbox({ client })

    await expect(sandbox.writeFiles([{ path: "a.txt", contents: "a" }])).rejects.toBeInstanceOf(
      SandboxNotRunningError
    )
    expect(sandbox.status).toBe("stopped")
  })

  test("any other refusal stays a failed call on a running sandbox", async () => {
    const client = new FakeVercelClient()
    client.failWith = new APIError(new Response(null, { status: 410 }), {
      json: { error: { code: "snapshot_not_found" } },
    })
    const sandbox = new VercelSandbox({ client })

    const error = await sandbox.runCommand("echo", ["hi"]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SandboxError)
    expect(error).not.toBeInstanceOf(SandboxNotRunningError)
    expect(sandbox.status).toBe("running")
  })

  // Prod, Nov 15–17: a background command asked for a 7-day timeout and Vercel answered 400 in
  // 20 ms, every time. Removal proof: pass `options.timeout` to Vercel uncapped again.
  test("caps a command's timeout at Vercel's five hours", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client })

    await sandbox.runCommand("sleep", ["1"], { timeout: 7 * 24 * 60 * 60 * 1000 })

    expect(sandbox.maxCommandTimeout).toBe(5 * 60 * 60 * 1000)
    expect(client.commands[0].timeoutMs).toBe(VERCEL_MAX_COMMAND_TIMEOUT_MS)
  })

  // A 4xx answer to a start proves the command never ran, so a caller may go on as if it had not
  // asked. Removal proof: drop the refusal branch from runCommand; the error is a plain
  // SandboxError, which a persistent workspace must treat as uncertain.
  test("a command Vercel refuses to start is a refusal that says why", async () => {
    const client = new FakeVercelClient()
    client.failWith = new APIError(new Response(null, { status: 400 }), {
      message: "Status code 400 is not ok",
      json: { error: { code: "bad_request", message: "timeout must be at most 18000000" } },
    })
    const sandbox = new VercelSandbox({ client })

    const error = await sandbox.runCommand("echo", ["hi"]).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(SandboxRequestRefusedError)
    expect((error as Error).message).toBe(
      "[Sandbox] Vercel refused the command (HTTP 400 bad_request): timeout must be at most 18000000"
    )
    expect(sandbox.status).toBe("running")
  })

  // The SDK retries a 5xx or a dropped connection, and a 429 can end those retries after an
  // attempt that started the command. Removal proof: drop `status === 429` from `refusal`; the
  // rate-limited start reads as refused, and a persistent workspace saves as if nothing ran.
  test.each([
    ["a server error", 500],
    ["a request timeout", 408],
    ["a rate limit", 429],
  ])("%s is not a refusal: the command may have started", async (_label, status) => {
    const client = new FakeVercelClient()
    client.failWith = new APIError(new Response(null, { status }), { json: {} })
    const sandbox = new VercelSandbox({ client })

    const error = await sandbox.runCommand("echo", ["hi"]).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(SandboxError)
    expect(error).not.toBeInstanceOf(SandboxRequestRefusedError)
  })

  test("a file path outside the working directory is refused before anything is sent", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client })

    await expect(
      sandbox.writeFiles([{ path: "../../etc/passwd", contents: "x" }])
    ).rejects.toBeInstanceOf(SandboxRequestRefusedError)
    expect(client.writes).toHaveLength(0)
  })

  // Removal proof: pass `detached: true` in VercelSandbox.runCommand; the SDK then makes three
  // sequential HTTP requests (POST /cmd, GET /cmd/:id?wait=true, GET /cmd/:id/logs) instead of one.
  test("runCommand streams output in one HTTP request through the SDK", async () => {
    const f = fixture()
    f.setCommandResult({ exitCode: 0, stdout: "hello\n", stderr: "warn\n" })
    const sandbox = await f.factory.create()
    const before = f.requests.length

    const result = await sandbox.runCommand("echo", ["hello"])

    expect(result).toMatchObject({ exitCode: 0, stdout: "hello\n", stderr: "warn\n" })
    const cmdRequests = f.requests
      .slice(before)
      .filter((request) => !request.path.includes("/extend-timeout"))
    expect(cmdRequests).toHaveLength(1)
    expect(cmdRequests[0]).toMatchObject({
      method: "POST",
      body: { command: "echo", args: ["hello"], wait: true, logs: true },
    })
    await sandbox.destroy()
  })

  // What the contract does not say: a read is one request. Removal proof: omit `readFile` from
  // createVercelSandbox or bindPersistentSandbox; sandbox.readFile is then undefined, and callers
  // read through commands instead.
  test.each([
    ["ephemeral", undefined],
    ["persistent", { name: "workspace-1" }],
  ] as const)("readFile reads a file in one request on %s sandboxes", async (_label, persistence) => {
    const f = fixture()
    const bytes = new Uint8Array([0, 1, 2, 254, 255])
    f.setFile("/vercel/sandbox/bin/out.bin", bytes)
    const sandbox = await f.factory.create(persistence ? { persistence } : {})
    const before = f.requests.length

    const stream = await sandbox.readFile?.("bin/out.bin")
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(bytes)

    const requests = f.requests
      .slice(before)
      .filter((request) => !request.path.includes("/extend-timeout"))
    expect(requests.map((request) => `${request.method} ${request.path.split("?")[0]}`)).toEqual([
      "POST /v2/sandboxes/sessions/session-1/fs/read",
    ])
    await sandbox.destroy()
  })

  test("stop and destroy are idempotent and reject further work", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client })

    await sandbox.stop()
    await sandbox.stop()
    expect(sandbox.status).toBe("stopped")
    expect(client.stopCalls).toBe(1)
    await expect(sandbox.runCommand("echo", ["nope"])).rejects.toBeInstanceOf(
      SandboxNotRunningError
    )

    await sandbox.destroy()
    await sandbox.destroy()
    expect(client.deleteCalls).toBe(1)
  })
})

describe("VercelSandboxFactory", () => {
  test("requires current credentials before resuming an authenticated configuration", async () => {
    const factory = new VercelSandboxFactory({
      auth: {
        authorize: async () => {
          throw new Error("must not authorize")
        },
      },
    })
    await expect(factory.resume("private-repository")).rejects.toThrow("execution-prepared")
  })
  test("prepares static source and setup once through Sixb, never native cloning", async () => {
    const client = new FakeVercelClient()
    let received: Parameters<VercelCreateSandbox>[0] | undefined
    const factory = new VercelSandboxFactory(
      {
        source: { type: "git", url: "https://example.com/app.git" },
        setup: ["prepare"],
        network: { mode: "all" },
      },
      async (params) => {
        received = params
        return client
      }
    )
    const sandbox = await factory.create()
    expect(received).not.toHaveProperty("source")
    expect(client.commands.map((command) => [command.cmd, command.args])).toEqual([
      ["git", ["clone", "--", "https://example.com/app.git", "repository"]],
      ["bash", ["-lc", "prepare"]],
    ])
    expect(sandbox.workingDirectory).toBe("/vercel/sandbox/repository")
    await sandbox.destroy()
  })

  test.each([
    true,
    false,
  ])("rejects the legacy persistent flag (%s) with migration guidance", (persistent) => {
    // Regression proof: remove assertNoLegacyPersistence; the old configuration is silently accepted.
    expect(
      () =>
        new VercelSandboxFactory({
          // @ts-expect-error Removed even when false: callers must migrate explicitly.
          persistent,
        })
    ).toThrow("Use create({ persistence: { name } })")
  })

  test("rejects a legacy per-call persistent flag without provisioning", async () => {
    let calls = 0
    const factory = new VercelSandboxFactory({}, async () => {
      calls++
      return new FakeVercelClient()
    })
    await expect(
      factory.create({
        // @ts-expect-error Persistence has one explicit named creation path.
        persistent: true,
      })
    ).rejects.toThrow("Use create({ persistence: { name } })")
    expect(calls).toBe(0)
  })

  test("builds Vercel create params and keeps Sixb command timeout separate", async () => {
    const client = new FakeVercelClient()
    let captured: unknown
    const createRemote: VercelCreateSandbox = async (params) => {
      captured = params
      return client
    }

    const factory = new VercelSandboxFactory(
      {
        credentials: { token: "tok", teamId: "team", projectId: "project" },
        env: { A: "factory" },
        timeout: 111,
        sessionTimeoutMs: 60_000,
        resources: { vcpus: 1 },
      },
      createRemote
    )

    const sandbox = await factory.create({
      env: { B: "call" },
      timeout: 222,
      network: { mode: "none" },
    })

    expect(captured).toMatchObject({
      env: { A: "factory", B: "call" },
      networkPolicy: "deny-all",
      persistent: false,
      timeout: 60_000,
      resources: { vcpus: 1 },
      runtime: DEFAULT_VERCEL_SANDBOX_RUNTIME,
      token: "tok",
      teamId: "team",
      projectId: "project",
    })
    expect((captured as { name: string }).name).toStartWith("sixb-")

    await sandbox.runCommand("echo", ["ok"])
    expect(client.commands[0].timeoutMs).toBe(222)
  })

  test("creates a configured working directory in the remote sandbox", async () => {
    const client = new FakeVercelClient()
    const factory = new VercelSandboxFactory({}, async () => client)

    const sandbox = await factory.create({ workingDirectory: "/workspace/run-1" })

    expect(sandbox.workingDirectory).toBe("/workspace/run-1")
    expect(client.commands[0]).toMatchObject({
      cmd: "mkdir",
      args: ["-p", "/workspace/run-1"],
      cwd: "/",
      env: {},
      timeoutMs: 30_000,
    })
    expect(client.commands[0].detached).toBeUndefined()
  })

  test("a client without session policy updates rejects credentials before any command", async () => {
    // Regression proof: call sandbox.setRequestCredentials?.() in create(); the clone then runs
    // unauthenticated instead of failing.
    const client = new FakeVercelClient()
    const factory = new VercelSandboxFactory({}, async () => client)

    await expect(
      factory.create({
        network: { mode: "all" },
        requestCredentials: [
          {
            origin: "https://github.com",
            path: "/acme/repo.git/info/refs",
            method: "GET",
            headers: { Authorization: "Basic secret" },
          },
        ],
        environment: { source: { type: "git", url: "https://github.com/acme/repo.git" } },
      })
    ).rejects.toThrow("[Sandbox] Vercel sandbox client cannot inject request credentials.")

    expect(client.commands).toHaveLength(0)
    expect(client.deleteCalls).toBe(1)
  })

  test("rejects snapshot configuration conflicts", async () => {
    const factory = new VercelSandboxFactory({ snapshotId: "snap_1", image: "agent:latest" })
    await expect(factory.create()).rejects.toThrow("snapshotId cannot be combined")
  })

  test("prepares a resolved environment exactly once after session settings, without native cloning", async () => {
    // Regression proof: pass defaults.source into buildCreateParams for a managed environment.
    const client = new FakeVercelClient()
    let received: Parameters<VercelCreateSandbox>[0] | undefined
    const factory = new VercelSandboxFactory(
      { source: { type: "git", url: "https://example.com/static.git" } },
      async (params) => {
        received = params
        return client
      }
    )
    const sandbox = await factory.create({
      environment: {
        source: { type: "git", url: "https://example.com/resolved.git" },
        setup: ["prepare"],
      },
      env: { APP_SETTING: "current" },
      network: { mode: "all" },
    })
    expect(received).not.toHaveProperty("source")
    expect(sandbox.workingDirectory).toBe("/vercel/sandbox/repository")
    expect(client.commands.map((command) => [command.cmd, command.args])).toEqual([
      ["git", ["clone", "--", "https://example.com/resolved.git", "repository"]],
      ["bash", ["-lc", "prepare"]],
    ])
    expect(client.commands.every((command) => command.env?.APP_SETTING === "current")).toBe(true)
    await sandbox.destroy()
  })
})

// A hosted branch's runtime is a server the sandbox keeps running, which production reaches on
// one of the sandbox's ports.
describe("VercelSandbox serving a port", () => {
  // Removal proof: drop `ports` from `buildCreateParams`, or `domain` from `createVercelSandbox`:
  // the SDK has no route for the port and `url` throws.
  test("creates the sandbox with its ports, and gives each one's public URL through the SDK", async () => {
    const f = fixture()
    const sandbox = await f.factory.create({ ports: [3000, 3001] })

    const created = f.requests.find(
      (request) => request.path.startsWith("/v2/sandboxes?") && request.method === "POST"
    )
    expect(created?.body.ports).toEqual([3000, 3001])
    expect(sandbox.url?.(3000)).toBe("https://sb-3000.vercel.run")
    expect(() => sandbox.url?.(4000)).toThrow("port 4000")
    await sandbox.destroy()
  })

  test("serves the ports of a persistent sandbox too", async () => {
    const f = fixture()
    const sandbox = await f.factory.create({ ports: [3000], persistence: { name: "branch-a" } })

    expect(sandbox.url?.(3000)).toBe("https://sb-3000.vercel.run")
    await sandbox.destroy()
  })

  // Removal proof: drop the limit from `publicPorts`; the factory provisions and Vercel refuses.
  test("refuses more than Vercel's four ports before provisioning", async () => {
    let provisioned = false
    const factory = new VercelSandboxFactory({ ports: [3000, 3001] }, async () => {
      provisioned = true
      return new FakeVercelClient()
    })

    const error = await factory.create({ ports: [4000, 4001, 4002] }).catch((caught) => caught)

    expect(error).toBeInstanceOf(SandboxError)
    expect(String(error)).toContain("at most 4 ports")
    expect(provisioned).toBe(false)
  })

  // Removal proof: run `start` without `detached: true`, or without the marker.
  test("starts a detached command, and kills it with everything it started", async () => {
    const client = new FakeVercelClient()
    const sandbox = new VercelSandbox({ client, env: { A: "factory" } })
    client.nextCommandWaitsForKill = true

    const process = await sandbox.start!("sh", ["-c", "serve"], { cwd: "app", env: { B: "call" } })
    const marker = client.commands[0]?.env?.[COMMAND_MARKER]

    expect(client.commands[0]).toMatchObject({
      cmd: "sh",
      args: ["-c", "serve"],
      cwd: "/vercel/sandbox/app",
      env: { A: "factory", B: "call" },
      detached: true,
    })
    expect(client.commands[0]).not.toHaveProperty("timeoutMs")

    await process.kill()
    expect(await process.exited).toBe(137)
    expect(client.commandHandles[0]?.killed).toBe(true)
    expect(client.commands[1]?.args).toContain(`${COMMAND_MARKER}=${marker}`)
  })

  // Removal proof: leave `serving` out of the idle check in `extendSession`: a persistent
  // sandbox that only serves lets its session end under the server.
  test("keeps its session alive while a started command serves, however long", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-17T19:00:00Z") })
    try {
      const client = new ExpiringClient(new Date(Date.now() + 5 * 60_000))
      const sandbox = new VercelSandbox({ client, keepAliveIdleMs: KEEP_ALIVE_IDLE_MS })
      client.nextCommandWaitsForKill = true
      await sandbox.start!("serve")

      for (let minute = 0; minute < 3 * 60; minute++) {
        jest.advanceTimersByTime(KEEP_ALIVE_INTERVAL_MS)
        await settle()
      }

      expect(client.expiresAt.getTime()).toBeGreaterThan(Date.now())
      await sandbox.stop()
    } finally {
      jest.useRealTimers()
    }
  })

  // Removal proof: extend by `ms` whatever the session has left.
  test("keepAlive extends the session only by what it lacks", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-17T19:00:00Z") })
    try {
      const client = new ExpiringClient(new Date(Date.now() + 20 * 60_000))
      const sandbox = new VercelSandbox({ client })

      await sandbox.keepAlive!(30 * 60_000)
      await sandbox.keepAlive!(2 * 60_000)

      expect(client.extensions).toEqual([10 * 60_000])
      await sandbox.stop()
    } finally {
      jest.useRealTimers()
    }
  })
})

// A hosted branch's sandbox: its production instance by address, its registries by name, and
// nothing else, which Vercel's firewall denies. PostgreSQL negotiates TLS after it connects, so
// only its address can be allowed.
test("allows a branch's PostgreSQL by address and its registries by name, and denies the rest", async () => {
  let captured: Parameters<VercelCreateSandbox>[0] | undefined
  const factory = new VercelSandboxFactory({}, async (params) => {
    captured = params
    return new FakeVercelClient()
  })

  await factory.create({
    network: {
      mode: "restricted",
      allow: [
        { name: "npm registry", origin: "https://registry.npmjs.org" },
        { name: "production API", origin: "https://api.shop.example" },
        { name: "production PostgreSQL", origin: "https://203.0.113.7:5432" },
      ],
    },
  })

  expect((captured as { networkPolicy: unknown }).networkPolicy).toEqual({
    allow: ["registry.npmjs.org", "api.shop.example"],
    subnets: { allow: ["203.0.113.7/32"] },
  })
})
