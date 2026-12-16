import { describe, expect, test } from "bun:test"
import {
  defineAction,
  defineObjectType,
  OntologyValidationError,
  param,
  prop,
  SixbHost,
  type SixbHostOptions,
} from "../../src"
import { drainActionRuns } from "../../src/actions"
import { flushSixbErrors } from "../../src/error-reporting/internal"
import { prepareBoundActionRequest } from "../../src/execution/preparation"
import { createTestSixb } from "../../src/testing"
import { onBranch } from "../helpers/branchable"
import { createTestRuntimeDeps } from "../test-runtime-deps"

// What a branch runs in place of an action's writeback, in a process on the branch as production
// starts one (`SIXB_BRANCH` set before core loads): `tests/branch-mode.test.ts` runs this file.

const PROJECT_ID = "branch-simulations"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("number", "string"),
    prop("status", "string"),
    prop("externalId", "string"),
  ],
})

const Device = defineObjectType({
  id: "Device",
  name: "Device",
  properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
})

async function branchHost(options: Partial<SixbHostOptions> = {}): Promise<SixbHost> {
  return new SixbHost(
    await onBranch({
      id: PROJECT_ID,
      ontology: [Invoice, Device],
      ...createTestRuntimeDeps(),
      onError: () => {},
      ...options,
    })
  )
}

/** The reply a run's simulated writeback recorded. */
function simulatedReply(run: { readonly writeback?: unknown }): Record<string, unknown> {
  const writeback = run.writeback as { status?: string; result?: unknown } | undefined
  expect(writeback?.status).toBe("simulated")
  return writeback?.result as Record<string, unknown>
}

/** An action whose writeback would create the invoice in an accounting system. */
function sendInvoiceAction(calls: { writebacks: number; simulations: number; effects: number }) {
  return defineAction("sendInvoice")
    .on(Invoice)
    .params({})
    .writeback(async () => {
      calls.writebacks += 1
      return { externalId: "qb_1042" as string, status: "sent" as string }
    })
    .simulate(({ target, simulated }) => {
      calls.simulations += 1
      return { externalId: simulated.id("inv"), status: `sent ${target.properties.number}` }
    })
    .edits(({ objects, subject, writeback }) => {
      objects(Invoice).byId(subject.primaryId).update({
        status: writeback.status,
        externalId: writeback.externalId,
      })
    })
    .effects(() => {
      calls.effects += 1
    })
}

