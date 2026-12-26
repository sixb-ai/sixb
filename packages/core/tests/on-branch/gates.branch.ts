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
  requireInProduction,
  resolveWebhookVerification,
  type ScheduleDefinition,
  type SixbErrorContext,
  SixbHost,
  type SixbHostOptions,
  warnUnverifiedWebhook,
} from "../../src"
import { drainActionRuns } from "../../src/actions"
import type { MagicLinkAuthStrategy, OidcAuthStrategy } from "../../src/auth"
import type { AuthStrategyDirectory } from "../../src/auth/strategy"
import { reportMaintenancePassFailure } from "../../src/error-reporting/capability"
import { isSixbError } from "../../src/errors/internal"
import { InMemoryLakeStorage, type LakeMaintenance } from "../../src/lake-storage"
import { SyncRunDispatcher } from "../../src/syncs/run-dispatch"
import { createTestSixb } from "../../src/testing"
import { createHarness, rejectionOf } from "../connector-connections.fixture"
import { onBranch } from "../helpers/branchable"
import { ON_BRANCH, ON_BRANCH_COPY } from "../helpers/on-branch"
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

    const branch = { name: ON_BRANCH, copy: ON_BRANCH_COPY }
    expect(host.branch).toEqual(branch)
    expect(createTestSixb(host).branch).toEqual(branch)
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

  // A branch's code may add a connector production has no key for yet. Guard check: drop
  // `hostBranch()` from `requireInProduction` (`branch-mode/required-settings.ts`).
  test("load without their settings, though a branch runs as production does", () => {
    const nodeEnv = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    try {
      expect(() => requireInProduction("SixbAcme", { apiKey: undefined })).not.toThrow()
    } finally {
      process.env.NODE_ENV = nodeEnv
    }
  })

  // The key seals the tokens of connected accounts, which a branch has none of. Guard check: drop
  // the branch from `connectorCredentialProtector` (`connectors/credentials.ts`): a project with one
  // OAuth connector does not start on a branch.
  test("load without the key that seals OAuth connections", async () => {
    const { connector } = createHarness()
    const deps = createTestRuntimeDeps()
    Object.defineProperty(deps.storage.connectorConnections, "durability", { value: "durable" })

    for (const encryptionKey of [undefined, ""]) {
      const host = await branchHost({
        ...deps,
        connectors: [connector],
        ...(encryptionKey === undefined ? {} : { connectorConnections: { encryptionKey } }),
      })
      expect(host.definitions.connectors.getById(connector.id)).toBe(connector)
    }
  })
})

