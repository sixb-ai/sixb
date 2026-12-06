import { describe, expect, spyOn, test } from "bun:test"
import {
  col,
  defineAction,
  defineConnector,
  defineDataset,
  defineObjectType,
  defineSchedule,
  defineSync,
  defineWorkflow,
  defineWorkflowStep,
  events,
  prop,
  type ScheduleDefinition,
  type SixbErrorContext,
  SixbHost,
  type SixbHostOptions,
} from "../../src"
import { drainActionRuns } from "../../src/actions"
import type { MagicLinkAuthStrategy, OidcAuthStrategy } from "../../src/auth"
import type { AuthStrategyDirectory } from "../../src/auth/strategy"
import { reportMaintenancePassFailure } from "../../src/error-reporting/capability"
import { isSixbError } from "../../src/errors/internal"
import { EVENTS_STREAM } from "../../src/events/service"
import { InMemoryLakeStorage, type LakeMaintenance } from "../../src/lake-storage"
import { InMemoryQueues } from "../../src/queues"
import { SyncRunDispatcher } from "../../src/syncs/run-dispatch"
import { createTestSixb } from "../../src/testing"
import { rejectionOf } from "../connector-connections.fixture"
import { onBranch } from "../helpers/branchable"
import { ON_BRANCH } from "../helpers/on-branch"
import { createTestRuntimeDeps, waitFor } from "../test-runtime-deps"

// What a branch refuses, in a process on the branch as production starts one (`SIXB_BRANCH` set
// before core loads): `tests/on-branch.test.ts` runs this file. Each gate below says how to prove
// it: remove the gate, and its test fails.

const PROJECT_ID = "branch-mode"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { primary: true, required: true }), prop("status", "string")],
})

/** The project's host on the branch, its providers opened there as createSixb() opens them. */
async function branchHost(options: Partial<SixbHostOptions> = {}): Promise<SixbHost> {
  return new SixbHost(
    await onBranch({
      id: PROJECT_ID,
      ontology: [],
      ...createTestRuntimeDeps(),
      onError: () => {},
      ...options,
    })
  )
}

function expectRefusal(error: unknown, ...mentions: string[]): void {
  expect(isSixbError(error) && error.code).toBe("branch.refused")
  const message = (error as Error).message
  expect(message).toStartWith(`[Sixb] Branch "${ON_BRANCH}": `)
  for (const mention of mentions) expect(message).toContain(mention)
}

describe("a host on a branch", () => {
  test("is what the host and every execution read as `branch`", async () => {
    const host = await branchHost({ ontology: [Invoice] })

    expect(host.branch).toEqual({ name: ON_BRANCH })
    expect(createTestSixb(host).branch).toEqual({ name: ON_BRANCH })
  })

  // A provider `branches.open` returned has no `branches`: one that has them is production's own.
  // Guard check: return the env's branch whatever the providers in `resolveHostBranch`
  // (`branch-mode/mode.ts`): the host builds on production's providers.
  test("refuses production's own providers, naming them", () => {
    const deps = createTestRuntimeDeps()

    expect(() => new SixbHost({ id: PROJECT_ID, ontology: [Invoice], ...deps })).toThrow(
      `[Sixb] Branch "${ON_BRANCH}": this host's storage and blob storage are production's`
    )
  })
})

describe("connectors on a branch", () => {
  // Guard check: remove `refuseOnBranch` from `ConnectorService.connect` (`connectors/service.ts`).
  test("refuse a static connector's client before the adapter connects", async () => {
    let connects = 0
    const erp = defineConnector("erp", {
      type: "sql",
      connect: () => {
        connects += 1
        return { query: () => [] }
      },
    })
    const host = await branchHost({ ontology: [Invoice], connectors: [erp] })

    const error = await rejectionOf(createTestSixb(host).connector(erp))
    expectRefusal(error, "connector 'erp'")
    expect(connects).toBe(0)
  })
})

