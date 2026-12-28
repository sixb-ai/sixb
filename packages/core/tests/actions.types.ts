import {
  type ActionDefinition,
  type ActionSimulationOf,
  type ActionWritebackOf,
  type AuthorizablePrincipal,
  type CurrentUser,
  decimal,
  type DecimalValue,
  defineAction,
  defineObjectType,
  type InferActionParams,
  type InferSchemaOrRef,
  type JsonValue,
  link,
  type ObjectRef,
  type ObjectRefSchema,
  optional,
  param,
  prop,
  ref,
  stringEnum,
  type UserRef,
} from "../src"
import { createTestSixb } from "../src/testing"
import { createTestRuntimeDeps } from "./test-runtime-deps"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

function actionDefinition(action: unknown): ActionDefinition {
  return action as ActionDefinition
}

const Building = defineObjectType({
  id: "Building",
  name: "Building",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { required: true }),
  ],
})

const Room = defineObjectType({
  id: "Room",
  name: "Room",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("externalId", "string", { required: true }),
    prop("name", "string", { required: true }),
    prop("currentTemperature", "double", {
      mode: "telemetry",
      semanticType: "Temperature",
    }),
    prop("occupied", "boolean", { mode: "telemetry" }),
  ],
  links: [link("building", Building, { cardinality: "one" })],
})

const RoomRefSchema = ref(Room)
type _roomRefSchema = Expect<Equal<typeof RoomRefSchema, ObjectRefSchema<"Room">>>
type _roomRefValue = Expect<Equal<InferSchemaOrRef<typeof RoomRefSchema>, ObjectRef<"Room">>>

const setTemperature = actionDefinition(
  defineAction("setTemperature")
    .on(Room)
    .params({
      target: param("double"),
      mode: optional(param("string")),
    })
    .writeback(({ params, target }) => {
      const targetValue: number = params.target
      const mode: string | undefined = params.mode
      const name: string = target.properties.name
      const objectTypeId: string = target.objectTypeId

      // @ts-expect-error "bogus" does not exist on params
      const bogus = params.bogus

      void targetValue
      void mode
      void name
      void objectTypeId
      void bogus
    })
)

defineAction("validateTemperature")
  .on(Room)
  .params({
    target: param("double"),
  })
  .validate(({ params }) => {
    const targetValue: number = params.target
    void targetValue
  })
  .writeback(() => {})

const reboot = defineAction("reboot")
  .on(Room)
  .params({})
  .writeback(({ params }) => {
    // @ts-expect-error empty params do not expose arbitrary keys
    const force = params.force
    void force
  })

const runtimeFacade = defineAction("runtimeFacade")
  .on(Room)
  .params({})
  .writeback(async ({ sixb, read }) => {
    sixb.blobs.put({
      body: new Uint8Array([1, 2, 3]),
      expectedSizeBytes: 3,
      fileName: "payload.bin",
    })
    sixb.blobs.open("blob_id")
    sixb.blobs.stat("blob_id")

    // @ts-expect-error action blob capabilities do not expose destructive operations
    sixb.blobs.delete("blob_id")

    sixb.objects(Room).appendTelemetryBatch([{ id: "room:1", properties: {}, at: new Date() }])

    // @ts-expect-error the runtime (telemetry) facade cannot perform local object writes
    sixb.objects(Room).upsert({ properties: { id: "room:1" } })

    // @ts-expect-error the runtime (telemetry) facade cannot perform local object reads
    sixb.objects(Room).get("room:1")

    // writeback can enrich its external payload with side-effect-free reads
    read.objects(Room).get("room:1")
    read.objects(Room).query()

    const [temperatures, occupancy] = await read.telemetry.historyBatch({
      series: [
        { objectId: "room:1", property: Room.p.currentTemperature },
        { objectId: "room:1", property: Room.p.occupied },
      ],
      from: new Date("2026-01-01T00:00:00.000Z"),
      to: new Date("2026-02-01T00:00:00.000Z"),
    })
    const temperature: number = temperatures.points[0]?.value ?? 0
    const temperatureUnit: string | undefined = temperatures.points[0]?.unit
    const occupied: boolean = occupancy.points[0]?.value ?? false

    await read.telemetry.historyBatch({
      series: [
        {
          objectId: "room:1",
          // @ts-expect-error static properties cannot be used as telemetry series
          property: Room.p.name,
        },
      ],
    })

    void temperature
    void temperatureUnit
    void occupied
  })

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("title", "string"),
    prop("assignee", ref.user(), { nullable: true }),
    prop("owner", ref.user()),
    prop("watchers", { type: "array", items: ref.user() }),
  ],
})

