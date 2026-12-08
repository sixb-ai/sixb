import type {
  ProjectMarkClient,
  ProjectMarkCompanyProjectsResource,
  ProjectMarkOpportunitiesResource,
} from "../src"

/**
 * One row per ProjectMark operation the connector covers: the call, the request ProjectMark
 * documents for it, a response, and what the call returns.
 */
export interface Endpoint {
  name: string
  call(client: ProjectMarkClient): Promise<unknown>
  method: "GET" | "POST" | "PUT" | "DELETE"
  /** Relative to https://app.projectmark.com/api/v2/. */
  path: string
  query?: Record<string, string>
  body?: unknown
  response: unknown
  /** Left out for the removals, which resolve with nothing whatever ProjectMark answers. */
  result?: unknown
}

const OPPORTUNITY = "497f6eca-6276-4993-bfeb-53cbbbba6f08"
const PROJECT = "0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5"
const COMPANY = "b2c3d4e5-6789-41bc-9ef1-234567890bcd"
const CONTACT = "a1b2c3d4-5678-40ab-8def-1234567890ab"
const TEAM = "e5f6a7b8-9012-4456-b89a-bcdef0123456"
const MEMBER = "c7d8e9f0-1234-4678-9abc-def012345678"
const WEBHOOK = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
const STAGE = "8b3d9c5a-1234-4678-9abc-def012345678"
const PROFESSIONAL = 1086

const opportunity = { id: OPPORTUNITY, title: "Riverside Clinic", stage: { id: STAGE } }
const project = { id: PROJECT, title: "Riverside Clinic" }
const company = { id: COMPANY, name: "Hartwell Builders" }
const contact = { id: CONTACT, name: "Dana Reyes" }
const professional = { id: PROFESSIONAL, name: "Sam Okafor" }
const address = { id: "5f0c8a52-7d0e-4c58-9a57-1f2e3d4c5b6a", primary: true, city: "Tulsa" }
const customField = { id: "0d9e8f7a-6b5c-4d3e-a2f1-0a9b8c7d6e5f", name: "Market", type: "select" }
const team = { id: TEAM, companyId: 1001, opportunityId: OPPORTUNITY, name: "Pursuit" }
const member = { id: MEMBER, workforceTeamId: TEAM, professionalId: PROFESSIONAL }
const deleted = { status: "Deleted" }

const webhook = {
  id: WEBHOOK,
  url: "https://example.com/hooks/projectmark",
  resourceType: "opportunity",
  events: ["create", "update"],
  hasSecret: true,
}

