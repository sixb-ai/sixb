import {
  type CurrentGroupsRef,
  col,
  currentGroups,
  currentUser,
  defineAction,
  defineDataset,
  defineGroup,
  defineObjectType,
  defineProjection,
  type GroupIdColumn,
  type GroupRef,
  groupRef,
  type InferObjectProperties,
  type InferSchema,
  type ObjectWhereBuilder,
  type ObjectWhereClause,
  param,
  prop,
  ref,
  type Sixb,
  userRef,
} from "../src"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const support = defineGroup("support")

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("title", "string"),
    prop("team", ref.group(), { nullable: true }),
    prop("sharedWith", { type: "array", items: ref.group() }),
    prop("owner", ref.user()),
  ],
})

type TicketProperties = InferObjectProperties<typeof Ticket>

export type GroupRefInference = [
  Expect<Equal<ReturnType<typeof ref.group>, "groupRef">>,
  Expect<Equal<GroupRef, { readonly type: "group"; readonly id: string }>>,
  Expect<Equal<InferSchema<"groupRef">, GroupRef>>,
  Expect<Equal<ReturnType<typeof groupRef>, GroupRef>>,
  Expect<Equal<ReturnType<typeof currentGroups>, CurrentGroupsRef>>,
  Expect<Equal<TicketProperties["team"], GroupRef | null | undefined>>,
  Expect<Equal<TicketProperties["sharedWith"], GroupRef[] | undefined>>,
]

export function groupPredicates(where: ObjectWhereBuilder<typeof Ticket>): void {
  where.p.team.eq(groupRef(support))
  where.p.team.in([groupRef("field"), null])
  where.p.team.in(currentGroups())
  where.p.team.in([currentGroups(), groupRef(support)])
  where.p.sharedWith.contains(groupRef(support))
  where.p.sharedWith.contains(currentGroups())

  // @ts-expect-error a group reference is not a bare id
  where.p.team.eq("support")
  // @ts-expect-error nor a user reference
  where.p.team.eq(userRef("usr_1"))
  // @ts-expect-error a reader may be in several groups: match them with in
  where.p.team.eq(currentGroups())
  // @ts-expect-error currentGroups() only matches group references
  where.p.title.in(currentGroups())
  // @ts-expect-error nor user references
  where.p.owner.in(currentGroups())
  // @ts-expect-error currentUser() only compares with user references
  where.p.team.in([currentUser()])
  // @ts-expect-error a range operator takes the property's own value
  where.p.team.lt(currentGroups())
}

export const handWrittenClauses: readonly ObjectWhereClause<typeof Ticket>[] = [
  { op: "in", propertyId: "team", values: [currentGroups()] },
  { op: "contains", propertyId: "sharedWith", value: currentGroups() },
  // @ts-expect-error eq compares one group, never currentGroups()
  { op: "eq", propertyId: "team", value: currentGroups() },
]

declare const sixb: Sixb

export async function groupValues(): Promise<void> {
  await sixb.objects(Ticket).upsert({
    properties: { id: "t1", team: groupRef(support), sharedWith: [groupRef("field")] },
  })
  // @ts-expect-error currentGroups() cannot be stored
  await sixb.objects(Ticket).upsert({ properties: { id: "t1", team: currentGroups() } })

  await sixb.users.list({ group: support })
  await sixb.users.list({ group: "support" })
  await sixb.users.list({ group: groupRef(support) })
}

export const routeTicket = defineAction("route-ticket")
  .on(Ticket)
  .params({ team: param(ref.group()), others: param({ type: "array", items: ref.group() }) })
  .validate(({ target, params }) => {
    const held: GroupRef | null = target.properties.team
    const shared: readonly GroupRef[] = target.properties.sharedWith
    const others: readonly GroupRef[] = params.others
    if (held?.id === params.team.id && shared.length === others.length) {
      return { error: "Nothing changes." }
    }
  })
  .edits(({ objects, subject, params }) => {
    objects(Ticket)
      .byId(subject.primaryId)
      .update({ team: params.team, sharedWith: [...params.others] })
  })

const tickets = defineDataset("tickets", {
  schema: [
    col("ticket_id", "string"),
    col("team_id", "string", { nullable: true }),
    col("team_ids", "json"),
    col("team_count", "int64"),
  ],
})

const AssignedTicket = defineObjectType({
  id: "AssignedTicket",
  name: "Assigned ticket",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("team", ref.group(), { required: true }),
  ],
})

export type GroupIdColumnInference = [
  Expect<Equal<ReturnType<typeof groupRef.fromId<"team_id">>, GroupIdColumn<"team_id">>>,
]

export function groupIdMappings(): void {
  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    .properties({
      id: "ticket_id",
      team: groupRef.fromId("team_id"),
      sharedWith: groupRef.fromId("team_ids"),
    })

  // An id the project does not define is kept, so a required property may be mapped too.
  defineProjection("tickets", AssignedTicket)
    .fromDataset(tickets)
    .properties({ id: "ticket_id", team: groupRef.fromId("team_id") })

  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    // @ts-expect-error a bare column name does not say that it holds group ids
    .properties({ id: "ticket_id", team: "team_id" })

  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    // @ts-expect-error a group id comes from a string column
    .properties({ id: "ticket_id", team: groupRef.fromId("team_count") })

  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    // @ts-expect-error a list of groups comes from a json column
    .properties({ id: "ticket_id", sharedWith: groupRef.fromId("team_id") })

  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    // @ts-expect-error only a ref.group() property holds a group
    .properties({ id: "ticket_id", title: groupRef.fromId("team_id") })

  defineProjection("tickets", Ticket)
    .fromDataset(tickets)
    // @ts-expect-error a user property holds no group
    .properties({ id: "ticket_id", owner: groupRef.fromId("team_id") })
}