describe("actions on a branch", () => {
  // Guard check: remove the branch check at the top of `runWritebackPhase`
  // (`actions/run/writeback.ts`): the writeback runs and the edits apply.
  test("fail at their writeback, before it runs, and apply no edits", async () => {
    const written: string[] = []
    const sendInvoice = defineAction("sendInvoice")
      .on(Invoice)
      .params({})
      .writeback(({ run }) => {
        written.push(run.id)
        return { sentAt: "2026-11-24T10:00:00.000Z" }
      })
      .edits(({ objects, subject }) => {
        objects(Invoice).byId(subject.primaryId).update({ status: "sent" })
      })
    const host = await branchHost({ ontology: [Invoice], actions: [sendInvoice] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", status: "draft" } })

    const refused = await sixb
      .objects(Invoice)
      .requestAction({ id: "inv-1", actionId: "sendInvoice", params: {} })

    expect(refused).toMatchObject({
      status: "failed",
      phase: "writeback",
      error: { code: "branch.refused" },
      writeback: { status: "failed", error: { code: "branch.refused" } },
    })
    expect(refused.error?.message).toContain("action 'sendInvoice' has a writeback")
    expect(written).toEqual([])
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("draft")
  })

  // Guard check: call `callEffects` whatever the branch in `runActionEffects`
  // (`actions/run/effects.ts`): the effects run and record as succeeded.
  test("skip their effects, and record them as skipped on the run", async () => {
    const notified: string[] = []
    const approve = defineAction("approveInvoice")
      .on(Invoice)
      .params({})
      .edits(({ objects, subject }) => {
        objects(Invoice).byId(subject.primaryId).update({ status: "approved" })
      })
      .effects(({ subject }) => {
        notified.push(subject.primaryId)
      })
    const host = await branchHost({ ontology: [Invoice], actions: [approve] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", status: "draft" } })

    const run = await sixb
      .objects(Invoice)
      .requestAction({ id: "inv-1", actionId: "approveInvoice", params: {} })
    await drainActionRuns(host, 5_000)
    const recorded = await host.storage.actionRuns?.getById({ projectId: PROJECT_ID, id: run.id })

    expect(run.status).toBe("succeeded")
    expect(recorded?.effects?.status).toBe("skipped")
    expect(notified).toEqual([])
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("approved")
  })
})

describe("syncs on a branch", () => {
  const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
  const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
  const syncInvoices = defineSync("sync-invoices")
    .from(erp)
    .read(() => [])
    .intoDataset(rawInvoices)
  const syncHost = () =>
    branchHost({
      ontology: [Invoice],
      connectors: [erp],
      datasets: [rawInvoices],
      syncs: [syncInvoices],
    })

  // The error is coded and not retryable, which the orchestrator's dispatch reports once and drops
  // (`isPermanentDispatchFailure`, `packages/orchestrator/src/job-dispatch.ts`). Guard check:
  // remove the branch check from `SyncRunDispatcher.dispatch` (`syncs/run-dispatch.ts`).
  test("refuse a trigger's run with a permanent error, and queue nothing", async () => {
    const host = await syncHost()
    const trigger = {
      syncId: syncInvoices.id,
      runId: "sync-run-1",
      source: { type: "event" as const, eventId: "evt-1" },
      correlationId: "correlation-1",
    }

    const error = await rejectionOf(new SyncRunDispatcher(host).dispatch(trigger))
    expectRefusal(error, "sync 'sync-invoices'")
    expect(isSixbError(error) && error.retryable).toBe(false)
    expect(
      await host.storage.syncRuns?.getById({ projectId: PROJECT_ID, id: "sync-run-1" })
    ).toBeNull()
  })

  // Guard check: remove the branch check from `requestSyncRun` (`syncs/request.ts`).
  test("refuse a run someone requests", async () => {
    const host = await syncHost()

    const error = await rejectionOf(createTestSixb(host).syncs.request({ syncId: syncInvoices.id }))
    expectRefusal(error, "sync 'sync-invoices'")
  })
})

describe("upkeep on a branch", () => {
  const daily = defineSchedule("daily-reminders").cron("0 8 * * *")
  const nightlyImport = defineSchedule("nightly-import").cron("0 2 * * *")
  const onInvoice = defineSchedule("invoice-created").on(events.object(Invoice).created())
  const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
  const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
  const importInvoices = defineSync("import-invoices")
    .when(nightlyImport)
    .from(erp)
    .read(() => [])
    .intoDataset(rawInvoices)
  const sendReminders = defineWorkflow("send-reminders")
    .input({})
    .when(daily)
    .then(
      defineWorkflowStep("remind")
        .input({})
        .output({})
        .run(() => ({}))
    )

  function retentionLake(): InMemoryLakeStorage {
    const maintenance: LakeMaintenance = {
      async applyRetention(options = {}) {
        return {
          dryRun: options.dryRun ?? false,
          keepVersionsForMs: 0,
          deleteFilesAfterMs: 0,
          expiredVersions: 0,
          keptVersions: 0,
          deletedFiles: 0,
          orphanedFiles: 0,
          hasMore: false,
        }
      },
      async describeStorage() {
        return []
      },
    }
    const lake = new InMemoryLakeStorage()
    Object.defineProperty(lake, "maintenance", { value: maintenance })
    return lake
  }

  const directory: OidcAuthStrategy & { readonly directory: AuthStrategyDirectory } = {
    id: "entra",
    kind: "oidc",
    async startOidcSignIn(): Promise<never> {
      throw new Error("unused")
    },
    async completeOidcSignIn(): Promise<never> {
      throw new Error("unused")
    },
    async deliverInvitation() {
      return { status: "sent" }
    },
    providerProfileFields: () => [],
    directory: { confirmAfterMs: 0, check: async () => new Map() },
  }

  function upkeepHost(schedules: readonly ScheduleDefinition[] = []) {
    return branchHost({
      lakeStorage: retentionLake(),
      ontology: [Invoice],
      connectors: [erp],
      datasets: [rawInvoices],
      syncs: [importInvoices],
      workflows: [sendReminders],
      schedules: [daily, nightlyImport, onInvoice, ...schedules],
      auth: directory,
    })
  }

  async function scheduleTriggers(host: SixbHost) {
    const read = await host.events.read({ limit: 10 })
    return read.filter((event) => event.type === "schedule.triggered")
  }

  /** The passes a started loop runs, read from the heartbeat it writes to storage. */
  async function passesOf(host: SixbHost): Promise<readonly string[]> {
    const maintenance = host.startMaintenance([])
    try {
      const [beat] = await waitFor(
        () => host.storage.maintenanceHeartbeats!.list({ projectId: PROJECT_ID }),
        (beats) => beats.length > 0
      )
      return beat!.passes.map((pass) => pass.id).sort()
    } finally {
      await maintenance.stop()
    }
  }

  // Production runs `cron` and `directory` too (`maintenance.test.ts`). Guard check: put
  // `this.cron` back unconditionally in `startMaintenance`, return the directory pass whatever the
  // branch in `directoryPasses` (`runtime/host.ts`). Lake retention runs: on a branch's lake it
  // never deletes production's files (`storage/ducklake` README, Branches), and its finished jobs
  // are purged with the rest of the branch's. The notice leaves out
  // 'nightly-import', which starts a sync: drop the sync filter from `announceBranchMaintenance`
  // and it names it.
  test("runs no cron schedule and no directory check", async () => {
    const notice = spyOn(console, "info").mockImplementation(() => {})

    try {
      expect(await passesOf(await upkeepHost())).toEqual(["jobs", "lake-retention", "ontology"])
      expect(notice).toHaveBeenCalledTimes(1)
      expect(String(notice.mock.calls[0]?.[0])).toContain(
        "cron schedules do not run on their own clock on a branch ('daily-reminders')"
      )
      expect(String(notice.mock.calls[0]?.[0])).not.toContain("nightly-import")
    } finally {
      notice.mockRestore()
    }
  })

  // Who may run one now is `sixb.schedules.run`'s own test (`schedules.test.ts`).
  test("still runs a cron schedule now", async () => {
    const idle = defineSchedule("idle").cron("0 9 * * *")
    const host = await upkeepHost([idle])
    const sixb = createTestSixb(host)

    const run = await sixb.schedules.run(daily.id)

    expect((await scheduleTriggers(host)).map((event) => event.payload)).toEqual([
      {
        scheduleId: daily.id,
        occurrenceAt: run.triggeredAt,
        triggeredAt: run.triggeredAt,
        occurrenceKey: run.occurrenceKey,
      },
    ])

    expect(String(await rejectionOf(sixb.schedules.run(onInvoice.id)))).toContain(
      "runs when its event happens"
    )
    expect(String(await rejectionOf(sixb.schedules.run(idle.id)))).toContain("starts nothing")
    expect(String(await rejectionOf(sixb.schedules.run("missing")))).toContain(
      "Unknown schedule 'missing'"
    )
  })

  // A sync's dispatch refuses it on a branch too, but only once the run was accepted, where the
  // caller never sees it. Guard check: drop the sync check from `SchedulesRuntime.run`
  // (`schedules/execution.ts`): the schedule fires.
  test("refuses running now a schedule that starts a sync, before it fires", async () => {
    const host = await upkeepHost()

    const error = await rejectionOf(createTestSixb(host).schedules.run(nightlyImport.id))

    expectRefusal(error, "schedule 'nightly-import' starts sync 'import-invoices'")
    expect(await scheduleTriggers(host)).toEqual([])
  })

  // Guard check: remove the branch check at the top of `AuthRuntime.checkDirectory`.
  test("refuses a directory check someone runs", async () => {
    const error = await rejectionOf(
      (await upkeepHost()).auth.checkDirectory(new AbortController().signal)
    )
    expectRefusal(error, "directory is not checked")
  })

  // Guard check: return the configured strategy from `AuthRuntime.getStrategy` whatever the
  // branch, or drop either entry from `refused` in `withoutEmails` (`auth/runtime.ts`).
  test("emails no invitation and no sign-in link", async () => {
    const sent: string[] = []
    const magicLink: MagicLinkAuthStrategy = {
      id: "email",
      kind: "magicLink",
      async requestMagicLink() {
        sent.push("sign-in link")
        return { status: "sent" }
      },
      async completeMagicLinkSignIn(): Promise<never> {
        throw new Error("unused")
      },
      async deliverInvitation() {
        sent.push("invitation")
        return { status: "sent" }
      },
    }
    const host = await branchHost({ ontology: [Invoice], auth: magicLink })
    const strategy = host.auth.getStrategy() as MagicLinkAuthStrategy

    expectRefusal(await rejectionOf(strategy.requestMagicLink({} as never)), "no sign-in link")
    expectRefusal(await rejectionOf(strategy.deliverInvitation({} as never)), "no invitation")
    expect(strategy.id).toBe("email")
    expect(sent).toEqual([])
  })
})

describe("what a branch tells and shares", () => {
  // Guard check: report `reported` as is in `SixbErrorReporter.report` (`error-reporting/reporter.ts`).
  test("hands `onError` the branch's name", async () => {
    const contexts: SixbErrorContext[] = []
    const host = await branchHost({
      ontology: [Invoice],
      onError: (_error, context) => {
        contexts.push(context)
      },
    })

    reportMaintenancePassFailure(host, new Error("pass failed"), {
      projectId: PROJECT_ID,
      passId: "ontology",
      consecutiveFailures: 1,
    })

    await waitFor(
      () => contexts,
      (reported) => reported.length === 1
    )
    expect(contexts[0]?.branch).toBe(ON_BRANCH)
  })

  // Production's workers claim the project's own lanes of the shared queues: the branch's jobs are
  // never there. Guard check: hand `options.queues` to the branch host unwrapped
  // (`runtime/host.ts`).
  test("keeps its jobs from production's workers on shared queues", async () => {
    const queues = new InMemoryQueues()
    const host = await branchHost({ queues, ontology: [Invoice] })
    const job = {
      id: "branch-check",
      type: "agent.model-call.check.requested" as const,
      payload: { callId: "branch-call" },
    }

    await host.queues.agents.enqueue({ projectId: PROJECT_ID, jobs: [job] })

    const claim = { projectId: PROJECT_ID, workerId: "worker", limit: 10 }
    expect(await queues.agents.claim(claim)).toEqual([])
    expect(
      (await host.queues.agents.claim(claim)).map(({ job }) => [job.id, job.projectId])
    ).toEqual([["branch-check", PROJECT_ID]])
  })

  // Production's subscribers read the project's own stream of the shared broker: the branch's
  // events are never there. Guard check: hand `options.broker` to the branch host unwrapped
  // (`runtime/host.ts`).
  test("keeps its events from production's subscribers on a shared broker", async () => {
    const { broker } = createTestRuntimeDeps()
    const host = await branchHost({ broker, ontology: [Invoice] })

    await createTestSixb(host)
      .objects(Invoice)
      .upsert({ properties: { id: "inv-branch" } })

    const created = await waitFor(
      () => host.events.read({ limit: 10 }),
      (read) => read.some((event) => event.type === "object.created")
    )
    expect(created.filter((event) => event.type === "object.created")).toHaveLength(1)

    // What production's subscribers read: the project's own event stream.
    await broker.ensureStream({ projectId: PROJECT_ID, stream: EVENTS_STREAM })
    const production = await broker.read({
      projectId: PROJECT_ID,
      streamId: EVENTS_STREAM.id,
      limit: 10,
    })
    expect(production.records).toEqual([])
  })
})
