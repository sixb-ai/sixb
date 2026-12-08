import type { ProjectMarkHttp } from "../http"
import type { ProjectMarkCompanyProject, ProjectMarkCompanyProjectsResource } from "../types"
import { nonEmpty, recordId } from "../validation"
import { createAddressesResource } from "./addresses"
import { createCompanyLinksResource, createContactLinksResource } from "./links"
import { listMethods } from "./listing"
import { createWorkforceTeamsResource } from "./workforce-teams"

const PATH = "crm/company-projects"
const ID = "project id"

export function createCompanyProjectsResource(
  http: ProjectMarkHttp
): ProjectMarkCompanyProjectsResource {
  const project = (id: string) => `${PATH}/${recordId(id, ID)}`

  return {
    ...listMethods<ProjectMarkCompanyProject>(http, PATH),

    async get(id) {
      return http.record("GET", project(id))
    },

    async create(input) {
      return http.record("POST", PATH, {
        body: { ...input, id: recordId(input.id, ID), title: nonEmpty(input.title, "title") },
      })
    },

    // ProjectMark wants the id in the body as well as in the path: it is sent from the argument,
    // so the two cannot disagree.
    async update(id, input) {
      return http.record("PUT", project(id), {
        body: { ...input, id, title: nonEmpty(input.title, "title") },
      })
    },

    async delete(id) {
      await http.send("DELETE", project(id))
    },

    async assignIdentifier(id) {
      return http.send("POST", `${project(id)}/identifier/assign`)
    },

    async customFields() {
      return http.records("GET", `${PATH}/custom-fields/all`)
    },

    addresses: createAddressesResource(http, PATH, ID),
    contacts: createContactLinksResource(http, PATH, ID),
    companies: createCompanyLinksResource(http, PATH, ID),
    workforceTeams: createWorkforceTeamsResource(http, PATH, ID),
  }
}