defineAction("closeTicket")
  .on(Ticket)
  .params({})
  .validate(({ target, user, requestedBy }) => {
    type _user = Expect<Equal<typeof user, CurrentUser | null>>
    type _requestedBy = Expect<Equal<typeof requestedBy, AuthorizablePrincipal | undefined>>
    type _assignee = Expect<Equal<typeof target.properties.assignee, UserRef | null>>
    type _owner = Expect<Equal<typeof target.properties.owner, UserRef>>
    type _watchers = Expect<Equal<typeof target.properties.watchers, readonly UserRef[]>>

    if (requestedBy?.type === "user") {
      const watching: boolean = target.properties.watchers.some(
        (watcher) => watcher.id === requestedBy.id
      )
      void watching
    }
  })
  .writeback(({ requestedBy }) => {
    type _requestedBy = Expect<Equal<typeof requestedBy, AuthorizablePrincipal | undefined>>
  })
  .edits(({ objects, subject, requestedBy }) => {
    if (requestedBy) {
      // @ts-expect-error a service account is not a user reference: check requestedBy.type first
      objects(Ticket).byId(subject.primaryId).update({ assignee: requestedBy })
    }

    if (requestedBy?.type === "user") {
      type _user = Expect<Equal<typeof requestedBy, UserRef>>
      objects(Ticket).byId(subject.primaryId).update({ assignee: requestedBy })
    }
  })
  .effects(({ requestedBy }) => {
    type _requestedBy = Expect<Equal<typeof requestedBy, AuthorizablePrincipal | undefined>>
  })

defineAction("createTicket")
  .params({ title: param("string") })
  .validate(({ requestedBy }) => {
    type _requestedBy = Expect<Equal<typeof requestedBy, AuthorizablePrincipal | undefined>>
  })
  .edits(({ objects, params, user, requestedBy }) => {
    // @ts-expect-error no person may have requested the run: check user first
    objects(Ticket).create({ id: params.title, owner: user })

    if (user) objects(Ticket).create({ id: params.title, title: params.title, owner: user })

    if (requestedBy) {
      // @ts-expect-error a service account is not a user reference: check requestedBy.type first
      objects(Ticket).create({ id: params.title, owner: requestedBy })
    }

    if (requestedBy?.type !== "user") throw new Error("Only a project member can open a ticket.")
    objects(Ticket).create({ id: params.title, title: params.title, owner: requestedBy })
  })

defineAction("targetAlias")
  // @ts-expect-error object-scoped actions use .on(ObjectType), not .target(ObjectType)
  .target(Room)
  .params({})
  .writeback(() => {})

const setRequestTemperature = defineAction("setRequestTemperature")
  .on(Room)
  .params({
    target: param("double"),
  })
  .writeback(async () => {})

const assignRelatedRoom = defineAction("assignRelatedRoom")
  .on(Room)
  .params({
    relatedRoom: param(RoomRefSchema),
    fallbackRoom: optional(param(ref(Room))),
  })
  .writeback(({ params }) => {
    const relatedRoom: ObjectRef<"Room"> = params.relatedRoom
    const relatedRoomType: "Room" = params.relatedRoom.objectTypeId
    const fallbackRoom: ObjectRef<"Room"> | undefined = params.fallbackRoom

    // @ts-expect-error relatedRoom is a Room ref, not a SuiteRoom ref
    const suiteRoomRef: ObjectRef<"SuiteRoom"> = params.relatedRoom

    void relatedRoom
    void relatedRoomType
    void fallbackRoom
    void suiteRoomRef
  })

