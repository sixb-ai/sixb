import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type {
  ProcoreBulkRemoveUsersResult,
  ProcoreBulkUsersResponse,
  ProcoreBulkUsersResult,
  ProcoreBulkUsersStatus,
  ProcoreCompanyUser,
  ProcoreCompanyUserFilters,
  ProcoreCompanyUsersResource,
  ProcoreListCompanyUsersOptions,
  ProcorePageOptions,
  ProcoreProjectAssignment,
  ProcoreProjectMembership,
  ProcoreSyncCompanyUserInput,
} from "../types"
import { id, invalidResponse, isRecord, segment } from "../validation"
import { syncBatch, syncResult } from "./sync"

/**
 * The directory routes are v1.3, the latest. The bulk routes are v2.0, the only version with
 * project roles, project details and queued batches; v1.1 to v1.3 keep an older add and remove.
 */
export function createCompanyUsersResource(
  http: ProcoreHttp,
  companyId: number
): ProcoreCompanyUsersResource {
  const users = `rest/v1.3/companies/${companyId}/users`
  const bulk = `rest/v2.0/companies/${companyId}/users`

  function user(userId: number): string {
    return `${users}/${id(userId, "userId")}`
  }

  function bulkUsers<TResult>(
    method: "POST" | "PATCH",
    action: string,
    rows: (ProcoreProjectAssignment | ProcoreProjectMembership)[],
    signal: AbortSignal | undefined
  ): Promise<ProcoreBulkUsersResponse<TResult>> {
    return http.object(method, `${bulk}/${action}`, {
      body: { users: rows.map(bulkRow) },
      companyId,
      signal,
    })
  }

  const resource: ProcoreCompanyUsersResource = {
    async list(options = {}) {
      const { signal, ...query } = options

      return http.page<ProcoreCompanyUser>(users, {
        query: { ...query, filters: userFilters(query.filters) },
        companyId,
        signal,
      })
    },

    listAll(options: ProcoreListCompanyUsersOptions = {}) {
      return listAll(resource.list, options)
    },

    async listIds(options = {}) {
      const { signal, ...query } = options

      const listIds = (paging: ProcorePageOptions) =>
        http.page<number>(users, {
          query: {
            ...query,
            filters: userFilters(query.filters),
            page: paging.page,
            view: "ids_only",
          },
          companyId,
          signal,
        })

      return Array.fromAsync(listAll(listIds, { page: options.page }))
    },

    async get(userId, options = {}) {
      return http.object<ProcoreCompanyUser>("GET", user(userId), {
        companyId,
        signal: options.signal,
      })
    },

    async me(options = {}) {
      return http.object<ProcoreCompanyUser>("GET", `rest/v1.3/companies/${companyId}/me`, {
        companyId,
        signal: options.signal,
      })
    },

    async create(input, options = {}) {
      const { signal, ...query } = options

      return http.object<ProcoreCompanyUser>("POST", users, {
        query,
        body: userBody(input),
        companyId,
        signal,
      })
    },

    async update(userId, input, options = {}) {
      const { signal, ...query } = options

      return http.object<ProcoreCompanyUser>("PATCH", user(userId), {
        query,
        body: userBody(input),
        companyId,
        signal,
      })
    },

    async sync(updates, options = {}) {
      const body = await http.object("PATCH", `${users}/sync`, {
        body: { updates: syncBatch(updates) },
        companyId,
        signal: options.signal,
      })

      return syncResult<ProcoreCompanyUser, ProcoreSyncCompanyUserInput>(body, "PATCH users/sync")
    },

    async invite(userId, options = {}) {
      return http.empty("PATCH", `${user(userId)}/invite`, { companyId, signal: options.signal })
    },

    async bulkAdd(assignments, options = {}) {
      return bulkUsers<ProcoreBulkUsersResult>("POST", "bulk_add", assignments, options.signal)
    },

    async bulkRemove(memberships, options = {}) {
      return bulkUsers<ProcoreBulkRemoveUsersResult>(
        "POST",
        "bulk_remove",
        memberships,
        options.signal
      )
    },

    async bulkUpdateProjectDetails(assignments, options = {}) {
      return bulkUsers<ProcoreBulkUsersResult>(
        "PATCH",
        "bulk_update_project_details",
        assignments,
        options.signal
      )
    },

    async bulkRemoveProjectDetails(assignments, options = {}) {
      return bulkUsers<ProcoreBulkUsersResult>(
        "PATCH",
        "bulk_remove_project_details",
        assignments,
        options.signal
      )
    },

    async bulkStatus(batchId, options = {}) {
      const path = `${bulk}/bulk/status/${segment(batchId, "batchId")}`
      const body = await http.object("GET", path, { companyId, signal: options.signal })

      const status = isRecord(body.data) ? body.data.status : undefined
      if (!isRecord(status)) throw invalidResponse(`GET ${path}`, "expected data.status")

      return status as ProcoreBulkUsersStatus
    },
  }

  return resource
}

/**
 * The user goes in `user` as JSON. An avatar can only be sent as a file, so a payload with one
 * goes as `multipart/form-data`, each field as `user[<field>]`.
 */
function userBody(input: object): object | FormData {
  if (!("avatar" in input) || input.avatar === undefined) return { user: input }

  const form = new FormData()

  for (const [field, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue

    if (value instanceof Blob) form.append(`user[${field}]`, value)
    else form.append(`user[${field}]`, String(value))
  }

  return form
}

/** Procore's reference sends `vendor_id` comma-joined, as `filters[vendor_id]=1,2`. */
function userFilters(filters: ProcoreCompanyUserFilters | undefined): object | undefined {
  return filters && { ...filters, vendor_id: filters.vendor_id?.join(",") }
}

/** The bulk routes of v2.0 take every id as a string. */
function bulkRow(
  row: ProcoreProjectAssignment | ProcoreProjectMembership
): Record<string, unknown> {
  const ids = (value: number, label: string) => String(id(value, label))

  return {
    user_id: ids(row.user_id, "user_id"),
    project_id: ids(row.project_id, "project_id"),
    ...("permission_template_id" in row && row.permission_template_id !== undefined
      ? { permission_template_id: ids(row.permission_template_id, "permission_template_id") }
      : {}),
    ...("project_role_ids" in row && row.project_role_ids !== undefined
      ? { project_role_ids: row.project_role_ids.map((role) => ids(role, "project_role_ids")) }
      : {}),
  }
}
