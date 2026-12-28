import type { ProcoreClient } from "../src"

/**
 * One row per Procore operation the connector covers: the call, the request Procore's reference
 * documents for it, an answer, and what the call returns. Every call goes through company 7.
 */
export interface Endpoint {
  name: string
  call(procore: ProcoreClient): Promise<unknown>
  method: "GET" | "POST" | "PATCH" | "DELETE"
  /** Relative to https://api.procore.com/. */
  path: string
  /** In order, as sent. */
  query?: [string, string][]
  /** The `Procore-Company-Id` header; `null` for none. Defaults to the company, 7. */
  companyHeader?: string | null
  /** The JSON body. */
  body?: unknown
  status?: number
  /** Left out for the operations Procore answers without a body. */
  response?: unknown
  result: unknown
}

const project = {
  id: 11,
  name: "Tower A",
  project_stage: { id: 3, name: "Course of Construction" },
}
const stage = { id: 3, name: "Course of Construction", category: "course_of_construction" }
const role = { id: 21, role: "Project Manager", user_id: 42, name: "Ada Lovelace" }
const user = { id: 42, name: "Ada Lovelace", email_address: "ada@example.com" }
const job = { status: "queued", batch_id: "b-1" }
const hook = { id: "h1", namespace: "acme-sync", payload_version: "v4.0", status: "active" }
const trigger = {
  id: "t1",
  webhook_hook_id: "h1",
  resource_name: "Company Users",
  event_type: "update",
}
const webhookResource = {
  name: "Company Users",
  actions: ["create", "update", "delete"],
  scope: "company",
}
const webhooks = "rest/v2.0/companies/7/webhooks"

const company = (procore: ProcoreClient) => procore.company(7)

