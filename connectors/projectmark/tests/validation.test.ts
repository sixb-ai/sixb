import { afterEach, describe, expect, test } from "bun:test"
import type {
  ProjectMarkClient,
  ProjectMarkOpportunity,
  ProjectMarkOpportunityUpdateInput,
  ProjectMarkWebhookCreateInput,
} from "../src"
import { connect, json, recordFetch, rejection } from "./helpers"

const OPPORTUNITY = "497f6eca-6276-4993-bfeb-53cbbbba6f08"
const TEAM = "e5f6a7b8-9012-4456-b89a-bcdef0123456"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Runs a call that must be refused before any request leaves. */
async function refused(call: (client: ProjectMarkClient) => Promise<unknown>): Promise<string> {
  const calls = recordFetch(() => json({}))

  const error = await rejection(call(await connect()))

  expect(calls).toHaveLength(0)

  return String(error)
}

describe("ids", () => {
  test.each([
    ["..", "a parent path"],
    ["a/b", "a second segment"],
    ["a?b=c", "a query string"],
    ["", "nothing"],
  ])("refuses %p as a record id: it would add %s to the route", async (id) => {
    expect(await refused((client) => client.opportunities.get(id))).toContain(
      "Invalid opportunity id"
    )
  })

  test("names the id that is wrong when a route has several", async () => {
    expect(
      await refused((client) => client.opportunities.contacts.remove(OPPORTUNITY, "../x"))
    ).toContain("Invalid contact id")

    expect(
      await refused((client) => client.companyProjects.workforceTeams.get("../x", TEAM))
    ).toContain("Invalid project id")

    expect(
      await refused((client) =>
        client.opportunities.workforceTeams.members.remove(OPPORTUNITY, TEAM, "")
      )
    ).toContain("Invalid member id")
  })

  test("refuses a professional id that is not a positive integer", async () => {
    expect(await refused((client) => client.professionals.get(0))).toContain(
      "professional id must be an integer >= 1"
    )
    expect(await refused((client) => client.professionals.delete(1.5))).toContain(
      "professional id must be an integer >= 1"
    )
  })
})

describe("list options", () => {
  test.each([
    [{ page: 0 }, "page must be an integer >= 1"],
    [{ amount: 0 }, "amount must be an integer >= 1"],
    [{ amount: 501 }, "amount must be at most 500"],
    [{ updatedAt: "last week" }, "updatedAt must be a Date or an ISO 8601 string"],
    [{ createdAt: new Date("nope") }, "createdAt is an invalid Date"],
  ])("refuses %o", async (options, message) => {
    expect(await refused((client) => client.opportunities.list(options))).toContain(message)
  })
})

describe("required fields", () => {
  test("an opportunity needs an id, a title and a stage", async () => {
    const input = { id: OPPORTUNITY, title: "Clinic", stageId: "stage" }

    expect(await refused((client) => client.opportunities.create({ ...input, id: "" }))).toContain(
      "Invalid opportunity id"
    )
    expect(
      await refused((client) => client.opportunities.create({ ...input, title: " " }))
    ).toContain("title must not be empty")
    expect(
      await refused((client) => client.opportunities.create({ ...input, stageId: "" }))
    ).toContain("stageId must not be empty")
    expect(
      await refused((client) => client.opportunities.update(OPPORTUNITY, { title: "" }))
    ).toContain("title must not be empty")
  })

  test("a link needs its role where ProjectMark requires one", async () => {
    expect(
      await refused((client) =>
        client.opportunities.contacts.update(OPPORTUNITY, OPPORTUNITY, { role: "" })
      )
    ).toContain("role must not be empty")

    expect(
      await refused((client) =>
        client.opportunities.companies.add(OPPORTUNITY, OPPORTUNITY, { opportunityRole: "" })
      )
    ).toContain("opportunityRole must not be empty")
  })

  test("a team needs a name and a company, a member a professional", async () => {
    const teams = (client: ProjectMarkClient) => client.opportunities.workforceTeams

    expect(
      await refused((client) =>
        teams(client).create(OPPORTUNITY, { id: TEAM, companyId: 1, name: "" })
      )
    ).toContain("name must not be empty")
    expect(
      await refused((client) =>
        teams(client).update(OPPORTUNITY, TEAM, { companyId: 0, name: "A" })
      )
    ).toContain("companyId must be an integer >= 1")
    expect(
      await refused((client) => teams(client).members.add(OPPORTUNITY, TEAM, { professionalId: 0 }))
    ).toContain("professionalId must be an integer >= 1")
  })
})

describe("webhooks.create", () => {
  const valid: ProjectMarkWebhookCreateInput = {
    url: "https://example.com/hooks",
    resourceType: "contact",
    events: ["create"],
  }

  test.each([
    [{ url: "http://example.com/hooks" }, "url must be an HTTPS URL"],
    [{ url: "example.com/hooks" }, "url must be an HTTPS URL"],
    [{ resourceType: "task" }, "resourceType must be one of contact, opportunity"],
    [{ events: [] }, "events must name at least one event"],
    [{ events: ["create", "create"] }, "events must be distinct values among create, update"],
    [{ events: ["archive"] }, "events must be distinct values among create, update"],
    [{ secret: "" }, "secret must not be empty"],
  ])("refuses %o", async (change, message) => {
    const input = { ...valid, ...change } as ProjectMarkWebhookCreateInput

    expect(await refused((client) => client.webhooks.create(input))).toContain(message)
  })
})

describe("types", () => {
  test("a record that was read can be sent back with a change", async () => {
    const calls = recordFetch(() => json({ id: OPPORTUNITY }))
    const client = await connect()

    const opportunity = {
      id: OPPORTUNITY,
      title: "Clinic",
      contacts: [{ id: "contact", name: "Dana Reyes" }],
      customFields: [{ id: "field", value: null }],
      deletedAt: null,
    } as unknown as ProjectMarkOpportunity

    // The assignment is the test: it fails to compile if a record no longer fits its update.
    const input: ProjectMarkOpportunityUpdateInput = { ...opportunity, stageId: "next-stage" }
    await client.opportunities.update(opportunity.id, input)

    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      id: OPPORTUNITY,
      title: "Clinic",
      stageId: "next-stage",
      contacts: [{ id: "contact", name: "Dana Reyes" }],
    })
  })
})