const updateRoomCategory = defineAction("updateRoomCategory")
  .on(Room)
  .params({
    requiredValue: param("string"),
    optionalValue: optional(param("string")),
    requiredNullable: param(stringEnum(["general_services", "construction"]), {
      nullable: true,
    }),
    optionalNullable: optional(param("timestamp", { nullable: true })),
    nullableRoom: optional(param(ref(Room), { nullable: true })),
  })
  .writeback(({ params }) => {
    const requiredValue: string = params.requiredValue
    const optionalValue: string | undefined = params.optionalValue
    const requiredNullable: "general_services" | "construction" | null = params.requiredNullable
    const optionalNullable: Date | null | undefined = params.optionalNullable
    const nullableRoom: ObjectRef<"Room"> | null | undefined = params.nullableRoom

    // @ts-expect-error non-nullable params cannot be null
    const invalidRequiredValue: null = params.requiredValue

    void requiredValue
    void optionalValue
    void requiredNullable
    void optionalNullable
    void nullableRoom
    void invalidRequiredValue
  })

type UpdateRoomCategoryParams = InferActionParams<(typeof updateRoomCategory)["params"]>
type _updateRoomCategoryParams = Expect<
  Equal<
    UpdateRoomCategoryParams,
    {
      requiredValue: string
      requiredNullable: "general_services" | "construction" | null
      optionalValue?: string
      optionalNullable?: Date | null
      nullableRoom?: ObjectRef<"Room"> | null
    }
  >
>

const maybeNullableOptions: { nullable: true } | undefined =
  Math.random() > 0.5 ? { nullable: true } : undefined
param("string", maybeNullableOptions)

const validNullableParams: UpdateRoomCategoryParams = {
  requiredValue: "required",
  requiredNullable: null,
  optionalNullable: null,
}

const missingRequiredNullable: UpdateRoomCategoryParams = {
  requiredValue: "required",
  // @ts-expect-error required nullable params may be null but cannot be omitted
  requiredNullable: undefined,
}

const invalidNonNullableParam: UpdateRoomCategoryParams = {
  // @ts-expect-error non-nullable params cannot be null
  requiredValue: null,
  requiredNullable: "general_services",
}

const createRoom = defineAction("createRoom")
  .params({
    id: param("string"),
    name: param("string"),
  })
  .validate(({ params }) => {
    const id: string = params.id

    // @ts-expect-error global validators do not expose target
    const primaryId = target.primaryId

    void id
    void primaryId
  })
  .edits(({ params, objects }) => {
    const id: string = params.id
    const name: string = params.name
    objects(Room).create({ id, name, externalId: id })

    // @ts-expect-error global action edits do not expose target
    const primaryId = target.primaryId

    void id
    void name
    void primaryId
  })

const createInvoice = defineAction("createInvoice")
  .params({
    amount: param("double"),
    note: optional(param("string")),
  })
  .writeback(async ({ params }) => {
    const amount: number = params.amount
    const note: string | undefined = params.note
    void amount
    void note
    return { externalId: "ext_1" }
  })
  .simulate(() => ({ externalId: "ext_1" }))
  .edits(({ objects, writeback }) => {
    const externalId: string = writeback.externalId
    objects(Room).byId("room:1").update({ name: externalId })
  })
  .effects(({ commit, writeback }) => {
    const externalId: string = writeback.externalId
    const changedObjects = commit.changes.objects
    void externalId
    void changedObjects
  })

defineAction("createExactInvoice")
  .params({ amount: param("decimal") })
  .writeback(({ params }) => {
    const amount: DecimalValue = params.amount
    const sameAmount: typeof amount = decimal("9007199254740993.01")

    // @ts-expect-error Decimal params cannot be treated as JS numbers.
    const numberAmount: number = params.amount

    void sameAmount
    void numberAmount
  })

