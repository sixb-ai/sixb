import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type {
  ProcoreListProjectRolesOptions,
  ProcoreProjectRole,
  ProcoreProjectRolesResource,
} from "../types"
import { id } from "../validation"

/** Project roles take their project in `project_id`, never in the path. */
export function createProjectRolesResource(
  http: ProcoreHttp,
  companyId: number
): ProcoreProjectRolesResource {
  const resource: ProcoreProjectRolesResource = {
    async list(projectId, options = {}) {
      const { signal, ...query } = options

      return http.page<ProcoreProjectRole>("rest/v1.0/project_roles", {
        query: { ...query, project_id: id(projectId, "projectId") },
        companyId,
        signal,
      })
    },

    listAll(projectId, options: ProcoreListProjectRolesOptions = {}) {
      return listAll((page) => resource.list(projectId, page), options)
    },

    async create(projectId, input, options = {}) {
      return http.object<ProcoreProjectRole>("POST", "rest/v1.0/project_roles", {
        body: { project_id: id(projectId, "projectId"), project_role: input },
        companyId,
        signal: options.signal,
      })
    },

    async delete(projectId, roleId, options = {}) {
      return http.empty("DELETE", `rest/v1.0/project_roles/${id(roleId, "roleId")}`, {
        query: { project_id: id(projectId, "projectId") },
        companyId,
        signal: options.signal,
      })
    },
  }

  return resource
}
