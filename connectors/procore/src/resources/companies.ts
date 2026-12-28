import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type { ProcoreClient, ProcoreCompany, ProcoreListCompaniesOptions } from "../types"
import { id } from "../validation"

export function createCompaniesResource(http: ProcoreHttp): ProcoreClient["companies"] {
  const resource: ProcoreClient["companies"] = {
    async list(options = {}) {
      const { companyId, signal, ...query } = options

      return http.page<ProcoreCompany>("rest/v1.0/companies", {
        query,
        signal,
        ...(companyId === undefined ? {} : { companyId: id(companyId, "companyId") }),
      })
    },

    listAll(options: ProcoreListCompaniesOptions = {}) {
      return listAll(resource.list, options)
    },
  }

  return resource
}