export const ENDPOINTS: Endpoint[] = [
  {
    name: "companies.list",
    call: (procore) =>
      procore.companies.list({ page: 2, per_page: 50, include_free_companies: true }),
    method: "GET",
    path: "rest/v1.0/companies",
    query: [
      ["page", "2"],
      ["per_page", "50"],
      ["include_free_companies", "true"],
    ],
    companyHeader: null,
    response: [{ id: 7, name: "Acme Builders" }],
    result: { items: [{ id: 7, name: "Acme Builders" }] },
  },
  {
    name: "companies.list as a service account",
    call: (procore) => procore.companies.list({ companyId: 7 }),
    method: "GET",
    path: "rest/v1.0/companies",
    response: [{ id: 7, name: "Acme Builders" }],
    result: { items: [{ id: 7, name: "Acme Builders" }] },
  },

  {
    name: "projects.list",
    call: (procore) =>
      company(procore).projects.list({
        view: "extended",
        sort: "-name",
        per_page: 300,
        filters: {
          by_status: "All",
          by_stage: [3, 4],
          id: [11, 12],
          custom_fields: { 5: [4, 3] },
          updated_at: "2026-01-01...2026-02-01",
        },
      }),
    method: "GET",
    path: "rest/v1.1/projects",
    query: [
      ["view", "extended"],
      ["sort", "-name"],
      ["per_page", "300"],
      ["filters[by_status]", "All"],
      ["filters[by_stage][]", "3"],
      ["filters[by_stage][]", "4"],
      ["filters[updated_at]", "2026-01-01...2026-02-01"],
      ["filters[id]", "11,12"],
      ["filters[custom_fields]", '{"5":[4,3]}'],
      ["company_id", "7"],
    ],
    response: [project],
    result: { items: [project] },
  },
  {
    name: "projects.listIds",
    call: (procore) => company(procore).projects.listIds({ filters: { is_demo: false } }),
    method: "GET",
    path: "rest/v1.1/projects",
    query: [
      ["filters[is_demo]", "false"],
      ["page", "1"],
      ["view", "ids"],
      ["company_id", "7"],
    ],
    response: [11, 12],
    result: [11, 12],
  },
  {
    name: "projects.get",
    call: (procore) => company(procore).projects.get(11, { view: "minimal" }),
    method: "GET",
    path: "rest/v1.0/projects/11",
    query: [
      ["company_id", "7"],
      ["view", "minimal"],
    ],
    response: project,
    result: project,
  },
  {
    name: "projects.create",
    call: (procore) =>
      company(procore).projects.create(
        { name: "Tower A", project_stage_id: 3 },
        { run_configurable_validations: true }
      ),
    method: "POST",
    path: "rest/v1.0/projects",
    query: [["run_configurable_validations", "true"]],
    body: { company_id: 7, project: { name: "Tower A", project_stage_id: 3 } },
    status: 201,
    response: project,
    result: project,
  },
  {
    name: "projects.update",
    call: (procore) =>
      company(procore).projects.update(11, { active: false, custom_field_5: "North" }),
    method: "PATCH",
    path: "rest/v1.0/projects/11",
    body: { company_id: 7, project: { active: false, custom_field_5: "North" } },
    response: project,
    result: project,
  },
  {
    name: "projects.sync",
    call: (procore) => company(procore).projects.sync([{ origin_id: "erp-1", name: "Tower A" }]),
    method: "PATCH",
    path: "rest/v1.0/projects/sync",
    body: { company_id: 7, updates: [{ origin_id: "erp-1", name: "Tower A" }] },
    response: { entities: [project], errors: [] },
    result: { entities: [project], errors: [] },
  },
  {
    name: "projects.filters",
    call: (procore) => company(procore).projects.filters(11, { tool: "commitments", tab: "main" }),
    method: "GET",
    path: "rest/v1.0/projects/11/filters",
    query: [
      ["tool", "commitments"],
      ["tab", "main"],
    ],
    response: { filters: [{ index: 0, key: "status" }], saved_filters: [] },
    result: { filters: [{ index: 0, key: "status" }], saved_filters: [] },
  },
  {
    name: "projects.filterValues",
    call: (procore) =>
      company(procore).projects.filterValues(11, "status", { tool: "change_orders", tab: "main" }),
    method: "GET",
    path: "rest/v1.0/projects/11/filters/status",
    query: [
      ["tool", "change_orders"],
      ["tab", "main"],
    ],
    response: [{ key: "approved", value: "Approved" }],
    result: [{ key: "approved", value: "Approved" }],
  },
  {
    name: "projects.createLogo",
    call: (procore) => company(procore).projects.createLogo(11, { upload_uuid: "U1" }),
    method: "POST",
    path: "rest/v1.0/projects/11/logo",
    body: { logo: { upload_uuid: "U1" } },
    status: 201,
    response: project,
    result: project,
  },
  {
    name: "projects.deleteLogo",
    call: (procore) => company(procore).projects.deleteLogo(11),
    method: "DELETE",
    path: "rest/v1.0/projects/11/logo",
    response: project,
    result: project,
  },

  {
    name: "projectStages.list",
    call: (procore) => company(procore).projectStages.list({ project_id: 11 }),
    method: "GET",
    path: "rest/v1.0/companies/7/project_stages",
    query: [["project_id", "11"]],
    response: [stage],
    result: { items: [stage] },
  },
  {
    name: "projectStages.get",
    call: (procore) => company(procore).projectStages.get(3),
    method: "GET",
    path: "rest/v1.0/companies/7/project_stages/3",
    response: stage,
    result: stage,
  },
  {
    name: "projectStages.create",
    call: (procore) =>
      company(procore).projectStages.create({ name: "Warranty", category: "post_construction" }),
    method: "POST",
    path: "rest/v1.0/companies/7/project_stages",
    body: { project_stage: { name: "Warranty", category: "post_construction" } },
    status: 201,
    response: stage,
    result: stage,
  },
  {
    name: "projectStages.update",
    call: (procore) => company(procore).projectStages.update(3, { is_bidding_stage: true }),
    method: "PATCH",
    path: "rest/v1.0/companies/7/project_stages/3",
    body: { project_stage: { is_bidding_stage: true } },
    response: stage,
    result: stage,
  },
  {
    name: "projectStages.delete",
    call: (procore) => company(procore).projectStages.delete(3),
    method: "DELETE",
    path: "rest/v1.0/companies/7/project_stages/3",
    result: undefined,
  },

  {
    name: "projectRoles.list",
    call: (procore) =>
      company(procore).projectRoles.list(11, {
        view: "extended",
        filters: { active: false, add_to_project_team: true },
      }),
    method: "GET",
    path: "rest/v1.0/project_roles",
    query: [
      ["view", "extended"],
      ["filters[active]", "false"],
      ["filters[add_to_project_team]", "true"],
      ["project_id", "11"],
    ],
    response: [role],
    result: { items: [role] },
  },
  {
    name: "projectRoles.create",
    call: (procore) =>
      company(procore).projectRoles.create(11, { role: "Project Manager", user_id: 42 }),
    method: "POST",
    path: "rest/v1.0/project_roles",
    body: { project_id: 11, project_role: { role: "Project Manager", user_id: 42 } },
    status: 201,
    response: role,
    result: role,
  },
  {
    name: "projectRoles.delete",
    call: (procore) => company(procore).projectRoles.delete(11, 21),
    method: "DELETE",
    path: "rest/v1.0/project_roles/21",
    query: [["project_id", "11"]],
    status: 204,
    result: undefined,
  },

  {
    name: "users.list",
    call: (procore) =>
      company(procore).users.list({
        view: "extended",
        sort: "email",
        filters: { search: "ada", vendor_id: [5, 6], trade_id: [8, 9] },
      }),
    method: "GET",
    path: "rest/v1.3/companies/7/users",
    query: [
      ["view", "extended"],
      ["sort", "email"],
      ["filters[search]", "ada"],
      ["filters[vendor_id]", "5,6"],
      ["filters[trade_id][]", "8"],
      ["filters[trade_id][]", "9"],
    ],
    response: [user],
    result: { items: [user] },
  },
  {
    name: "users.listIds",
    call: (procore) => company(procore).users.listIds({ per_page: 1000 }),
    method: "GET",
    path: "rest/v1.3/companies/7/users",
    query: [
      ["per_page", "1000"],
      ["page", "1"],
      ["view", "ids_only"],
    ],
    response: [42, 43],
    result: [42, 43],
  },
  {
    name: "users.get",
    call: (procore) => company(procore).users.get(42),
    method: "GET",
    path: "rest/v1.3/companies/7/users/42",
    response: user,
    result: user,
  },
  {
    name: "users.me",
    call: (procore) => company(procore).users.me(),
    method: "GET",
    path: "rest/v1.3/companies/7/me",
    response: user,
    result: user,
  },
  {
    name: "users.create",
    call: (procore) =>
      company(procore).users.create({ last_name: "Lovelace", email_address: "ada@example.com" }),
    method: "POST",
    path: "rest/v1.3/companies/7/users",
    body: { user: { last_name: "Lovelace", email_address: "ada@example.com" } },
    status: 201,
    response: user,
    result: user,
  },
  {
    name: "users.update",
    call: (procore) =>
      company(procore).users.update(
        42,
        { job_title: "Engineer" },
        { run_configurable_validations: true }
      ),
    method: "PATCH",
    path: "rest/v1.3/companies/7/users/42",
    query: [["run_configurable_validations", "true"]],
    body: { user: { job_title: "Engineer" } },
    response: user,
    result: user,
  },
  {
    name: "users.sync",
    call: (procore) =>
      company(procore).users.sync([{ origin_id: "hr-1", last_name: "Lovelace" }, { id: 0 }]),
    method: "PATCH",
    path: "rest/v1.3/companies/7/users/sync",
    body: { updates: [{ origin_id: "hr-1", last_name: "Lovelace" }, { id: 0 }] },
    response: {
      entities: [user],
      errors: [{ id: 0, errors: { id: ["Entity with this ID not found"] } }],
    },
    result: {
      entities: [user],
      errors: [{ id: 0, errors: { id: ["Entity with this ID not found"] } }],
    },
  },
  {
    name: "users.invite",
    call: (procore) => company(procore).users.invite(42),
    method: "PATCH",
    path: "rest/v1.3/companies/7/users/42/invite",
    status: 202,
    response: {},
    result: undefined,
  },
  {
    name: "users.bulkAdd",
    call: (procore) =>
      company(procore).users.bulkAdd([
        { user_id: 42, project_id: 11, permission_template_id: 2, project_role_ids: [5, 6] },
      ]),
    method: "POST",
    path: "rest/v2.0/companies/7/users/bulk_add",
    body: {
      users: [
        {
          user_id: "42",
          project_id: "11",
          permission_template_id: "2",
          project_role_ids: ["5", "6"],
        },
      ],
    },
    response: {
      data: [{ entities: [{ user_id: 42, projects: [{ project_id: 11, message: "Added" }] }] }],
    },
    result: {
      data: [{ entities: [{ user_id: 42, projects: [{ project_id: 11, message: "Added" }] }] }],
    },
  },
  {
    name: "users.bulkRemove",
    call: (procore) => company(procore).users.bulkRemove([{ user_id: 42, project_id: 11 }]),
    method: "POST",
    path: "rest/v2.0/companies/7/users/bulk_remove",
    body: { users: [{ user_id: "42", project_id: "11" }] },
    response: { data: [{ "42": { "11": "skipped_managed" } }] },
    result: { data: [{ "42": { "11": "skipped_managed" } }] },
  },
  {
    name: "users.bulkUpdateProjectDetails",
    call: (procore) =>
      company(procore).users.bulkUpdateProjectDetails([
        { user_id: 42, project_id: 11, project_role_ids: [5] },
      ]),
    method: "PATCH",
    path: "rest/v2.0/companies/7/users/bulk_update_project_details",
    body: { users: [{ user_id: "42", project_id: "11", project_role_ids: ["5"] }] },
    status: 202,
    response: { data: [job] },
    result: { data: [job] },
  },
  {
    name: "users.bulkRemoveProjectDetails",
    call: (procore) =>
      company(procore).users.bulkRemoveProjectDetails([
        { user_id: 42, project_id: 11, permission_template_id: 2 },
      ]),
    method: "PATCH",
    path: "rest/v2.0/companies/7/users/bulk_remove_project_details",
    body: { users: [{ user_id: "42", project_id: "11", permission_template_id: "2" }] },
    response: { data: [{ entities: [] }] },
    result: { data: [{ entities: [] }] },
  },
  {
    name: "users.bulkStatus",
    call: (procore) => company(procore).users.bulkStatus("b-1"),
    method: "GET",
    path: "rest/v2.0/companies/7/users/bulk/status/b-1",
    response: { data: { status: { bid: "b-1", is_complete: true, total: 3, pending: 0 } } },
    result: { bid: "b-1", is_complete: true, total: 3, pending: 0 },
  },

  {
    name: "webhooks.resources",
    call: (procore) =>
      company(procore).webhooks.resources({
        payload_version: "v4.0",
        include_project_resources: true,
        all: true,
      }),
    method: "GET",
    path: `${webhooks}/resources`,
    query: [
      ["payload_version", "v4.0"],
      ["include_project_resources", "true"],
      ["all", "true"],
    ],
    response: { data: [webhookResource] },
    result: { items: [webhookResource] },
  },
  {
    name: "webhooks.hooks.list",
    call: (procore) =>
      company(procore).webhooks.hooks.list({ namespace: "acme-sync", include_trigger_count: true }),
    method: "GET",
    path: `${webhooks}/hooks`,
    query: [
      ["namespace", "acme-sync"],
      ["include_trigger_count", "true"],
    ],
    response: { data: [hook] },
    result: { items: [hook] },
  },
  {
    name: "webhooks.hooks.get",
    call: (procore) => company(procore).webhooks.hooks.get("h1"),
    method: "GET",
    path: `${webhooks}/hooks/h1`,
    response: { data: hook },
    result: hook,
  },
  {
    name: "webhooks.hooks.create",
    call: (procore) =>
      company(procore).webhooks.hooks.create({
        payload_version: "v4.0",
        namespace: "acme-sync",
        destination_url: "https://app.test/api/webhooks/procore/events",
        destination_headers: { Authorization: "Bearer secret" },
      }),
    method: "POST",
    path: `${webhooks}/hooks`,
    body: {
      payload_version: "v4.0",
      namespace: "acme-sync",
      destination_url: "https://app.test/api/webhooks/procore/events",
      destination_headers: { Authorization: "Bearer secret" },
    },
    status: 201,
    response: { data: hook },
    result: hook,
  },
  {
    name: "webhooks.hooks.update",
    call: (procore) => company(procore).webhooks.hooks.update("h1", { status: "disabled" }),
    method: "PATCH",
    path: `${webhooks}/hooks/h1`,
    body: { status: "disabled" },
    response: { data: { ...hook, status: "disabled" } },
    result: { ...hook, status: "disabled" },
  },
  {
    name: "webhooks.hooks.delete",
    call: (procore) => company(procore).webhooks.hooks.delete("h1"),
    method: "DELETE",
    path: `${webhooks}/hooks/h1`,
    status: 204,
    result: undefined,
  },
  {
    name: "webhooks.triggers.list",
    call: (procore) => company(procore).webhooks.triggers.list("h1", { per_page: 100 }),
    method: "GET",
    path: `${webhooks}/hooks/h1/triggers`,
    query: [["per_page", "100"]],
    response: { data: [trigger] },
    result: { items: [trigger] },
  },
  {
    name: "webhooks.triggers.create",
    call: (procore) =>
      company(procore).webhooks.triggers.create("h1", {
        resource_name: "Company Users",
        event_type: "update",
      }),
    method: "POST",
    path: `${webhooks}/hooks/h1/triggers`,
    body: { resource_name: "Company Users", event_type: "update" },
    status: 201,
    response: { data: trigger },
    result: trigger,
  },
  {
    name: "webhooks.triggers.createMany",
    call: (procore) =>
      company(procore).webhooks.triggers.createMany("h1", [
        { resource_name: "Company Users", event_type: "update" },
        { resource_name: "Nothing", event_type: "update" },
      ]),
    method: "POST",
    path: `${webhooks}/hooks/h1/triggers/bulk`,
    body: [
      { resource_name: "Company Users", event_type: "update" },
      { resource_name: "Nothing", event_type: "update" },
    ],
    status: 207,
    response: {
      data: [
        trigger,
        { resource_name: "Nothing", event_type: "update", error: { code: "invalid" } },
      ],
    },
    result: [
      trigger,
      { resource_name: "Nothing", event_type: "update", error: { code: "invalid" } },
    ],
  },
  {
    name: "webhooks.triggers.delete",
    call: (procore) => company(procore).webhooks.triggers.delete("h1", "t1"),
    method: "DELETE",
    path: `${webhooks}/hooks/h1/triggers/t1`,
    status: 204,
    result: undefined,
  },
  {
    name: "webhooks.triggers.deleteMany",
    call: (procore) => company(procore).webhooks.triggers.deleteMany("h1", ["t1", "t2"]),
    method: "DELETE",
    path: `${webhooks}/hooks/h1/triggers/bulk`,
    body: ["t1", "t2"],
    response: { data: { succeeded: ["t1", "t2"] } },
    result: { succeeded: ["t1", "t2"] },
  },
  {
    name: "webhooks.deliveries.list",
    call: (procore) =>
      company(procore).webhooks.deliveries.list("h1", {
        filter: { status: "discarded", start: "2026-12-01", end: "2026-12-28" },
      }),
    method: "GET",
    path: `${webhooks}/hooks/h1/deliveries`,
    query: [
      ["filter[status]", "discarded"],
      ["filter[start]", "2026-12-01"],
      ["filter[end]", "2026-12-28"],
    ],
    response: { data: [{ id: "d1", status: "discarded" }] },
    result: { items: [{ id: "d1", status: "discarded" }] },
  },
  {
    name: "projectWebhooks.hooks.list",
    call: (procore) => company(procore).projectWebhooks(11).hooks.list({ namespace: "acme-sync" }),
    method: "GET",
    path: "rest/v2.0/companies/7/projects/11/webhooks/hooks",
    query: [["namespace", "acme-sync"]],
    response: { data: [hook] },
    result: { items: [hook] },
  },
  {
    name: "projectWebhooks.triggers.create",
    call: (procore) =>
      company(procore).projectWebhooks(11).triggers.create("h1", {
        resource_name: "RFIs",
        event_type: "create",
      }),
    method: "POST",
    path: "rest/v2.0/companies/7/projects/11/webhooks/hooks/h1/triggers",
    body: { resource_name: "RFIs", event_type: "create" },
    status: 201,
    response: { data: trigger },
    result: trigger,
  },
]
