import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test"
import { SandboxNotRunningError, type SandboxRequestCredential } from "@sixb/core/sandboxes"
import { type AzureSandboxClient, AzureSandboxRequestError } from "../src/azure-client"
import { AzureSandbox } from "../src/azure-sandbox"

// The lifecycle waits through node:timers/promises, which fake timers leave alone. Wait on the global
// timer instead, so these tests drive every poll.
mock.module("node:timers/promises", () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      const signal = options?.signal
      const abort = () => {
        clearTimeout(timer)
        reject(signal?.reason)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort)
        resolve(value)
      }, ms)
      if (signal?.aborted) abort()
      else signal?.addEventListener("abort", abort, { once: true })
    }),
}))

// Azure stops a sandbox nothing used for a while and refuses its guest requests until it runs
// again. These cases drive a fake Azure that can be stopped and resumed like the real one.

const root = "/run/sixb-00000000-0000-0000-0000-000000000000"
const finished = { exitCode: 0, stdout: "out\n", stderr: "", durationMs: 3 }
const credential: SandboxRequestCredential = {
  origin: "https://api.example.com",
  path: { prefix: "/api/" },
  method: "GET",
  headers: { Authorization: "Bearer synthetic" },
}

/** What Azure answers a guest request while the sandbox is stopped, or once it is deleted. */
function refusal(operation: string, title = "GlobalSandboxNotRunning") {
  return new AzureSandboxRequestError(
    operation,
    "http",
    title === "GlobalSandboxNotFound" ? 404 : 409,
    title
  )
}

interface FakeAzure {
  /** Called before each guest request; may stop the sandbox or throw instead of Azure. */
  guest?: (action: string) => void | Promise<void>
  /** The state GET reports instead of the sandbox's own, when it returns one. */
  read?: () => string | undefined
  /** Replaces the resume; Azure refuses a delete as locked until it settles. */
  resume?: () => Promise<void>
  delete?: () => void
}

function azure(
  fake: FakeAzure = {},
  { teardownTimeoutMs = 100, pollIntervalMs = 1, resumeTimeoutMs = 100 } = {}
) {
  const calls: string[] = []
  const commandIds: string[] = []
  let state = "Running"
  let deleted = false
  let locked = false
  const guest = async (action: string) => {
    calls.push(action)
    await fake.guest?.(action)
    if (deleted) throw refusal(action, "GlobalSandboxNotFound")
    if (state !== "Running") throw refusal(action)
  }
  const client: AzureSandboxClient = {
    create: async () => {
      throw new Error("unused")
    },
    get: async () => {
      calls.push("get")
      if (deleted) throw new AzureSandboxRequestError("get", "http", 404, "SandboxNotFound")
      return { id: "sandbox", state: fake.read?.() ?? state }
    },
    execute: async (_id, command) => {
      const control = command.match(/ (start|status|cancel|files) '[^']+' ([0-9a-f-]+)/)
      const action = control?.[1] ?? "command"
      await guest(action)
      if (action === "start") commandIds.push(control![2]!)
      const reply =
        action === "start"
          ? { state: "accepted" }
          : action === "files"
            ? { state: "files-written" }
            : action === "command"
              ? {}
              : { state: "done", result: finished }
      return { exitCode: 0, stdout: JSON.stringify(reply), stderr: "" }
    },
    writeFile: async () => guest("write"),
    readFile: async () => {
      throw new Error("unused")
    },
    setEgressPolicy: async () => {},
    stop: async () => {
      calls.push("stop")
      state = "Stopped"
    },
    resume: async () => {
      calls.push("resume")
      if (fake.resume) {
        locked = true
        try {
          return await fake.resume()
        } finally {
          locked = false
        }
      }
      if (state !== "Stopped") {
        throw new AzureSandboxRequestError("resume", "http", 409, "InvalidSandboxState")
      }
      state = "Running"
    },
    delete: async () => {
      calls.push("delete")
      if (locked) throw new AzureSandboxRequestError("delete", "http", 409, "ResourceLocked")
      deleted = true
      fake.delete?.()
    },
  }
  const sandbox = new AzureSandbox(
    "sandbox",
    client,
    { workingDirectory: "/workspace" },
    { teardownTimeoutMs, resumeTimeoutMs, pollIntervalMs },
    root
  )
  return {
    sandbox,
    calls,
    commandIds,
    count: (call: string) => calls.filter((entry) => entry === call).length,
    /** Azure stops it, as after five idle minutes. */
    suspend: () => {
      state = "Stopped"
    },
    setState: (next: string) => {
      state = next
    },
    remove: () => {
      deleted = true
    },
  }
}

