import { describe, expect, test } from "bun:test"
import {
  can,
  currentUser,
  defineObjectType,
  defineOntology,
  defineSchedule,
  events,
  link,
  OntologyRegistry,
  prop,
  ref,
} from "../src"
import { NO_RULE_PROPERTIES, ruleProperties } from "../src/events/rule-properties"
import type { GrantDefinition } from "../src/security/types"
import { resolveViewCondition, type ViewCondition } from "../src/security/view-conditions"

const filterable = { query: { searchable: true, filterable: true } } as const

const Team = defineObjectType({
  id: "Team",
  name: "Team",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("status", "string", filterable),
    prop("owner", ref.user(), { nullable: true, ...filterable }),
    prop("priority", "integer", filterable),
    prop("body", "string"),
  ],
  links: [link("team", Team, { cardinality: "one", properties: [prop("role", "string")] })],
})

const Incident = defineObjectType({
  id: "Incident",
  name: "Incident",
  extends: Ticket,
  properties: [prop("severity", "string", filterable)],
})

const ontology = new OntologyRegistry({
  sources: [
    defineOntology({ id: "rules", version: "1.0.0", objectTypes: [Team, Ticket, Incident] }),
  ],
})

function viewCondition(roleId: string, grant: GrantDefinition): ViewCondition {
  const condition = resolveViewCondition(roleId, grant, ontology)
  if (!condition) throw new Error("expected a view condition")
  return condition
}

describe("ruleProperties", () => {
  test("a view condition covers its type and every subtype", () => {
    const rules = ruleProperties({
      ontology,
      viewConditions: [
        viewCondition(
          "mine",
          can
            .view(Ticket)
            .where((ticket) =>
              ticket.or(ticket.p.owner.eq(currentUser()), ticket.p.status.neq("draft"))
            )
        ),
      ],
      schedules: [],
    })

    expect(rules.object(Ticket.id)).toEqual(["owner", "status"])
    expect(rules.object(Incident.id)).toEqual(["owner", "status"])
    expect(rules.object(Team.id)).toBeUndefined()
  })

  test("a schedule condition covers the one type or link its selector names", () => {
    const rules = ruleProperties({
      ontology,
      viewConditions: [],
      schedules: [
        defineSchedule("urgent")
          .on(events.object(Ticket).updated())
          .where((event) => event.object.p.priority.gt(3)),
        defineSchedule("lead")
          .on(events.object(Ticket).link(Ticket.l.team).created())
          .where((event) => event.link.p.role.eq("lead")),
        // A condition on the target names no property of the link.
        defineSchedule("assigned")
          .on(events.object(Ticket).link(Ticket.l.team).created())
          .where((event) => event.target.is(Team)),
        defineSchedule("any-update").on(events.object(Team).updated()),
      ],
    })

    expect(rules.object(Ticket.id)).toEqual(["priority"])
    expect(rules.object(Incident.id)).toBeUndefined()
    expect(rules.link(Ticket.id, "team")).toEqual(["role"])
    expect(rules.link(Incident.id, "team")).toBeUndefined()
    expect(rules.object(Team.id)).toBeUndefined()
  })

  test("both kinds of rule on one type are merged", () => {
    const rules = ruleProperties({
      ontology,
      viewConditions: [
        viewCondition(
          "open",
          can.view(Ticket).where((ticket) => ticket.p.status.eq("open"))
        ),
      ],
      schedules: [
        defineSchedule("closed")
          .on(events.object(Ticket).updated())
          .where((event) =>
            event.object.all(event.object.p.status.eq("closed"), event.object.p.priority.gte(2))
          ),
      ],
    })

    expect(rules.object(Ticket.id)).toEqual(["priority", "status"])
  })

  test("a project without conditions has no rule properties", () => {
    expect(ruleProperties({ ontology, viewConditions: [], schedules: [] })).toBe(NO_RULE_PROPERTIES)
  })
})