describe("an action with .simulate() on a branch", () => {
  // Guard check: call the writeback whatever the branch in `runWritebackPhase`
  // (`actions/run/writeback.ts`): the writeback runs, and the record says `succeeded`.
  test("answers with its simulation, and its edits apply the simulated reply", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", number: "F-1042" } })

    const run = await sixb
      .objects(Invoice)
      .requestAction({ id: "inv-1", actionId: "sendInvoice", params: {} })
    await drainActionRuns(host, 5_000)

    expect(run).toMatchObject({
      status: "succeeded",
      writeback: {
        status: "simulated",
        source: "declared",
        result: {
          externalId: expect.stringMatching(/^sim_inv_[0-9a-f]{12}$/),
          status: "sent F-1042",
        },
      },
    })
    expect(calls).toEqual({ writebacks: 0, simulations: 1, effects: 0 })

    const invoice = await sixb.objects(Invoice).get("inv-1")
    expect(invoice?.properties).toMatchObject({
      status: "sent F-1042",
      externalId: simulatedReply(run).externalId,
    })

    const recorded = await host.storage.actionRuns?.getById({ projectId: PROJECT_ID, id: run.id })
    expect(recorded?.writeback).toEqual(run.writeback)
    expect(recorded?.effects?.status).toBe("skipped")
  })

  // Guard check: hash a counter that `createSimulationTools` does not reset per run, or drop the
  // run id from the hash (`actions/run/simulation.ts`): the ids collide or move between runs.
  test("simulates distinct ids within a run, and other ids in another run", async () => {
    const issue = defineAction("issueCredits")
      .params({})
      .writeback(async () => ({ first: "real_1" as string, second: "real_2" as string }))
      .simulate(({ simulated }) => ({ first: simulated.id("cr"), second: simulated.id("cr") }))
    const host = await branchHost({ actions: [issue] })
    const sixb = createTestSixb(host)

    const first = await sixb.actions.request({ actionId: "issueCredits", params: {} })
    const second = await sixb.actions.request({ actionId: "issueCredits", params: {} })
    const ids = [first, second].flatMap((run) => Object.values(simulatedReply(run)))

    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
    for (const id of ids) expect(id).toMatch(/^sim_cr_[0-9a-f]{12}$/)
  })

  test("returns the recorded run for a repeated run id, without simulating again", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", number: "F-1" } })

    const request = { id: "inv-1", actionId: "sendInvoice", params: {}, runId: "act_repeat" }
    const first = await sixb.objects(Invoice).requestAction(request)
    const repeated = await sixb.objects(Invoice).requestAction(request)

    expect(repeated.writeback).toEqual(first.writeback)
    expect(calls.simulations).toBe(1)
  })

  test("runs a writeback that returns nothing as one that returned null", async () => {
    let pressed = 0
    const press = defineAction("pressButton")
      .on(Device)
      .params({ key: param("string") })
      .writeback(async () => {
        pressed += 1
      })
      .simulate(() => {})
      .edits(({ objects, subject, params, writeback }) => {
        objects(Device)
          .byId(subject.primaryId)
          .update({ name: `${params.key} ${writeback}` })
      })
    const host = await branchHost({ actions: [press] })
    const sixb = createTestSixb(host)
    await sixb.objects(Device).upsert({ properties: { id: "tv-1", name: "TV" } })

    const run = await sixb
      .objects(Device)
      .requestAction({ id: "tv-1", actionId: "pressButton", params: { key: "home" } })

    expect(run.writeback).toMatchObject({ status: "simulated", result: null })
    expect(pressed).toBe(0)
    expect((await sixb.objects(Device).get("tv-1"))?.properties.name).toBe("home null")
  })

  // Guard check: replay from validation after a simulated writeback (`commitOnce` in
  // `actions/run/phases.ts` keyed on `succeeded` alone): the simulation runs twice.
  test("replays only its edits on a read conflict, with the same simulated reply", async () => {
    let simulations = 0
    let edits = 0
    let beforeCommit: (() => Promise<void>) | null = null
    const rename = defineAction("renameFromSystem")
      .on(Device)
      .params({})
      .writeback(async () => ({ name: "from the system" as string }))
      .simulate(({ simulated }) => {
        simulations += 1
        return { name: simulated.id("name") }
      })
      .edits(async ({ objects, subject, read, writeback }) => {
        edits += 1
        await read.objects(Device).byId(subject.primaryId).get()
        await beforeCommit?.()
        objects(Device).byId(subject.primaryId).update({ name: writeback.name })
      })
    const host = await branchHost({ actions: [rename] })
    const sixb = createTestSixb(host)
    await sixb.objects(Device).upsert({ properties: { id: "dev-1", name: "Device" } })
    beforeCommit = async () => {
      beforeCommit = null
      await sixb.objects(Device).upsert({ properties: { id: "dev-1", name: "Renamed mid-run" } })
    }

    const run = await sixb
      .objects(Device)
      .requestAction({ id: "dev-1", actionId: "renameFromSystem", params: {} })

    expect(run.status).toBe("succeeded")
    expect(simulations).toBe(1)
    expect(edits).toBe(2)
    const renamed = await sixb.objects(Device).get("dev-1")
    expect(renamed?.properties.name).toBe(String(simulatedReply(run).name))
  })

  test("simulates a global action's writeback", async () => {
    const charge = defineAction("chargeCard")
      .params({ cents: param("integer") })
      .writeback(async () => ({ chargeId: "ch_live" as string, cents: 0 as number }))
      .simulate(({ params, simulated }) => ({ chargeId: simulated.id("ch"), cents: params.cents }))
      .edits(({ objects, writeback }) => {
        objects(Invoice).create({ id: writeback.chargeId, status: `charged ${writeback.cents}` })
      })
    const host = await branchHost({ actions: [charge] })
    const sixb = createTestSixb(host)

    const run = await sixb.actions.request({ actionId: "chargeCard", params: { cents: 1250 } })
    const charged = await sixb.objects(Invoice).get(String(simulatedReply(run).chargeId))

    expect(run.status).toBe("succeeded")
    expect(charged?.properties.status).toBe("charged 1250")
  })
})