/** The routes an opportunity and a project have in common, under their own path. */
function recordEndpoints(
  name: "opportunities" | "companyProjects",
  path: string,
  id: string,
  resource: (
    client: ProjectMarkClient
  ) => ProjectMarkOpportunitiesResource | ProjectMarkCompanyProjectsResource
): Endpoint[] {
  const record = `${path}/${id}`

  return [
    {
      name: `${name}.assignIdentifier`,
      call: (client) => resource(client).assignIdentifier(id),
      method: "POST",
      path: `${record}/identifier/assign`,
      response: { as: "ProjectMark answers" },
      result: { as: "ProjectMark answers" },
    },
    {
      name: `${name}.customFields`,
      call: (client) => resource(client).customFields(),
      method: "GET",
      path: `${path}/custom-fields/all`,
      response: [customField],
      result: [customField],
    },

    {
      name: `${name}.addresses.list`,
      call: (client) => resource(client).addresses.list(id),
      method: "GET",
      path: `${record}/addresses`,
      response: [address],
      result: [address],
    },
    {
      name: `${name}.addresses.replace`,
      call: (client) => resource(client).addresses.replace(id, [address]),
      method: "PUT",
      path: `${record}/addresses`,
      body: [address],
      response: [address],
      result: [address],
    },

    {
      name: `${name}.contacts.update`,
      call: (client) => resource(client).contacts.update(id, CONTACT, { role: "Owner" }),
      method: "PUT",
      path: `${record}/contacts/${CONTACT}`,
      body: { role: "Owner" },
      response: { ...contact, role: "Owner" },
      result: { ...contact, role: "Owner" },
    },
    {
      name: `${name}.contacts.remove`,
      call: (client) => resource(client).contacts.remove(id, CONTACT),
      method: "DELETE",
      path: `${record}/contacts/${CONTACT}`,
      response: { ...contact, role: "Owner" },
    },

    {
      name: `${name}.companies.add`,
      call: (client) =>
        resource(client).companies.add(id, COMPANY, { opportunityRole: "Architect" }),
      method: "POST",
      path: `${record}/companies-involved/${COMPANY}`,
      body: { opportunityRole: "Architect" },
      response: { ...company, opportunityRole: "Architect" },
      result: { ...company, opportunityRole: "Architect" },
    },
    {
      name: `${name}.companies.update`,
      call: (client) =>
        resource(client).companies.update(id, COMPANY, { opportunityRole: "General Contractor" }),
      method: "PUT",
      path: `${record}/companies-involved/${COMPANY}`,
      body: { opportunityRole: "General Contractor" },
      response: { ...company, opportunityRole: "General Contractor" },
      result: { ...company, opportunityRole: "General Contractor" },
    },
    {
      name: `${name}.companies.remove`,
      call: (client) => resource(client).companies.remove(id, COMPANY),
      method: "DELETE",
      path: `${record}/companies-involved/${COMPANY}`,
      response: deleted,
    },

    {
      name: `${name}.workforceTeams.list`,
      call: (client) => resource(client).workforceTeams.list(id),
      method: "GET",
      path: `${record}/workforces`,
      response: [team],
      result: [team],
    },
    {
      name: `${name}.workforceTeams.get`,
      call: (client) => resource(client).workforceTeams.get(id, TEAM),
      method: "GET",
      path: `${record}/workforces/${TEAM}`,
      response: team,
      result: team,
    },
    {
      name: `${name}.workforceTeams.create`,
      call: (client) =>
        resource(client).workforceTeams.create(id, { id: TEAM, companyId: 1001, name: "Pursuit" }),
      method: "POST",
      path: `${record}/workforces`,
      body: { id: TEAM, companyId: 1001, opportunityId: id, name: "Pursuit" },
      response: team,
      result: team,
    },
    {
      name: `${name}.workforceTeams.update`,
      call: (client) =>
        resource(client).workforceTeams.update(id, TEAM, { companyId: 1001, name: "Estimating" }),
      method: "PUT",
      path: `${record}/workforces/${TEAM}`,
      body: { id: TEAM, companyId: 1001, opportunityId: id, name: "Estimating" },
      response: { ...team, name: "Estimating" },
      result: { ...team, name: "Estimating" },
    },
    {
      name: `${name}.workforceTeams.delete`,
      call: (client) => resource(client).workforceTeams.delete(id, TEAM),
      method: "DELETE",
      path: `${record}/workforces/${TEAM}`,
      response: deleted,
    },

    {
      name: `${name}.workforceTeams.members.add`,
      call: (client) =>
        resource(client).workforceTeams.members.add(id, TEAM, { professionalId: PROFESSIONAL }),
      method: "POST",
      path: `${record}/workforces/${TEAM}/member`,
      body: { professionalId: PROFESSIONAL },
      response: [member],
      result: [member],
    },
    {
      name: `${name}.workforceTeams.members.update`,
      call: (client) =>
        resource(client).workforceTeams.members.update(id, TEAM, MEMBER, {
          customFields: [{ id: customField.id, value: "Lead" }],
        }),
      method: "PUT",
      path: `${record}/workforces/${TEAM}/member/${MEMBER}`,
      body: { customFields: [{ id: customField.id, value: "Lead" }] },
      response: [member],
      result: [member],
    },
    {
      name: `${name}.workforceTeams.members.remove`,
      call: (client) => resource(client).workforceTeams.members.remove(id, TEAM, MEMBER),
      method: "DELETE",
      path: `${record}/workforces/${TEAM}/member/${MEMBER}`,
      response: [[member]],
    },
  ]
}