let warn: ReturnType<typeof spyOn<Console, "warn">>
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  warn.mockRestore()
  jest.useRealTimers()
})

/** Let every pending promise settle: fake time moves only when the test moves it. */
async function settle() {
  for (let turn = 0; turn < 200; turn++) await Promise.resolve()
}

/** Settle `work` on fake time, `stepMs` at a time. */
async function onFakeTime<T>(work: Promise<T>, stepMs: number): Promise<T> {
  let done = false
  const result = work.finally(() => {
    done = true
  })
  for (let step = 0; step < 10_000 && !done; step++) {
    await settle()
    if (!done) await jest.advanceTimersByTimeAsync(stepMs)
  }
  return result
}

/** A promise and the function that settles it. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

// Reproduce regression check: pass `this.client` instead of `this.guest` to
// AzureCommandExecution in runCommand. The command is then reclaimed instead.
test("a command Azure refused while the sandbox was stopped resumes it and runs once", async () => {
  const { sandbox, count, commandIds, suspend } = azure()
  suspend()

  expect(await sandbox.runCommand("true")).toEqual(finished)

  expect(count("resume")).toBe(1)
  expect(count("start")).toBe(2)
  // The refused start did nothing: the same command is sent again, under the same identity.
  expect(new Set(commandIds).size).toBe(1)
  expect(count("delete")).toBe(0)
  expect(sandbox.status).toBe("running")
  expect(warn).toHaveBeenCalledTimes(1)
  expect(String(warn.mock.calls[0]?.[0])).toContain("resumed it in")
})

for (const phase of ["status", "upload", "commit", "credentials"] as const) {
  test(`a refusal on ${phase} resumes the sandbox and completes`, async () => {
    let stopped = false
    const fixture = azure({
      guest: (action) => {
        const at = { status: "status", upload: "write", commit: "files", credentials: "command" }
        if (!stopped && action === at[phase]) {
          stopped = true
          fixture.suspend()
        }
      },
    })
    const { sandbox, count } = fixture

    if (phase === "status") expect(await sandbox.runCommand("true")).toEqual(finished)
    else if (phase === "credentials") await sandbox.setRequestCredentials([credential])
    else await sandbox.writeFiles([{ path: "a.txt", contents: "a" }])

    expect(count("resume")).toBe(1)
    expect(count("delete")).toBe(0)
    expect(sandbox.status).toBe("running")
  })
}

// Reproduce regression check: drop `if (this.resuming) return this.resuming` in resume().
// Each request then resumes on its own, and Azure sees three resumes.
test("requests refused together share one resume", async () => {
  const { sandbox, count, suspend } = azure()
  suspend()

  await Promise.all([
    sandbox.runCommand("one"),
    sandbox.runCommand("two"),
    sandbox.writeFiles([{ path: "a.txt", contents: "a" }]),
  ])

  expect(count("resume")).toBe(1)
  expect(count("start")).toBe(4)
  expect(warn).toHaveBeenCalledTimes(1)
})

// Reproduce regression check: drop the poll wait in sendWhenRunning. The start is then sent
// again at once, inside the gateway's window, until the fake's runaway guard fails it.
test("a sandbox already running again is not resumed; the request waits a poll first", async () => {
  jest.useFakeTimers()
  // Live, Azure's gateway refused after the sandbox read Running again. Its window closes on a
  // timer that fires before the 20 ms poll, which is registered after it.
  let refusing: boolean | undefined
  const { sandbox, count } = azure(
    {
      guest: (action) => {
        if (action !== "start") return
        // Ends a runaway loop with a named failure instead of a hang.
        if (count("start") > 20) throw new AzureSandboxRequestError("execute", "http", 400)
        if (refusing === undefined) {
          refusing = true
          setTimeout(() => {
            refusing = false
          }, 10)
        }
        if (refusing) throw refusal("execute")
      },
    },
    { pollIntervalMs: 20 }
  )

  expect(await onFakeTime(sandbox.runCommand("true"), 1)).toEqual(finished)
  expect(count("resume")).toBe(0)
  expect(count("start")).toBe(2)
  expect(count("delete")).toBe(0)
  expect(warn).not.toHaveBeenCalled()
})

// Reproduce regression check: in sendWhenRunning, throw on the third refusal. The gateway still
// refuses it, and the command is reclaimed.
test("a request Azure refuses after the sandbox runs again is sent until it runs", async () => {
  let refusals = 5
  const { sandbox, count } = azure(
    {
      guest: (action) => {
        if (action === "start" && refusals-- > 0) throw refusal("execute")
      },
    },
    { resumeTimeoutMs: 5_000 }
  )

  expect(await sandbox.runCommand("true")).toEqual(finished)
  expect(count("start")).toBe(6)
  expect(count("delete")).toBe(0)
  expect(sandbox.status).toBe("running")
})

test("a request refused until the resume deadline is reclaimed", async () => {
  jest.useFakeTimers()
  const { sandbox, count } = azure({
    guest: () => {
      throw refusal("execute")
    },
  })

  const error = await onFakeTime(
    sandbox.runCommand("true").catch((e: unknown) => e),
    1
  )

  expect(String(error)).toContain(
    "Azure execute failed (http 409 GlobalSandboxNotRunning). The sandbox was reclaimed."
  )
  expect(count("delete")).toBe(1)
})

// Reproduce regression check: drop RESUME_CONFLICTS from the resume's catch. The refused resume
// then reclaims the sandbox.
for (const title of ["ResourceLocked", "InvalidSandboxState"]) {
  test(`a resume refused with ${title} reads the sandbox again`, async () => {
    const fixture = azure({
      resume: async () => {
        // Another resume won the race, or Azure resumed it already: the sandbox runs.
        fixture.setState("Running")
        throw new AzureSandboxRequestError("resume", "http", 409, title)
      },
    })
    fixture.suspend()

    expect(await fixture.sandbox.runCommand("true")).toEqual(finished)
    expect(fixture.count("resume")).toBe(1)
    expect(fixture.count("delete")).toBe(0)
  })
}

// Reproduce regression check: in resumeAzureSandbox, rethrow every error but a conflict. The 503
// then reclaims the sandbox.
test("a read or resume that fails on the way is sent again", async () => {
  let reads = 0
  let resumes = 0
  const fixture = azure({
    read: () => {
      if (++reads === 1) throw new AzureSandboxRequestError("get", "http", 503)
      return undefined
    },
    resume: async () => {
      if (++resumes === 1) throw new AzureSandboxRequestError("resume", "timeout")
      fixture.setState("Running")
    },
  })
  fixture.suspend()

  expect(await fixture.sandbox.runCommand("true")).toEqual(finished)
  expect(fixture.count("resume")).toBe(2)
  expect(fixture.count("delete")).toBe(0)
  expect(fixture.sandbox.status).toBe("running")
})

// Reproduce regression check: in resumeAzureSandbox, throw on any state but Running and the
// stopped ones. A name Azure uses on the way to stopped then reclaims the sandbox.
test("a sandbox in a state it does not know is read again until it stops", async () => {
  const states = ["Stopping", "Hibernating"]
  const { sandbox, count, suspend } = azure({ read: () => states.shift() })
  suspend()

  expect(await sandbox.runCommand("true")).toEqual(finished)
  expect(count("get")).toBeGreaterThanOrEqual(3)
  expect(count("resume")).toBe(1)
  expect(count("delete")).toBe(0)
})

// Reproduce regression check: in failAndReclaim, treat a SandboxNotRunningError like any other
// error: the session then reads failed. Or skip the reclaim for AzureSandboxGoneError: a 404 that
// was not Azure's last word would then leave the sandbox running.
test("a sandbox Azure deleted ends its session as stopped and is confirmed gone", async () => {
  const { sandbox, count, remove } = azure()
  remove()

  const error = await sandbox.runCommand("true").catch((e: unknown) => e)

  expect(error).toBeInstanceOf(SandboxNotRunningError)
  expect(String(error)).toContain("Azure deleted sandbox sandbox")
  expect(sandbox.status).toBe("stopped")
  expect(count("resume")).toBe(0)
  expect(count("delete")).toBe(1)
  const again = await sandbox.runCommand("true").catch((e: unknown) => e)
  expect(again).toBeInstanceOf(SandboxNotRunningError)
})

// Reproduce regression check: in resumeAzureSandbox, drop the 404 branch. The sandbox is then
// reclaimed as failed.
test("a resume Azure answers with not found ends the session as stopped", async () => {
  const { sandbox, suspend } = azure({
    resume: async () => {
      throw new AzureSandboxRequestError("resume", "http", 404, "SandboxNotFound")
    },
  })
  suspend()

  const error = await sandbox.runCommand("true").catch((e: unknown) => e)

  expect(error).toBeInstanceOf(SandboxNotRunningError)
  expect(sandbox.status).toBe("stopped")
})

// Reproduce regression check: in setRequestCredentials, drop the catch that hands a gone sandbox
// to failAndReclaim. The handle then still reads running.
test("credentials meeting a deleted sandbox end its session as stopped", async () => {
  const { sandbox, count, remove } = azure()
  remove()

  const error = await sandbox.setRequestCredentials([credential]).catch((e: unknown) => e)

  expect(error).toBeInstanceOf(SandboxNotRunningError)
  expect(sandbox.status).toBe("stopped")
  expect(count("delete")).toBe(1)
})

// Reproduce regression check: in whenRunning, rethrow every error as is. The late refusal then
// reaches failAndReclaim as uncertain: the write fails with a plain SandboxError, and the session
// reads failed. Or drop the `running` guard in failAndReclaim: a failed session then reads stopped.
for (const [first, status, deletes] of [
  ["finds the sandbox deleted", "stopped", 1],
  ["fails uncertainly", "failed", 1],
] as const) {
  test(`a refusal arriving after a request ${first} keeps the session ${status}`, async () => {
    const settled = gate()
    const fixture = azure({
      guest: (action) => {
        // The write is in flight while the command fails, and Azure answers it after.
        if (action === "write") return settled.opened
        if (status === "failed") throw new AzureSandboxRequestError("execute", "http", 503)
      },
    })
    const { sandbox, count, remove } = fixture
    const write = sandbox.writeFiles([{ path: "a.txt", contents: "a" }]).catch((e: unknown) => e)
    if (status === "stopped") remove()

    await sandbox.runCommand("true").catch(() => {})
    if (status === "failed") remove()
    settled.open()

    expect(await write).toBeInstanceOf(SandboxNotRunningError)
    expect(sandbox.status).toBe(status)
    expect(count("delete")).toBe(deletes)
  })
}

// Reproduce regression check: in resumeAzureSandbox, let `Failed` wait, treat every 4xx as
// transient, or take any 409 as a conflict. That case is then read again until the deadline.
const uncertain: Record<string, [FakeAzure, string, string]> = {
  "a refusal for another reason": [
    {
      guest: () => {
        throw new AzureSandboxRequestError("execute", "http", 409, "Conflict")
      },
    },
    "Azure execute failed (http 409 Conflict).",
    "start",
  ],
  "a failed resume": [
    {
      resume: async () => {
        throw new AzureSandboxRequestError("resume", "http", 403)
      },
    },
    "Azure resume failed (http 403).",
    "resume",
  ],
  "a resume refused for another reason": [
    {
      resume: async () => {
        throw new AzureSandboxRequestError("resume", "http", 409, "Conflict")
      },
    },
    "Azure resume failed (http 409 Conflict).",
    "resume",
  ],
  "a failed sandbox": [{ read: () => "Failed" }, "failed during resume.", "get"],
}
for (const [name, [fake, message, sentOnce]] of Object.entries(uncertain)) {
  test(`${name} reclaims the sandbox without trying again`, async () => {
    const { sandbox, calls, count, suspend } = azure(fake)
    suspend()

    const error = await sandbox.runCommand("true").catch((e: unknown) => e)

    expect(String(error)).toContain(`${message} The sandbox was reclaimed.`)
    // Before the reclaim, whose delete reads the sandbox once more to confirm it is gone.
    const beforeDelete = calls.slice(0, calls.indexOf("delete"))
    expect(beforeDelete.filter((call) => call === sentOnce)).toHaveLength(1)
    expect(count("delete")).toBe(1)
    expect(sandbox.status).toBe("failed")
  })
}

test("a resume past its deadline names the state it last saw, and reclaims", async () => {
  jest.useFakeTimers()
  const { sandbox, count, suspend } = azure({ read: () => "Stopping" })
  suspend()

  const error = await onFakeTime(
    sandbox.runCommand("true").catch((e: unknown) => e),
    1
  )

  expect(String(error)).toContain("Azure resume timed out after 100ms (last Stopping).")
  expect(String(error)).toContain("was reclaimed")
  expect(count("delete")).toBe(1)
})

// Reproduce regression check: in resumeAzureSandbox, `continue` right after a resume Azure
// accepted, skipping the poll. The resume is then sent again at once, many times a poll.
test("a resume Azure accepted while the sandbox stays stopped is sent once a poll", async () => {
  jest.useFakeTimers()
  const fixture = azure(
    {
      resume: async () => {
        // Ends a runaway loop with a named failure instead of a hang.
        if (fixture.count("resume") > 20) throw new AzureSandboxRequestError("resume", "http", 400)
      },
    },
    { pollIntervalMs: 20 }
  )
  fixture.suspend()

  const run = fixture.sandbox.runCommand("true").catch((e: unknown) => e)
  for (let step = 1; step <= 4; step++) {
    await settle()
    expect(fixture.count("resume")).toBe(step)
    await jest.advanceTimersByTimeAsync(20)
  }

  await jest.advanceTimersByTimeAsync(100)
  expect(String(await run)).toContain("Azure resume timed out after 100ms (last Stopped).")
})

// Reproduce regression check: in AzureCommandExecution.run, set hostDeadline before the start.
// The resume then uses up the command's budget, and the command is reclaimed.
test("a resume takes none of the command's time budget", async () => {
  jest.useFakeTimers()
  const fixture = azure(
    {
      resume: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_000))
        fixture.setState("Running")
      },
    },
    { teardownTimeoutMs: 50, resumeTimeoutMs: 5_000 }
  )
  fixture.suspend()

  const result = await onFakeTime(fixture.sandbox.runCommand("true", [], { timeout: 50 }), 10)

  expect(result).toEqual(finished)
  expect(fixture.count("delete")).toBe(0)
})

// Reproduce regression check: in sendWhenRunning, drop `if (signal.aborted) throw error` after
// the poll. The refused start is then sent again after the session began closing, and with stop()
// the command it started is cancelled too. Or reclaim in failAndReclaim for every
// SandboxNotRunningError: stop() then deletes the sandbox.
for (const close of ["stop", "destroy"] as const) {
  test(`${close} during a resume never sends the request again`, async () => {
    const resuming = gate()
    const released = gate()
    const fixture = azure({
      resume: async () => {
        resuming.open()
        await released.opened
        fixture.setState("Running")
      },
    })
    const { sandbox, count, suspend } = fixture
    suspend()

    const run = sandbox.runCommand("true").catch((e: unknown) => e)
    await resuming.opened
    const closed = sandbox[close]()
    released.open()
    await closed

    expect(await run).toBeInstanceOf(SandboxNotRunningError)
    expect(count("start")).toBe(1)
    expect(count("cancel")).toBe(0)
    expect(count("stop")).toBe(close === "stop" ? 1 : 0)
    expect(count("delete")).toBe(close === "destroy" ? 1 : 0)
    expect(sandbox.status).toBe("stopped")
  })
}

// Reproduce regression check: in reclaim(), delete without waiting for `this.resuming`. The
// delete then meets the sandbox locked by the resume, and its deletion cannot be confirmed.
test("a command given up during a resume is reclaimed only once the resume settles", async () => {
  jest.useFakeTimers()
  const abort = new AbortController()
  const fixture = azure(
    {
      guest: (action) => {
        if (action === "start") abort.abort()
        if (action === "cancel") fixture.suspend()
      },
      // Registered after the 20 ms cancellation deadline, so it settles after it fires.
      resume: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        fixture.setState("Running")
      },
    },
    { teardownTimeoutMs: 20 }
  )

  const error = await onFakeTime(
    fixture.sandbox.runCommand("sleep", [], { signal: abort.signal }).catch((e: unknown) => e),
    1
  )

  expect(String(error)).toContain("command cancellation timed out")
  expect(String(error)).toContain("was reclaimed")
  expect(fixture.count("delete")).toBe(1)
})