describe("a simulation that fails on a branch", () => {
  test("fails the run at its writeback, as a failed writeback would, and applies no edits", async () => {
    const send = defineAction("sendInvoice")
      .on(Invoice)
      .params({})
      .writeback(async () => ({ externalId: "qb_1" }))
      .simulate(() => {
        throw new Error("No customer for this invoice")
      })
      .edits(({ objects, subject }) => {
        objects(Invoice).byId(subject.primaryId).update({ status: "sent" })
      })
    const host = await branchHost({ actions: [send] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", status: "draft" } })

    const run = await sixb
      .objects(Invoice)
      .requestAction({ id: "inv-1", actionId: "sendInvoice", params: {} })

    expect(run).toMatchObject({
      status: "failed",
      phase: "writeback",
      error: { code: "action.phase_failed", details: { phase: "writeback" } },
      writeback: { status: "failed" },
    })
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("draft")
  })

  test("fails on an id prefix that is not lowercase letters and digits", async () => {
    const send = defineAction("sendInvoice")
      .params({})
      .writeback(async () => ({ id: "real" as string }))
      .simulate(({ simulated }) => ({ id: simulated.id("Inv") }))
    const host = await branchHost({ actions: [send] })

    const run = await createTestSixb(host).actions.request({ actionId: "sendInvoice", params: {} })

    expect(run).toMatchObject({
      status: "failed",
      phase: "writeback",
      error: { code: "action.phase_failed", details: { phase: "writeback" } },
    })
  })

  test("fails on a reply that is not JSON, as a writeback's would", async () => {
    const send = defineAction("sendInvoice")
      .params({})
      .writeback(async () => ({ sentAt: "2026-12-12T10:00:00.000Z" }))
      .simulate(() => ({ sentAt: new Date(0) }) as never)
    const host = await branchHost({ actions: [send] })

    const run = await createTestSixb(host).actions.request({ actionId: "sendInvoice", params: {} })

    expect(run).toMatchObject({
      status: "failed",
      phase: "writeback",
      error: { code: "action.phase_failed", details: { phase: "writeback" } },
    })
  })
})

describe("an action without .simulate() on a branch", () => {
  // Without edits, nothing reads the reply, so the types ask for no `.simulate()` even when the
  // writeback returns a value. Guard check: refuse in `simulateWriteback`
  // (`actions/run/writeback.ts`) when there is no `.simulate()`, and the run fails.
  test("answers with no reply, without calling the writeback", async () => {
    let calls = 0
    const send = defineAction("sendInvoice")
      .params({})
      .writeback(async () => {
        calls += 1
        return { id: "real" }
      })
    const host = await branchHost({ actions: [send] })

    const run = await createTestSixb(host).actions.request({ actionId: "sendInvoice", params: {} })

    expect(run).toMatchObject({
      status: "succeeded",
      writeback: { status: "simulated", source: "declared", result: null },
    })
    expect(calls).toBe(0)
  })
})

describe("a request that decides the writeback on a branch", () => {
  test("answers with the request's reply, in place of .simulate()", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", number: "F-1" } })

    const run = await sixb.objects(Invoice).requestAction({
      id: "inv-1",
      actionId: "sendInvoice",
      params: {},
      simulate: { writeback: { externalId: "qb_requested", status: "overdue" } },
    })

    expect(run).toMatchObject({
      status: "succeeded",
      simulate: { writeback: { externalId: "qb_requested", status: "overdue" } },
      writeback: {
        status: "simulated",
        source: "request",
        result: { externalId: "qb_requested", status: "overdue" },
      },
    })
    expect(calls).toEqual({ writebacks: 0, simulations: 0, effects: 0 })
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("overdue")
  })

  // Without edits, a writeback that returns a value needs no `.simulate()`; a request still decides
  // its reply, which the run records.
  test("answers for an action that declares no .simulate()", async () => {
    const send = defineAction("sendInvoice")
      .on(Invoice)
      .params({})
      .writeback(async () => ({ externalId: "real" as string }))
    const host = await branchHost({ actions: [send] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1" } })

    const run = await sixb.objects(Invoice).requestAction({
      id: "inv-1",
      action: send,
      params: {},
      simulate: { writeback: { externalId: "qb_7" } },
    })

    expect(run).toMatchObject({
      status: "succeeded",
      writeback: { status: "simulated", source: "request", result: { externalId: "qb_7" } },
    })
  })

  // Guard check: report every failure in `recordFailure` (`actions/run/run-action.ts`): the
  // requested failure reaches `onError`.
  test("fails as a failed writeback, in the requester's words, without reporting it", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const reported: unknown[] = []
    const host = await branchHost({
      actions: [sendInvoiceAction(calls)],
      onError: (error) => {
        reported.push(error)
      },
    })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", status: "draft" } })

    const run = await sixb.objects(Invoice).requestAction({
      id: "inv-1",
      actionId: "sendInvoice",
      params: {},
      simulate: { fail: "Customer not found" },
    })

    expect(run).toMatchObject({
      status: "failed",
      phase: "writeback",
      simulate: { fail: "Customer not found" },
      writeback: { status: "failed" },
      error: {
        code: "action.phase_failed",
        message: "Action execution failed. Simulated writeback failure: Customer not found",
        details: { phase: "writeback" },
      },
    })
    expect(calls.simulations).toBe(0)
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("draft")
    await flushSixbErrors(host)
    expect(reported).toEqual([])
  })

  // Guard check: leave `simulate` out of `actionRunRequestsEqual`
  // (`storage/action-runs/idempotency.ts`): the second request returns the first one's run.
  test("is part of the run's request: a repeated run id must decide the same", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1" } })
    const request = { id: "inv-1", actionId: "sendInvoice", params: {}, runId: "act_decided" }

    const first = await sixb
      .objects(Invoice)
      .requestAction({ ...request, simulate: { fail: "Customer not found" } })
    const repeated = await sixb
      .objects(Invoice)
      .requestAction({ ...request, simulate: { fail: "Customer not found" } })
    const changed = await sixb
      .objects(Invoice)
      .requestAction({ ...request, simulate: { writeback: { externalId: "x", status: "y" } } })
      .catch((error: unknown) => error)

    expect(repeated).toEqual(first)
    expect((changed as Error).message).toContain("already exists with a different request")
  })

  test.each([
    ["a reply and a failure at once", { writeback: {}, fail: "no" }],
    ["a blank failure", { fail: " " }],
    ["a reply that is not JSON", { writeback: { at: new Date(0) } }],
    ["neither", {}],
  ])("refuses %s before anything runs", async (_case, simulate) => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1" } })

    const refused = await sixb
      .objects(Invoice)
      .requestAction({
        id: "inv-1",
        actionId: "sendInvoice",
        params: {},
        simulate: simulate as never,
      })
      .catch((error: unknown) => error)

    expect(refused).toBeInstanceOf(OntologyValidationError)
    expect((await host.storage.actionRuns?.list({ projectId: PROJECT_ID }))?.runs).toEqual([])
  })

  test("refuses a simulation for an action without a writeback", async () => {
    const rename = defineAction("rename")
      .on(Device)
      .params({})
      .edits(() => {})
    const host = await branchHost({ actions: [rename] })
    const sixb = createTestSixb(host)
    await sixb.objects(Device).upsert({ properties: { id: "tv-1" } })

    const refused = await sixb
      .objects(Device)
      .requestAction({ id: "tv-1", actionId: "rename", params: {}, simulate: { fail: "no" } })
      .catch((error: unknown) => error)

    expect((refused as Error).message).toContain("Action 'rename' has no writeback")
  })
})

describe("an approval on a branch", () => {
  // Guard check: return the production rule whatever the branch in `reachesOutside`
  // (`actions/request.ts`): a simulated call asks as one reaching outside, and the agent's
  // accept-edits mode holds it.
  test("counts no action as reaching outside, its writeback and effects included", async () => {
    const calls = { writebacks: 0, simulations: 0, effects: 0 }
    const host = await branchHost({ actions: [sendInvoiceAction(calls)] })
    const sixb = createTestSixb(host)
    const subject = { kind: "object", objectTypeId: "Invoice", primaryId: "inv-1" } as const

    const simulated = await prepareBoundActionRequest(sixb, {
      actionId: "sendInvoice",
      subject,
      params: {},
    })
    const decided = await prepareBoundActionRequest(sixb, {
      actionId: "sendInvoice",
      subject,
      params: {},
      simulate: { fail: "Ledger down" },
    })

    expect(simulated.effect).toBe("ontology")
    expect(decided.effect).toBe("ontology")
  })
})