export const ENDPOINTS: Endpoint[] = [
  {
    name: "opportunities.list",
    call: (client) =>
      client.opportunities.list({
        page: 2,
        amount: 50,
        updatedAt: new Date("2026-12-01T08:00:00Z"),
        createdAt: "2026-01-01",
      }),
    method: "GET",
    path: "crm/opportunities",
    query: {
      page: "2",
      amount: "50",
      updatedAt: "2026-12-01T08:00:00.000Z",
      createdAt: "2026-01-01",
    },
    response: [opportunity],
    result: [opportunity],
  },
  {
    name: "opportunities.get",
    call: (client) => client.opportunities.get(OPPORTUNITY),
    method: "GET",
    path: `crm/opportunities/${OPPORTUNITY}`,
    response: opportunity,
    result: opportunity,
  },
  {
    name: "opportunities.create",
    call: (client) =>
      client.opportunities.create({
        id: OPPORTUNITY,
        title: "Riverside Clinic",
        stageId: STAGE,
        customFields: [{ id: customField.id, value: "Healthcare" }],
        companiesInvolved: [{ id: COMPANY }],
      }),
    method: "POST",
    path: "crm/opportunities",
    body: {
      id: OPPORTUNITY,
      title: "Riverside Clinic",
      stageId: STAGE,
      customFields: [{ id: customField.id, value: "Healthcare" }],
      companiesInvolved: [{ id: COMPANY }],
    },
    response: opportunity,
    result: opportunity,
  },
  {
    name: "opportunities.update",
    call: (client) =>
      client.opportunities.update(OPPORTUNITY, { title: "Riverside Clinic", stageId: STAGE }),
    method: "PUT",
    path: `crm/opportunities/${OPPORTUNITY}`,
    body: { id: OPPORTUNITY, title: "Riverside Clinic", stageId: STAGE },
    response: opportunity,
    result: opportunity,
  },
  {
    name: "opportunities.delete",
    call: (client) => client.opportunities.delete(OPPORTUNITY),
    method: "DELETE",
    path: `crm/opportunities/${OPPORTUNITY}`,
    response: deleted,
  },
  {
    name: "opportunities.contacts.add",
    call: (client) => client.opportunities.contacts.add(OPPORTUNITY, CONTACT, { role: "Owner" }),
    method: "POST",
    path: `crm/opportunities/${OPPORTUNITY}/contacts/${CONTACT}`,
    body: { role: "Owner" },
    response: { ...contact, role: "Owner" },
    result: { ...contact, role: "Owner" },
  },
  ...recordEndpoints(
    "opportunities",
    "crm/opportunities",
    OPPORTUNITY,
    (client) => client.opportunities
  ),

  {
    name: "opportunityStages.list",
    call: (client) => client.opportunityStages.list(),
    method: "GET",
    path: "crm/stages/opportunity",
    response: [{ id: STAGE, name: "Bidding", winProbability: 40, position: 5 }],
    result: [{ id: STAGE, name: "Bidding", winProbability: 40, position: 5 }],
  },

  {
    name: "companyProjects.list",
    call: (client) => client.companyProjects.list({ amount: 500 }),
    method: "GET",
    path: "crm/company-projects",
    query: { amount: "500" },
    response: [project],
    result: [project],
  },
  {
    name: "companyProjects.get",
    call: (client) => client.companyProjects.get(PROJECT),
    method: "GET",
    path: `crm/company-projects/${PROJECT}`,
    response: project,
    result: project,
  },
  {
    name: "companyProjects.create",
    call: (client) =>
      client.companyProjects.create({
        id: PROJECT,
        title: "Riverside Clinic",
        projectOwners: [PROFESSIONAL],
      }),
    method: "POST",
    path: "crm/company-projects",
    body: { id: PROJECT, title: "Riverside Clinic", projectOwners: [PROFESSIONAL] },
    response: project,
    result: project,
  },
  {
    name: "companyProjects.update",
    call: (client) => client.companyProjects.update(PROJECT, { title: "Riverside Clinic II" }),
    method: "PUT",
    path: `crm/company-projects/${PROJECT}`,
    body: { id: PROJECT, title: "Riverside Clinic II" },
    response: { ...project, title: "Riverside Clinic II" },
    result: { ...project, title: "Riverside Clinic II" },
  },
  {
    name: "companyProjects.delete",
    call: (client) => client.companyProjects.delete(PROJECT),
    method: "DELETE",
    path: `crm/company-projects/${PROJECT}`,
    response: deleted,
  },
  {
    name: "companyProjects.contacts.add, without a role",
    call: (client) => client.companyProjects.contacts.add(PROJECT, CONTACT),
    method: "POST",
    path: `crm/company-projects/${PROJECT}/contacts/${CONTACT}`,
    body: {},
    response: { ...contact, role: null },
    result: { ...contact, role: null },
  },
  ...recordEndpoints(
    "companyProjects",
    "crm/company-projects",
    PROJECT,
    (client) => client.companyProjects
  ),

  {
    name: "companies.list",
    call: (client) => client.companies.list(),
    method: "GET",
    path: "crm/companies-involved",
    response: [company],
    result: [company],
  },
  {
    name: "companies.get",
    call: (client) => client.companies.get(COMPANY),
    method: "GET",
    path: `crm/companies-involved/${COMPANY}`,
    response: company,
    result: company,
  },
  {
    name: "companies.create",
    call: (client) =>
      client.companies.create({
        id: COMPANY,
        name: "Hartwell Builders",
        companyWebsite: "https://hartwell.example",
      }),
    method: "POST",
    path: "crm/companies-involved",
    body: { id: COMPANY, name: "Hartwell Builders", companyWebsite: "https://hartwell.example" },
    response: company,
    result: company,
  },
  {
    name: "companies.update",
    call: (client) => client.companies.update(COMPANY, { name: "Hartwell Group" }),
    method: "PUT",
    path: `crm/companies-involved/${COMPANY}`,
    body: { id: COMPANY, name: "Hartwell Group" },
    response: { ...company, name: "Hartwell Group" },
    result: { ...company, name: "Hartwell Group" },
  },
  {
    name: "companies.delete",
    call: (client) => client.companies.delete(COMPANY),
    method: "DELETE",
    path: `crm/companies-involved/${COMPANY}`,
    response: "success",
  },
  {
    name: "companies.customFields",
    call: (client) => client.companies.customFields(),
    method: "GET",
    path: "crm/companies-involved/custom-fields/all",
    response: [customField],
    result: [customField],
  },
  {
    name: "companies.addresses.list",
    call: (client) => client.companies.addresses.list(COMPANY),
    method: "GET",
    path: `crm/companies-involved/${COMPANY}/addresses`,
    response: [address],
    result: [address],
  },
  {
    name: "companies.addresses.replace",
    call: (client) => client.companies.addresses.replace(COMPANY, [address]),
    method: "PUT",
    path: `crm/companies-involved/${COMPANY}/addresses`,
    body: [address],
    response: [address],
    result: [address],
  },

  {
    name: "contacts.list",
    call: (client) => client.contacts.list({ page: 1 }),
    method: "GET",
    path: "crm/contacts",
    query: { page: "1" },
    response: [contact],
    result: [contact],
  },
  {
    name: "contacts.get",
    call: (client) => client.contacts.get(CONTACT),
    method: "GET",
    path: `crm/contacts/${CONTACT}`,
    response: contact,
    result: contact,
  },
  {
    name: "contacts.create",
    call: (client) =>
      client.contacts.create({
        id: CONTACT,
        name: "Dana Reyes",
        email: "dana@hartwell.example",
        companyInvolved: { id: COMPANY },
      }),
    method: "POST",
    path: "crm/contacts",
    body: {
      id: CONTACT,
      name: "Dana Reyes",
      email: "dana@hartwell.example",
      companyInvolved: { id: COMPANY },
    },
    response: contact,
    result: contact,
  },
  {
    name: "contacts.update",
    call: (client) => client.contacts.update(CONTACT, { group: ["Owner's rep"] }),
    method: "PUT",
    path: `crm/contacts/${CONTACT}`,
    body: { id: CONTACT, group: ["Owner's rep"] },
    response: contact,
    result: contact,
  },
  {
    name: "contacts.delete",
    call: (client) => client.contacts.delete(CONTACT),
    method: "DELETE",
    path: `crm/contacts/${CONTACT}`,
    response: "success",
  },
  {
    name: "contacts.customFields",
    call: (client) => client.contacts.customFields(),
    method: "GET",
    path: "crm/contacts/custom-fields/all",
    response: [customField],
    result: [customField],
  },
  {
    name: "contacts.setCompany",
    call: (client) => client.contacts.setCompany(CONTACT, COMPANY),
    method: "PUT",
    path: `crm/contacts/${CONTACT}/company-involved/${COMPANY}`,
    response: { ...contact, companyInvolved: company },
    result: { ...contact, companyInvolved: company },
  },
  {
    name: "contacts.removeCompany",
    call: (client) => client.contacts.removeCompany(CONTACT, COMPANY),
    method: "DELETE",
    path: `crm/contacts/${CONTACT}/company-involved/${COMPANY}`,
    response: contact,
  },
  {
    name: "contacts.addresses.list",
    call: (client) => client.contacts.addresses.list(CONTACT),
    method: "GET",
    path: `crm/contacts/${CONTACT}/addresses`,
    response: [address],
    result: [address],
  },
  {
    name: "contacts.addresses.replace",
    call: (client) => client.contacts.addresses.replace(CONTACT, [address]),
    method: "PUT",
    path: `crm/contacts/${CONTACT}/addresses`,
    body: [address],
    response: [address],
    result: [address],
  },

  {
    name: "professionals.list",
    call: (client) => client.professionals.list({ amount: 100, includeInactive: true }),
    method: "GET",
    path: "portfolio/professionals",
    query: { amount: "100", includeInactive: "true" },
    response: [professional],
    result: [professional],
  },
  {
    name: "professionals.get",
    call: (client) => client.professionals.get(PROFESSIONAL),
    method: "GET",
    path: `portfolio/professionals/${PROFESSIONAL}`,
    response: professional,
    result: professional,
  },
  {
    name: "professionals.create",
    call: (client) => client.professionals.create({ name: "Sam Okafor", role: "Superintendent" }),
    method: "POST",
    path: "portfolio/professionals",
    body: { name: "Sam Okafor", role: "Superintendent" },
    response: professional,
    result: professional,
  },
  {
    name: "professionals.update",
    call: (client) => client.professionals.update(PROFESSIONAL, { role: "Project Manager" }),
    method: "PUT",
    path: `portfolio/professionals/${PROFESSIONAL}`,
    body: { id: PROFESSIONAL, role: "Project Manager" },
    response: professional,
    result: professional,
  },
  {
    name: "professionals.delete",
    call: (client) => client.professionals.delete(PROFESSIONAL),
    method: "DELETE",
    path: `portfolio/professionals/${PROFESSIONAL}`,
    response: deleted,
  },
  {
    name: "professionals.customFields",
    call: (client) => client.professionals.customFields(),
    method: "GET",
    path: "portfolio/professionals/custom-fields/all",
    response: [customField],
    result: [customField],
  },

  {
    name: "webhooks.list",
    call: (client) => client.webhooks.list(),
    method: "GET",
    path: "crm/webhooks",
    response: [webhook],
    result: [webhook],
  },
  {
    name: "webhooks.create",
    call: (client) =>
      client.webhooks.create({
        url: "https://example.com/hooks/projectmark",
        resourceType: "opportunity",
        events: ["create", "update"],
        secret: "signing-secret",
      }),
    method: "POST",
    path: "crm/webhooks",
    body: {
      url: "https://example.com/hooks/projectmark",
      resourceType: "opportunity",
      events: ["create", "update"],
      secret: "signing-secret",
    },
    response: webhook,
    result: webhook,
  },
  {
    name: "webhooks.delete",
    call: (client) => client.webhooks.delete(WEBHOOK),
    method: "DELETE",
    path: `crm/webhooks/${WEBHOOK}`,
    response: deleted,
  },
]
