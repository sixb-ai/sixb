import { describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  defineSync,
  events,
  prop,
  SixbHost,
} from "../src"
import { emptyGrantIndex, type GrantIndex } from "../src/authorization"
import {
  CronValidationError,
  defineSchedule,
  isScheduleDefinition,
  ScheduleValidationError,
} from "../src/schedules"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

describe("defineSchedule", () => {
  test.each([
    [
      "an empty id",
      () => defineSchedule(""),
      ScheduleValidationError,
      "Schedule id must not be empty",
    ],
    [
      "a whitespace-only id",
      () => defineSchedule("   "),
      ScheduleValidationError,
      "Schedule id must not be empty",
    ],
    [
      "an empty cron expression",
      () => defineSchedule("s1").cron(""),
      ScheduleValidationError,
      "Schedule cron expression must not be empty",
    ],
    [
      "an invalid cron expression",
      () => defineSchedule("s1").cron("not-a-cron"),
      CronValidationError,
      "Invalid cron expression",
    ],
    [
      "an invalid timezone",
      () => defineSchedule("s1").cron("0 * * * *", { timezone: "Invalid/TZ" }),
      ScheduleValidationError,
      "Invalid timezone 'Invalid/TZ'",
    ],
  ] as const)("rejects %s", (_name, define, ErrorClass, message) => {
    expect(define).toThrow(ErrorClass)
    expect(define).toThrow(message)
  })

  test("builds a cron schedule definition, keeping a timezone only when given", () => {
    const schedule = defineSchedule("nightly-sync").cron("0 0 * * *")

    expect(schedule.kind).toBe("schedule")
    expect(schedule.id).toBe("nightly-sync")
    expect(schedule.trigger).toEqual({ type: "cron", expression: "0 0 * * *" })
    expect("timezone" in schedule.trigger).toBe(false)

    expect(
      defineSchedule("paris-sync").cron("0 0 * * *", { timezone: "Europe/Paris" }).trigger
    ).toEqual({ type: "cron", expression: "0 0 * * *", timezone: "Europe/Paris" })
  })
})

test.each([
  ["a defined schedule", defineSchedule("s1").cron("0 * * * *"), true],
  ["null", null, false],
  ["a wrong kind", { kind: "sync", id: "s1", trigger: { type: "cron" } }, false],
  ["a missing trigger", { kind: "schedule", id: "s1" }, false],
  ["a missing id", { kind: "schedule", trigger: { type: "cron" } }, false],
] as const)("isScheduleDefinition recognizes %s", (_name, value, expected) => {
  expect(isScheduleDefinition(value)).toBe(expected)
})