defineAction("inspectRoomLinks")
  .on(Room)
  .params({})
  .edits(async ({ read, subject }) => {
    await read.objects(Room).byId(subject.primaryId).listLinks(Room.l.building)

    // @ts-expect-error action read listLinks requires a link token, not a plain id object
    await read.objects(Room).byId(subject.primaryId).listLinks({ id: "building" })
  })

defineAction("writebackOnly")
  .params({})
  .writeback(async () => {})

// Regression check: remove the intersected handler that validates WritebackResult from both builders
// in actions/types/definitions.ts, then run `bun --filter @sixb/core typecheck`.
// The non-JSON cases below must fail with unused @ts-expect-error directives.
const globalWriteback = defineAction("globalWritebackResult").params({})
const objectWriteback = defineAction("objectWritebackResult").on(Room).params({})
const writebackDate = new Date("2026-01-01T00:00:00.000Z")

// @ts-expect-error Date must be serialized explicitly
globalWriteback.writeback(() => writebackDate)
// @ts-expect-error async results must also be JSON
globalWriteback.writeback(async () => writebackDate)
// @ts-expect-error nested Date values are not JSON
globalWriteback.writeback(() => ({ rows: [{ at: writebackDate }] }))
// @ts-expect-error nested async Date values are not JSON
globalWriteback.writeback(async () => ({ rows: [{ at: writebackDate }] }))
// @ts-expect-error Date must be serialized explicitly
objectWriteback.writeback(() => writebackDate)
// @ts-expect-error async results must also be JSON
objectWriteback.writeback(async () => writebackDate)
// @ts-expect-error nested Date values are not JSON
objectWriteback.writeback(() => ({ rows: [{ at: writebackDate }] }))
// @ts-expect-error nested async Date values are not JSON
objectWriteback.writeback(async () => ({ rows: [{ at: writebackDate }] }))

// @ts-expect-error bigint is not JSON
globalWriteback.writeback(() => 1n)
// @ts-expect-error functions are not JSON
objectWriteback.writeback(() => () => "result")
// @ts-expect-error Map is not a JSON object
globalWriteback.writeback(async () => new Map([["id", "ext_1"]]))
// @ts-expect-error undefined is only accepted as the entire result
objectWriteback.writeback(() => ({ at: undefined }))

interface WritebackReceipt {
  readonly id: string
  readonly metadata: { readonly at: string }
  readonly note?: string
}

const writebackReceipt: WritebackReceipt = {
  id: "receipt_1",
  metadata: { at: writebackDate.toISOString() },
}
globalWriteback
  .writeback(() => writebackReceipt)
  .simulate(() => writebackReceipt)
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, WritebackReceipt>>
  })
objectWriteback
  .writeback(async () => ({ receipts: [writebackReceipt] as const }))
  .simulate(() => ({ receipts: [writebackReceipt] as const }))
  .edits(({ writeback }) => {
    type _result = Expect<
      Equal<typeof writeback, { readonly receipts: readonly [WritebackReceipt] }>
    >
  })

interface InvalidWritebackReceipt {
  readonly at: Date
}
const invalidWritebackReceipt: InvalidWritebackReceipt = { at: writebackDate }
// @ts-expect-error JSON validation also checks fields of interfaces
globalWriteback.writeback(() => invalidWritebackReceipt)
// @ts-expect-error nested async interfaces must also have JSON fields
objectWriteback.writeback(async () => ({ receipts: [invalidWritebackReceipt] }))

const unknownWritebackResult: unknown = writebackReceipt
// @ts-expect-error unknown external results must be validated before returning them
globalWriteback.writeback(() => unknownWritebackResult)

