import type { ProjectMarkHttp } from "../http"
import type { ProjectMarkContact, ProjectMarkContactsResource } from "../types"
import { nonEmpty, recordId } from "../validation"
import { createAddressesResource } from "./addresses"
import { listMethods } from "./listing"

const PATH = "crm/contacts"
const ID = "contact id"

export function createContactsResource(http: ProjectMarkHttp): ProjectMarkContactsResource {
  const contact = (id: string) => `${PATH}/${recordId(id, ID)}`

  const company = (id: string, companyId: string) =>
    `${contact(id)}/company-involved/${recordId(companyId, "company id")}`

  return {
    ...listMethods<ProjectMarkContact>(http, PATH),

    async get(id) {
      return http.record("GET", contact(id))
    },

    async create(input) {
      return http.record("POST", PATH, {
        body: { ...input, id: recordId(input.id, ID), name: nonEmpty(input.name, "name") },
      })
    },

    async update(id, input) {
      return http.record("PUT", contact(id), { body: { ...input, id } })
    },

    async delete(id) {
      await http.send("DELETE", contact(id))
    },

    async customFields() {
      return http.records("GET", `${PATH}/custom-fields/all`)
    },

    async setCompany(id, companyId) {
      return http.record("PUT", company(id, companyId))
    },

    async removeCompany(id, companyId) {
      await http.send("DELETE", company(id, companyId))
    },

    addresses: createAddressesResource(http, PATH, ID),
  }
}