describe("sixb.schedules.run", () => {
  const nightly = defineSchedule("nightly").cron("0 2 * * *")
  const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
  const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
  const salaries = defineDataset("hr.salaries", { schema: [col("id", "string")] })
  const Order = defineObjectType({
    id: "Order",
    name: "Order",
    properties: [prop("id", "string", { required: true, primary: true })],
  })
  const importInvoices = defineSync("import-invoices")
    .when(nightly)
    .from(erp)
    .read(() => [])
    .intoDataset(rawInvoices)

  function project() {
    return new SixbHost({
      id: "schedules-run",
      ...createTestRuntimeDeps(),
      ontology: [],
      connectors: [erp],
      datasets: [rawInvoices],
      syncs: [importInvoices],
      schedules: [nightly],
    })
  }

  function personWith(host: SixbHost, grants: Partial<GrantIndex>) {
    return createTestSixb(host, {
      authorization: {
        principal: { type: "user", id: "usr_ada" },
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), ...grants },
      },
    })
  }

  test("lists what the caller may run, and all of it to who manages the source", () => {
    const host = project()
    const runsTheSync: Partial<GrantIndex> = { "run:sync": new Set([importInvoices.id]) }
    const starts = [{ kind: "sync" as const, id: importInvoices.id }]
    const listed = (grants: Partial<GrantIndex>) => personWith(host, grants).schedules.listStarts()

    expect(listed({})).toEqual([])
    expect(listed(runsTheSync)).toEqual([
      { schedule: nightly, starts, canViewSource: true, canRun: false },
    ])
    // It starts something they may not run, so they see none of it and cannot fire it.
    expect(listed({ "manage:source": true })).toEqual([
      { schedule: nightly, starts: [], canViewSource: true, canRun: false },
    ])
    expect(listed({ ...runsTheSync, "manage:source": true })).toEqual([
      { schedule: nightly, starts, canViewSource: true, canRun: true },
    ])
  })

  // Whoever may run a sync sees when it starts, not what else the project holds.
  test("says who may see what an event is about", () => {
    const onEvent = (
      id: string,
      selector: Parameters<ReturnType<typeof defineSchedule>["on"]>[0]
    ) => {
      const schedule = defineSchedule(id).on(selector)
      const sync = defineSync(`after-${id}`)
        .when(schedule)
        .from(erp)
        .read(() => [])
        .intoDataset(rawInvoices)
      return { schedule, sync }
    }
    const each = [
      onEvent("dataset", events.dataset(salaries).updated()),
      onEvent("sync", events.sync(importInvoices).succeeded()),
      onEvent("type", events.object(Order).updated()),
      onEvent("one-object", events.object(Order).byId("order-1").updated()),
    ]
    const host = new SixbHost({
      id: "schedules-run",
      ...createTestRuntimeDeps(),
      ontology: [Order],
      connectors: [erp],
      datasets: [rawInvoices, salaries],
      syncs: [importInvoices, ...each.map(({ sync }) => sync)],
      schedules: [nightly, ...each.map(({ schedule }) => schedule)],
    })
    const seen = (grants: Partial<GrantIndex>) =>
      personWith(host, {
        ...grants,
        "run:sync": new Set([...each.map(({ sync }) => sync.id), ...(grants["run:sync"] ?? [])]),
      })
        .schedules.listStarts()
        .flatMap(({ schedule, canViewSource }) =>
          canViewSource && schedule !== nightly ? [schedule.id] : []
        )

    expect(seen({})).toEqual([])
    expect(seen({ "view:dataset": new Set([salaries.id]) })).toEqual(["dataset"])
    expect(seen({ "run:sync": new Set([importInvoices.id]) })).toEqual(["sync"])
    // One object may be hidden from someone who sees its type.
    expect(seen({ "view:object": new Set([Order.id]) })).toEqual(["type"])
    expect(seen({ "manage:source": true })).toEqual(["dataset", "sync", "type", "one-object"])
  })

  async function triggered(host: SixbHost) {
    const events = await host.events.read({ limit: 10 })
    return events.filter((event) => event.type === "schedule.triggered")
  }

  // What a schedule starts runs as on its clock, not as the caller: a member who may run the
  // sync for their own account would start it for everyone's. Guard check: drop the
  // `source.manage` assertion from `SchedulesRuntime.run` (`schedules/execution.ts`): Ada fires
  // the schedule with the sync's run grant alone.
  test("takes managing the project's source, besides the run grant of what it starts", async () => {
    const host = project()
    const runsTheSync: Partial<GrantIndex> = { "run:sync": new Set([importInvoices.id]) }

    const ada = personWith(host, runsTheSync)
    expect(String(await ada.schedules.run(nightly.id).catch((error) => error))).toContain(
      "not allowed to manage the project's source"
    )

    const developer = personWith(host, { "manage:source": true })
    expect(String(await developer.schedules.run(nightly.id).catch((error) => error))).toContain(
      "not allowed to run sync 'import-invoices'"
    )

    expect(await triggered(host)).toEqual([])

    const both = personWith(host, { ...runsTheSync, "manage:source": true })
    const run = await both.schedules.run(nightly.id)

    expect((await triggered(host)).map((event) => event.payload)).toEqual([
      {
        scheduleId: nightly.id,
        occurrenceAt: run.triggeredAt,
        triggeredAt: run.triggeredAt,
        occurrenceKey: run.occurrenceKey,
      },
    ])
  })
})