globalWriteback
  .writeback(() => ({
    at: writebackDate.toISOString(),
    values: ["paid", 1, true, null] as const,
  }))
  .simulate(() => ({ at: writebackDate.toISOString(), values: ["paid", 1, true, null] as const }))
  .edits(({ writeback }) => {
    type _result = Expect<
      Equal<
        typeof writeback,
        { readonly at: string; readonly values: readonly ["paid", 1, true, null] }
      >
    >
  })
  .effects(({ writeback }) => {
    type _values = Expect<Equal<typeof writeback.values, readonly ["paid", 1, true, null]>>
  })

objectWriteback
  .writeback(async () => [writebackDate.toISOString(), { status: "paid" }] as const)
  .simulate(() => [writebackDate.toISOString(), { status: "paid" }] as const)
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, readonly [string, { readonly status: "paid" }]>>
  })
  .effects(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, readonly [string, { readonly status: "paid" }]>>
  })

globalWriteback
  .writeback(() => {})
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })
globalWriteback
  .writeback(async () => {})
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })
objectWriteback
  .writeback(() => {})
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })
objectWriteback
  .writeback(async () => {})
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })
globalWriteback
  .writeback(() => undefined)
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })
objectWriteback
  .writeback(async () => null)
  .edits(({ writeback }) => {
    type _result = Expect<Equal<typeof writeback, null>>
  })

defineAction("editsOnly")
  .params({})
  .edits(({ objects }) => {
    objects(Room).create({ id: "room:1", externalId: "R1", name: "Room 1" })
  })

defineAction("badEditsReturn")
  .params({})
  // @ts-expect-error edits handlers must record through objects and cannot return an EditBatch
  .edits(() => ({
    version: 1,
    operations: [],
  }))

defineAction("badEditsContext")
  .params({})
  // @ts-expect-error edits do not expose the full runtime
  .edits(({ sixb }) => {
    void sixb
  })

defineAction("legacy")
  .params({})
  // @ts-expect-error action execution is defined through writeback
  .run(async () => {})

defineAction("effectsWithoutEdits")
  .params({})
  // @ts-expect-error effects require edits
  .effects(async () => {})

const sixb = createTestSixb({
  ontology: [Room],
  actions: [
    actionDefinition(setTemperature),
    actionDefinition(reboot),
    actionDefinition(runtimeFacade),
    actionDefinition(setRequestTemperature),
    actionDefinition(assignRelatedRoom),
    actionDefinition(createRoom),
    actionDefinition(createInvoice),
  ],
  ...createTestRuntimeDeps(),
})

type AssignRelatedRoomParams = InferActionParams<(typeof assignRelatedRoom)["params"]>

const validAssignRelatedRoomParams: AssignRelatedRoomParams = {
  relatedRoom: { objectTypeId: "Room", primaryId: "room:2" },
}

const invalidAssignRelatedRoomParams: AssignRelatedRoomParams = {
  relatedRoom: {
    // @ts-expect-error objectTypeId must match ref(Room)
    objectTypeId: "SuiteRoom",
    primaryId: "suite:1",
  },
}

void sixb
sixb.actions.request({
  actionId: "createRoom",
  params: {
    id: "room:1",
    name: "Room 1",
  },
})
sixb.actions.request({
  actionId: "setTemperature",
  subject: { kind: "object", objectTypeId: "Room", primaryId: "room:1" },
  params: { target: 22 },
})
sixb.actions.request({
  // @ts-expect-error global action request API is actionId-based
  action: createRoom,
  params: {
    id: "room:1",
  },
})
sixb
  .objects(Room)
  .byId("room:1")
  .requestAction({
    action: setRequestTemperature,
    params: { target: 22 },
  })
sixb.objects(Room).requestAction({
  id: "room:1",
  action: setRequestTemperature,
  params: { target: 22 },
})

const invalidRequestTemperatureParams: InferActionParams<(typeof setRequestTemperature)["params"]> =
  {
    // @ts-expect-error target must be numeric
    target: "22",
  }

void validAssignRelatedRoomParams
void invalidAssignRelatedRoomParams
void invalidRequestTemperatureParams
void validNullableParams
void missingRequiredNullable
void invalidNonNullableParam

