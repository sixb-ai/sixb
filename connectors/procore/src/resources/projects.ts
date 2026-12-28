import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type {
  ProcoreListProjectsOptions,
  ProcorePageOptions,
  ProcoreProject,
  ProcoreProjectFilterList,
  ProcoreProjectFilters,
  ProcoreProjectFilterValue,
  ProcoreProjectsResource,
  ProcoreSyncProjectInput,
} from "../types"
import { id, segment } from "../validation"
import { syncBatch, syncResult } from "./sync"

/**
 * Projects are not under `companies/{id}`: the company goes in `company_id` as well as in the
 * header. Lists are v1.1, every other route v1.0, the latest of each.
 */
export function createProjectsResource(
  http: ProcoreHttp,
  companyId: number
): ProcoreProjectsResource {
  const company_id = companyId

  function project(projectId: number): string {
    return `rest/v1.0/projects/${id(projectId, "projectId")}`
  }

  const resource: ProcoreProjectsResource = {
    async list(options = {}) {
      const { signal, ...query } = options

      return http.page<ProcoreProject>("rest/v1.1/projects", {
        query: { ...query, filters: projectFilters(query.filters), company_id },
        companyId,
        signal,
      })
    },

    listAll(options: ProcoreListProjectsOptions = {}) {
      return listAll(resource.list, options)
    },

    async listIds(options = {}) {
      const { signal, page, ...query } = options

      // The ids view answers up to 200,000 a page, whatever `per_page` says.
      const listIds = (paging: ProcorePageOptions) =>
        http.page<number>("rest/v1.1/projects", {
          query: {
            ...query,
            filters: projectFilters(query.filters),
            page: paging.page,
            view: "ids",
            company_id,
          },
          companyId,
          signal,
        })

      return Array.fromAsync(listAll(listIds, { page }))
    },

    async get(projectId, options = {}) {
      const { signal, view } = options

      return http.object<ProcoreProject>("GET", project(projectId), {
        query: { company_id, view },
        companyId,
        signal,
      })
    },

    async create(input, options = {}) {
      const { signal, ...query } = options

      return http.object<ProcoreProject>("POST", "rest/v1.0/projects", {
        query,
        body: { company_id, project: input },
        companyId,
        signal,
      })
    },

    async update(projectId, input, options = {}) {
      const { signal, ...query } = options

      return http.object<ProcoreProject>("PATCH", project(projectId), {
        query,
        body: { company_id, project: input },
        companyId,
        signal,
      })
    },

    async sync(updates, options = {}) {
      const { signal, ...query } = options

      const body = await http.object("PATCH", "rest/v1.0/projects/sync", {
        query,
        body: { company_id, updates: syncBatch(updates) },
        companyId,
        signal,
      })

      return syncResult<ProcoreProject, ProcoreSyncProjectInput>(body, "PATCH projects/sync")
    },

    async filters(projectId, options) {
      const { signal, tool, tab } = options

      return http.object<ProcoreProjectFilterList>("GET", `${project(projectId)}/filters`, {
        query: { tool, tab },
        companyId,
        signal,
      })
    },

    async filterValues(projectId, filterName, options) {
      const { signal, tool, tab } = options
      const path = `${project(projectId)}/filters/${segment(filterName, "filterName")}`

      return http.array<ProcoreProjectFilterValue>("GET", path, {
        query: { tool, tab },
        companyId,
        signal,
      })
    },

    async createLogo(projectId, input, options = {}) {
      return http.object<ProcoreProject>("POST", `${project(projectId)}/logo`, {
        body: { logo: input },
        companyId,
        signal: options.signal,
      })
    },

    async deleteLogo(projectId, options = {}) {
      return http.object<ProcoreProject>("DELETE", `${project(projectId)}/logo`, {
        companyId,
        signal: options.signal,
      })
    },
  }

  return resource
}

/**
 * Procore's reference gives two filters a form of their own: `id` comma-joined, as
 * `filters[id]=1,2`, and `custom_fields` as a JSON object. The others go as nested parameters.
 */
function projectFilters(filters: ProcoreProjectFilters | undefined): object | undefined {
  if (!filters) return undefined

  const { id, custom_fields, ...others } = filters

  return {
    ...others,
    id: id?.join(","),
    custom_fields: custom_fields && JSON.stringify(custom_fields),
  }
}
