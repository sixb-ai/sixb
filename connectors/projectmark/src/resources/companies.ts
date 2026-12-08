import type { ProjectMarkHttp } from "../http"
import type { ProjectMarkCompaniesResource, ProjectMarkCompany } from "../types"
import { nonEmpty, recordId } from "../validation"
import { createAddressesResource } from "./addresses"
import { listMethods } from "./listing"

const PATH = "crm/companies-involved"
const ID = "company id"

export function createCompaniesResource(http: ProjectMarkHttp): ProjectMarkCompaniesResource {
  const company = (id: string) => `${PATH}/${recordId(id, ID)}`

  return {
    ...listMethods<ProjectMarkCompany>(http, PATH),

    async get(id) {
      return http.record("GET", company(id))
    },

    async create(input) {
      if (input.id !== undefined) recordId(input.id, ID)

      return http.record("POST", PATH, {
        body: { ...input, name: nonEmpty(input.name, "name") },
      })
    },

    async update(id, input) {
      return http.record("PUT", company(id), { body: { ...input, id } })
    },

    async delete(id) {
      await http.send("DELETE", company(id))
    },

    async customFields() {
      return http.records("GET", `${PATH}/custom-fields/all`)
    },

    addresses: createAddressesResource(http, PATH, ID),
  }
}