// The writeback's value stays on the action, whatever phase it ends with. Regression check: remove
// `[actionWritebackValueType]` from `BaseActionDefinition` (actions/types/definitions.ts): the
// actions ending with `.edits()` or `.simulate()` read as `unknown`, and these fail.
const issueReceipt = defineAction("issueReceipt")
  .on(Room)
  .params({})
  .writeback(async () => ({ receiptId: "rcpt_1" as string, amount: 12 as number }))
const issueReceiptSimulated = issueReceipt.simulate(({ simulated }) => ({
  receiptId: simulated.id("rcpt"),
  amount: 0,
}))
const issueReceiptEdited = issueReceiptSimulated.edits(({ writeback }) => {
  const receiptId: string = writeback.receiptId
  void receiptId
})
const issueReceiptNotified = issueReceiptEdited.effects(() => {})
const pressRoomButton = defineAction("pressRoomButton")
  .on(Room)
  .params({})
  .writeback(async () => {})
  .simulate(() => {})
  .edits(() => {})
const renameRoom = defineAction("renameRoom")
  .on(Room)
  .params({})
  .edits(() => {})

type Receipt = { readonly receiptId: string; readonly amount: number }
type _WritebackAfterWriteback = Expect<Equal<ActionWritebackOf<typeof issueReceipt>, Receipt>>
type _WritebackAfterSimulate = Expect<
  Equal<ActionWritebackOf<typeof issueReceiptSimulated>, Receipt>
>
type _WritebackAfterEdits = Expect<Equal<ActionWritebackOf<typeof issueReceiptEdited>, Receipt>>
type _WritebackAfterEffects = Expect<Equal<ActionWritebackOf<typeof issueReceiptNotified>, Receipt>>
type _WritebackReturningNothing = Expect<Equal<ActionWritebackOf<typeof pressRoomButton>, null>>
type _NoWriteback = Expect<Equal<ActionWritebackOf<typeof renameRoom>, undefined>>

// `.simulate()` returns what the writeback would: its shape is checked against the writeback's.
issueReceipt.simulate(({ target, params, read, simulated }) => {
  const roomName: string = target.properties.name
  void params
  void read
  return { receiptId: simulated.id("rcpt"), amount: roomName.length }
})
// @ts-expect-error a simulated reply must hold every field the writeback returns
issueReceipt.simulate(() => ({ receiptId: "sim_rcpt_1" }))
// @ts-expect-error a simulated reply must have the writeback's field types
issueReceipt.simulate(() => ({ receiptId: "sim_rcpt_1", amount: "12" }))
defineAction("simulateGlobal")
  .params({ amount: param("double") })
  .writeback(async ({ params }) => ({ chargedCents: Math.round(params.amount * 100) }))
  .simulate(async ({ params, simulated }) => {
    void simulated
    return { chargedCents: Math.round(params.amount * 100) }
  })
  .edits(({ writeback }) => {
    const chargedCents: number = writeback.chargedCents
    void chargedCents
  })

// Edits that read a reply need `.simulate()` first: on a branch it answers in place of the writeback.
// A writeback that returns nothing needs none: the branch answers with no reply. Regression check:
// make `GlobalActionAfterWriteback`/`ObjectActionAfterWriteback` (actions/types/definitions.ts)
// always the builder for a writeback that returns nothing: the expected errors go unused.
// @ts-expect-error edits after a writeback that returns a value declare `.simulate()` first
issueReceipt.edits(() => {})
defineAction("chargeGlobal")
  .params({})
  .writeback(async () => ({ chargedCents: 100 as number }))
  // @ts-expect-error edits after a writeback that returns a value declare `.simulate()` first
  .edits(({ writeback }) => {
    // The handler stays typed, and so does the rest of the chain: one error, at `.edits()`.
    const chargedCents: number = writeback.chargedCents
    void chargedCents
  })
  .effects(({ writeback }) => {
    const chargedCents: number = writeback.chargedCents
    void chargedCents
  })
