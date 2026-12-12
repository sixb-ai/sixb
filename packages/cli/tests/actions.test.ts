import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { reportError } from "../src"
import { actions } from "../src/commands/actions"
import { workflows } from "../src/commands/workflows"
import { CliError } from "../src/output"
import { createInstanceApiClient } from "../src/run"

let server: ReturnType<typeof Bun.serve> | undefined
let releaseResponse: (() => void) | undefined

afterEach(() => {
  releaseResponse?.()
  releaseResponse = undefined
  server?.stop(true)
  server = undefined
})

describe("actions request", () => {
  // The API answers only once the Action has run, and an agent's command is killed after 30
  // seconds. Guard proof: drop `signal` from the `api.post` call in `src/commands/actions.ts`, and
  // the command waits for the response for as long as the run takes: this test times out. Send
  // `runId` only when `--run-id` is given, and the error has no run the server knows to name.
  test("stops waiting for a slow run and names it", async () => {
    const requested: Array<{ runId?: string }> = []
    const released = new Promise<void>((resolve) => {
      releaseResponse = resolve
    })
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requested.push((await request.json()) as { runId?: string })
        await released
        return Response.json({})
      },
    })
    const api = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_pat_test.secret",
    })

    const error = await actions(api, ["request", "slow"], 50).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(CliError)
    const runId = requested[0]?.runId
    expect(runId).toStartWith("act_")
    expect((error as CliError).body).toEqual({
      code: "action_wait_timeout",
      message: `Action run '${runId}' did not finish within 0.05 seconds. It was not cancelled.`,
      hint:
        `Read it with 'sixb action-runs get ${runId}': its record exists once it has ended. ` +
        `A repeated request must pass '--run-id ${runId}', or the Action runs twice.`,
    })
  })
})

describe("a request held for approval", () => {
  // Guard proof: drop the `awaiting_approval` check in `writeRequestResult`; both commands exit 0,
  // and `a && b` runs `b` although `a` did not run.
  test("prints the API's answer and exits with code 4", async () => {
    const held = {
      status: "awaiting_approval",
      approval: { id: "apr_1", actionId: "mark-paid" },
      message: "The user approves or denies this in the conversation.",
    }
    const requested: Array<{ readonly path: string; readonly runId?: string }> = []
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { runId?: string }
        requested.push({ path: new URL(request.url).pathname, runId: body.runId })
        return Response.json(held, { status: 202 })
      },
    })
    const api = createInstanceApiClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: "sixb_pat_test.secret",
    })
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true)

    try {
      const action = await actions(api, ["request", "mark-paid"]).catch((error: unknown) => error)
      const workflow = await workflows(api, ["start", "send-reminders"]).catch(
        (error: unknown) => error
      )

      expect([reportError(action), reportError(workflow)]).toEqual([4, 4])
      expect(stdout.mock.calls.map(([text]) => JSON.parse(String(text)))).toEqual([held, held])
      expect(stderr).not.toHaveBeenCalled()
    } finally {
      stdout.mockRestore()
      stderr.mockRestore()
    }
    expect(requested).toEqual([
      { path: "/api/actions/mark-paid", runId: expect.stringMatching(/^act_/) },
      { path: "/api/workflows/send-reminders/runs", runId: expect.stringMatching(/^run_/) },
    ])
  })
})

/** A fake API: answers each action's descriptor from `actions`, and records the requests. */
function serveActions(actions: Record<string, { objectTypeId?: string }>) {
  const requests: Array<{ readonly path: string; readonly body?: unknown }> = []
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "GET") {
        requests.push({ path })
        return Response.json({ id: path.split("/").at(-1), ...actions[path.split("/").at(-1)!] })
      }
      requests.push({ path, body: await request.json() })
      return Response.json({ status: "succeeded" })
    },
  })
  const api = createInstanceApiClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
    token: "sixb_pat_test.secret",
  })
  return { api, requests }
}

