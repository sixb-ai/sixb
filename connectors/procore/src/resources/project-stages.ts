import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type {
  ProcoreListProjectStagesOptions,
  ProcoreProjectStage,
  ProcoreProjectStagesResource,
} from "../types"
import { id } from "../validation"

export function createProjectStagesResource(
  http: ProcoreHttp,
  companyId: number
): ProcoreProjectStagesResource {
  const stages = `rest/v1.0/companies/${companyId}/project_stages`

  function stage(stageId: number): string {
    return `${stages}/${id(stageId, "stageId")}`
  }

  const resource: ProcoreProjectStagesResource = {
    async list(options = {}) {
      const { signal, language, ...query } = options

      return http.page<ProcoreProjectStage>(stages, {
        query,
        companyId,
        signal,
        ...(language === undefined ? {} : { headers: { "Accept-Language": language } }),
      })
    },

    listAll(options: ProcoreListProjectStagesOptions = {}) {
      return listAll(resource.list, options)
    },

    async get(stageId, options = {}) {
      return http.object<ProcoreProjectStage>("GET", stage(stageId), {
        companyId,
        signal: options.signal,
      })
    },

    async create(input, options = {}) {
      return http.object<ProcoreProjectStage>("POST", stages, {
        body: { project_stage: input },
        companyId,
        signal: options.signal,
      })
    },

    async update(stageId, input, options = {}) {
      return http.object<ProcoreProjectStage>("PATCH", stage(stageId), {
        body: { project_stage: input },
        companyId,
        signal: options.signal,
      })
    },

    async delete(stageId, options = {}) {
      return http.empty("DELETE", stage(stageId), { companyId, signal: options.signal })
    },
  }

  return resource
}