const emailRoom = defineAction("emailRoom")
  .on(Room)
  .params({})
  .writeback(async () => {})
  .edits(({ writeback }) => {
    type _reply = Expect<Equal<typeof writeback, null>>
  })
const clearRoom = defineAction("clearRoom")
  .params({})
  .writeback(() => null)
  .edits(({ writeback }) => {
    type _reply = Expect<Equal<typeof writeback, null>>
  })
// A reply typed `any` is a reply: any JSON, which the edits read only once `.simulate()` answers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what an untyped `response.json()` returns
const untypedReply = (): Promise<any> => Promise.resolve({ id: "ext_1" })
defineAction("syncRoom")
  .params({})
  .writeback(() => untypedReply())
  // @ts-expect-error edits after a writeback that returns a value declare `.simulate()` first
  .edits(() => {})
defineAction("syncRoomSimulated")
  .params({})
  .writeback(() => untypedReply())
  .simulate(() => ({ id: "sim_1" }))
  .edits(({ writeback }) => {
    type _reply = Expect<Equal<typeof writeback, JsonValue>>
  })

// Without edits, nothing reads the reply: a writeback that returns a value is a whole action.
const pingRoom: ActionDefinition = defineAction("pingRoom")
  .on(Room)
  .params({})
  .writeback(async () => ({ pongAt: "now" as string }))
void emailRoom
void clearRoom
void pingRoom

// `.simulate()` comes once, right after `.writeback()`.
const withoutWriteback = defineAction("simulateWithoutWriteback").params({})
// @ts-expect-error an action without a writeback has nothing to simulate
withoutWriteback.simulate(() => null)
// @ts-expect-error `.simulate()` comes before `.edits()`
issueReceiptEdited.simulate(() => ({ receiptId: "sim_rcpt_1", amount: 0 }))
// @ts-expect-error `.simulate()` is declared once
issueReceiptSimulated.simulate(() => ({ receiptId: "sim_rcpt_1", amount: 0 }))

// A request decides the writeback with the writeback's own type, and only for an action with one.
sixb.objects(Room).requestAction({
  id: "room:1",
  action: issueReceiptEdited,
  params: {},
  simulate: { writeback: { receiptId: "rcpt_requested", amount: 3 } },
})
sixb
  .objects(Room)
  .byId("room:1")
  .requestAction({ action: issueReceiptNotified, params: {}, simulate: { fail: "Card declined" } })
// A writeback that returns nothing has no reply to decide, only a failure.
sixb.objects(Room).requestAction({
  id: "room:1",
  action: pressRoomButton,
  params: {},
  simulate: { fail: "The button is stuck" },
})
sixb.objects(Room).requestAction({
  id: "room:1",
  action: pressRoomButton,
  params: {},
  // @ts-expect-error a writeback that returns nothing has no reply to decide
  simulate: { writeback: null },
})
sixb.objects(Room).requestAction({
  id: "room:1",
  action: issueReceiptEdited,
  params: {},
  // @ts-expect-error the reply has the writeback's type
  simulate: { writeback: { receiptId: 7, amount: 3 } },
})
sixb.objects(Room).requestAction({
  id: "room:1",
  action: issueReceiptEdited,
  params: {},
  // @ts-expect-error a request decides a reply or a failure, not both
  simulate: { writeback: { receiptId: "rcpt", amount: 3 }, fail: "Card declined" },
})
sixb.objects(Room).requestAction({
  id: "room:1",
  action: renameRoom,
  params: {},
  // @ts-expect-error an action without a writeback has nothing to simulate
  simulate: { fail: "Card declined" },
})
type _SimulationOfAction = Expect<
  Equal<
    ActionSimulationOf<typeof issueReceiptEdited>,
    | { readonly writeback: Receipt; readonly fail?: never }
    | { readonly fail: string; readonly writeback?: never }
  >
>
type _SimulationOfNoReply = Expect<
  Equal<
    ActionSimulationOf<typeof pressRoomButton>,
    { readonly fail: string; readonly writeback?: never }
  >
>