describe("actions request --subject", () => {
  test("names the object in the action's own type, or in the subtype --type names", async () => {
    const { api, requests } = serveActions({ "mark-paid": { objectTypeId: "Invoice" } })
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)

    try {
      await actions(api, ["request", "mark-paid", "--subject", "inv/1", "--run-id", "act_1"])
      await actions(api, [
        "request",
        "mark-paid",
        "--subject",
        "inv/2",
        "--type",
        "CreditNote",
        "--run-id",
        "act_2",
      ])
    } finally {
      stdout.mockRestore()
    }

    expect(requests).toEqual([
      { path: "/api/actions/mark-paid" },
      {
        path: "/api/actions/mark-paid",
        body: {
          params: {},
          subject: { kind: "object", objectTypeId: "Invoice", primaryId: "inv/1" },
          runId: "act_1",
        },
      },
      {
        path: "/api/actions/mark-paid",
        body: {
          params: {},
          subject: { kind: "object", objectTypeId: "CreditNote", primaryId: "inv/2" },
          runId: "act_2",
        },
      },
    ])
  })

  test("refuses a subject for an action that acts on no object", async () => {
    const { api, requests } = serveActions({ "close-month": {} })

    const error = await actions(api, ["request", "close-month", "--subject", "inv/1"]).catch(
      (caught: unknown) => caught
    )

    expect((error as CliError).body.message).toBe(
      "Action 'close-month' acts on no object: request it without --subject."
    )
    expect(requests).toEqual([{ path: "/api/actions/close-month" }])
  })
})

describe("actions request --writeback, --fail and --no-simulate", () => {
  test.each([
    [["--writeback", '{"externalId":"qb_7"}'], { writeback: { externalId: "qb_7" } }],
    [["--writeback", "null"], { writeback: null }],
    [["--fail", "Customer not found"], { fail: "Customer not found" }],
    [["--no-simulate"], false],
  ])("send what the request decides for the writeback (%p)", async (flags, simulate) => {
    const { api, requests } = serveActions({})
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)

    try {
      await actions(api, ["request", "send-invoice", "--run-id", "act_1", ...flags])
    } finally {
      stdout.mockRestore()
    }

    expect(requests).toEqual([
      { path: "/api/actions/send-invoice", body: { params: {}, runId: "act_1", simulate } },
    ])
  })

  test.each([
    [["--writeback", "{}", "--fail", "no"], "--writeback, --fail and --no-simulate each decide"],
    [["--fail", "no", "--no-simulate"], "--writeback, --fail and --no-simulate each decide"],
    [["--writeback", "{oops"], "--writeback must be the writeback's reply as JSON"],
  ])("refuse %p before calling the API", async (flags, message) => {
    const { api, requests } = serveActions({})

    const error = await actions(api, ["request", "send-invoice", ...flags]).catch(
      (caught: unknown) => caught
    )

    expect((error as CliError).body.message).toStartWith(message)
    expect(requests).toEqual([])
  })
})

describe("workflows start --writeback, --fail and --no-simulate", () => {
  test("send what the request decides for each step, a child's step by its dotted path", async () => {
    const { api, requests } = serveActions({})
    const stdout = spyOn(process.stdout, "write").mockImplementation(() => true)

    try {
      await workflows(api, [
        "start",
        "bill-invoice",
        "--run-id",
        "run_1",
        "--writeback",
        'sendInvoice={"externalId":"qb_7"}',
        "--writeback",
        "remind.emailCustomer=null",
        "--fail",
        "remind.notifyOwner=Owner not found",
        "--no-simulate",
        "remind.archive",
      ])
    } finally {
      stdout.mockRestore()
    }

    expect(requests).toEqual([
      {
        path: "/api/workflows/bill-invoice/runs",
        body: {
          input: {},
          runId: "run_1",
          simulate: {
            sendInvoice: { writeback: { externalId: "qb_7" } },
            remind: {
              emailCustomer: { writeback: null },
              notifyOwner: { fail: "Owner not found" },
              archive: false,
            },
          },
        },
      },
    ])
  })

  test.each([
    [["--writeback", '{"externalId":"qb_7"}'], "--writeback takes <step>=<value>"],
    [["--fail", "remind.=No"], "--fail takes <step>=<value>"],
    [["--writeback", "sendInvoice={oops"], "--writeback must give the step's writeback reply"],
    [
      ["--writeback", "sendInvoice={}", "--fail", "sendInvoice=No"],
      "Step 'sendInvoice' is decided twice",
    ],
    [
      ["--writeback", "remind={}", "--fail", "remind.emailCustomer=No"],
      "Steps 'remind' and 'remind.emailCustomer' overlap",
    ],
    [["--no-simulate", "remind."], "--no-simulate takes the step to run for real"],
    [
      ["--no-simulate", "sendInvoice", "--fail", "sendInvoice=No"],
      "Step 'sendInvoice' is decided twice",
    ],
  ])("refuse %p before calling the API", async (flags, message) => {
    const { api, requests } = serveActions({})

    const error = await workflows(api, ["start", "bill-invoice", ...flags]).catch(
      (caught: unknown) => caught
    )

    expect((error as CliError).body.message).toStartWith(message)
    expect(requests).toEqual([])
  })
})