describe("webhooks on a branch", () => {
  // The route refuses every delivery (`packages/server/tests/on-branch/webhooks.branch.ts`), so a project
  // loads without the secrets its previews have no use for. Guard check: drop `hostBranch()` from
  // `resolveWebhookVerification` (`webhooks/unverified.ts`).
  test("load without a credential, and warn about none", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const subject = {
      connector: "SixbAcme",
      verifies: "the signature",
      credentialOption: "`webhookSecret`",
      allowOption: "`allowUnverified: true`",
    }

    try {
      const verification = resolveWebhookVerification(subject, { credential: undefined })
      warnUnverifiedWebhook(subject, verification)

      expect(verification).toEqual({ allowUnverified: true })
      for (const password of ["", undefined, null]) {
        expect(
          resolveWebhookVerification(subject, { credential: { username: "ada", password } })
        ).toEqual({ allowUnverified: true })
      }
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe("actions on a branch", () => {
  // A writeback that returns nothing needs no `.simulate()`: the builder's types only require one
  // when the edits could read a reply. Guard checks: remove the branch check at the top of
  // `runWritebackPhase` (`actions/run/writeback.ts`), and the writeback runs; refuse there when
  // the action has no `.simulate()`, and the run fails.
  test("answer a writeback that returns nothing without calling it, and apply the edits", async () => {
    const written: string[] = []
    const sendInvoice = defineAction("sendInvoice")
      .on(Invoice)
      .params({})
      .writeback(({ run }) => {
        written.push(run.id)
      })
      .edits(({ objects, subject, writeback }) => {
        objects(Invoice)
          .byId(subject.primaryId)
          .update({ status: writeback ?? "sent" })
      })
    const host = await branchHost({ ontology: [Invoice], actions: [sendInvoice] })
    const sixb = createTestSixb(host)
    await sixb.objects(Invoice).upsert({ properties: { id: "inv-1", status: "draft" } })

    const run = await sixb
      .objects(Invoice)
      .requestAction({ id: "inv-1", actionId: "sendInvoice", params: {} })

    expect(run).toMatchObject({
      status: "succeeded",
      writeback: { status: "simulated", source: "declared", result: null },
    })
    expect(written).toEqual([])
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.status).toBe("sent")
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
  const { connector: social } = createHarness()
  const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
  const rawPosts = defineDataset("raw.posts", {
    schema: [col("id", "string")],
    primaryKey: "id",
  })
  const syncInvoices = defineSync("sync-invoices")
    .from(erp)
    .read(() => [])
    .intoDataset(rawInvoices)
  const syncPosts = defineSync("sync-posts", { mode: "merge" })
    .from(social)
    .read(() => [])
    .intoDataset(rawPosts)

  const syncHost = () =>
    branchHost({
      ontology: [Invoice],
      connectors: [erp, social],
      datasets: [rawInvoices, rawPosts],
      syncs: [syncInvoices, syncPosts],
    })
  const triggerOf = (syncId: string) => ({
    syncId,
    runId: "sync-run-1",
    source: { type: "event" as const, eventId: "evt-1" },
    correlationId: "correlation-1",
  })

  // What the run then reads and writes: `packages/sync-worker/tests/on-branch/worker.branch.ts`.
  test("queue a run someone requests, and a trigger's", async () => {
    const host = await syncHost()

    const requested = await createTestSixb(host).syncs.request({ syncId: syncInvoices.id })
    expect(requested.runs).toMatchObject([{ syncId: syncInvoices.id, created: true }])

    const triggered = await new SyncRunDispatcher(host).dispatch(triggerOf(syncInvoices.id))
    expect(triggered).toMatchObject([{ syncId: syncInvoices.id }])
  })

  // The branch holds no connected account: let through, the sync would succeed on nothing. The error
  // is coded and not retryable, which the orchestrator's dispatch reports once and drops
  // (`isPermanentDispatchFailure`, `packages/orchestrator/src/job-dispatch.ts`). Guard check:
  // remove the branch check from `SyncRunDispatcher.dispatch` (`syncs/run-dispatch.ts`).
  test("refuse a trigger's run on connected accounts with a permanent error, and queue nothing", async () => {
    const host = await syncHost()

    const error = await rejectionOf(new SyncRunDispatcher(host).dispatch(triggerOf(syncPosts.id)))
    expectRefusal(error, "sync 'sync-posts'", `'${social.id}'`)
    expect(isSixbError(error) && error.retryable).toBe(false)
    expect(
      await host.storage.syncRuns?.getById({ projectId: PROJECT_ID, id: "sync-run-1" })
    ).toBeNull()
  })

  // Guard check: remove the branch check from `requestSyncRun` (`syncs/request.ts`).
  test("refuse a run on connected accounts someone requests", async () => {
    const host = await syncHost()

    const error = await rejectionOf(createTestSixb(host).syncs.request({ syncId: syncPosts.id }))
    expectRefusal(error, "sync 'sync-posts'", `'${social.id}'`)
  })
})

describe("upkeep on a branch", () => {
  const daily = defineSchedule("daily-reminders").cron("0 8 * * *")
  const nightlyImport = defineSchedule("nightly-import").cron("0 2 * * *")
  const nightlyPosts = defineSchedule("nightly-posts").cron("0 3 * * *")
  const onInvoice = defineSchedule("invoice-created").on(events.object(Invoice).created())
  const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
  const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
  const importInvoices = defineSync("import-invoices")
    .when(nightlyImport)
    .from(erp)
    .read(() => [])
    .intoDataset(rawInvoices)
  const { connector: social } = createHarness()
  const rawPosts = defineDataset("raw.posts", {
    schema: [col("id", "string")],
    primaryKey: "id",
  })
  const importPosts = defineSync("import-posts", { mode: "merge" })
    .when(nightlyPosts)
    .from(social)
    .read(() => [])
    .intoDataset(rawPosts)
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
      connectors: [erp, social],
      datasets: [rawInvoices, rawPosts],
      syncs: [importInvoices, importPosts],
      workflows: [sendReminders],
      schedules: [daily, nightlyImport, nightlyPosts, onInvoice, ...schedules],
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
  // are purged with the rest of the branch's. The agent passes repair the branch's own turns. The notice
  // leaves out 'nightly-posts', which starts a sync of connected accounts: drop the filter from
  // `announceBranchMaintenance` and it names it.
  test("runs no cron schedule and no directory check", async () => {
    const notice = spyOn(console, "info").mockImplementation(() => {})

    try {
      expect(await passesOf(await upkeepHost())).toEqual([
        "agent-liveness",
        "agent-work",
        "jobs",
        "lake-retention",
        "ontology",
      ])
      expect(notice).toHaveBeenCalledTimes(1)
      expect(String(notice.mock.calls[0]?.[0])).toContain(
        "cron schedules do not run on their own clock on a branch ('daily-reminders', 'nightly-import')"
      )
    } finally {
      notice.mockRestore()
    }
  })

  // Who may run one now is `sixb.schedules.run`'s own test (`schedules.test.ts`).
  test.each([daily, nightlyImport])("still runs cron schedule $id now", async (schedule) => {
    const idle = defineSchedule("idle").cron("0 9 * * *")
    const host = await upkeepHost([idle])
    const sixb = createTestSixb(host)

    const run = await sixb.schedules.run(schedule.id)

    expect((await scheduleTriggers(host)).map((event) => event.payload)).toEqual([
      {
        scheduleId: schedule.id,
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
  test("refuses running now a schedule that starts a sync of connected accounts, before it fires", async () => {
    const host = await upkeepHost()

    const error = await rejectionOf(createTestSixb(host).schedules.run(nightlyPosts.id))

    expectRefusal(error, "schedule 'nightly-posts' starts sync 'import-posts'")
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

  // Production's subscribers read the project's own streams of the shared broker: what the branch
  // writes live is never there. Guard check: hand `options.broker` to the branch host unwrapped
  // (`runtime/host.ts`).
  test("keeps its live records from production's subscribers on a shared broker", async () => {
    const { broker } = createTestRuntimeDeps()
    const host = await branchHost({ broker })
    const stream = { projectId: PROJECT_ID, streamId: "live" }

    await host.broker.ensureStream({ projectId: PROJECT_ID, stream: { id: "live" } })
    await host.broker.append({ ...stream, records: [{ payload: "draft" }] })

    expect((await host.broker.read(stream)).records).toHaveLength(1)
    await broker.ensureStream({ projectId: PROJECT_ID, stream: { id: "live" } })
    expect((await broker.read(stream)).records).toEqual([])
  })
})
