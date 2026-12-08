import type { ProjectMarkHttp } from "../http"
import type {
  ProjectMarkOpportunitiesResource,
  ProjectMarkOpportunity,
  ProjectMarkOpportunityStagesResource,
} from "../types"
import { nonEmpty, recordId } from "../validation"
import { createAddressesResource } from "./addresses"
import { createCompanyLinksResource, createContactLinksResource } from "./links"
import { listMethods } from "./listing"
import { createWorkforceTeamsResource } from "./workforce-teams"

const PATH = "crm/opportunities"
const ID = "opportunity id"

export function createOpportunitiesResource(
  http: ProjectMarkHttp
): ProjectMarkOpportunitiesResource {
  const opportunity = (id: string) => `${PATH}/${recordId(id, ID)}`

  return {
    ...listMethods<ProjectMarkOpportunity>(http, PATH),

    async get(id) {
      return http.record("GET", opportunity(id))
    },

    async create(input) {
      return http.record("POST", PATH, {
        body: {
          ...input,
          id: recordId(input.id, ID),
          title: nonEmpty(input.title, "title"),
          stageId: nonEmpty(input.stageId, "stageId"),
        },
      })
    },

    // ProjectMark wants the id in the body as well as in the path: it is sent from the argument,
    // so the two cannot disagree.
    async update(id, input) {
      return http.record("PUT", opportunity(id), {
        body: { ...input, id, title: nonEmpty(input.title, "title") },
      })
    },

    async delete(id) {
      await http.send("DELETE", opportunity(id))
    },

    async assignIdentifier(id) {
      return http.send("POST", `${opportunity(id)}/identifier/assign`)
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

export function createOpportunityStagesResource(
  http: ProjectMarkHttp
): ProjectMarkOpportunityStagesResource {
  return {
    async list() {
      return http.records("GET", "crm/stages/opportunity")
    },
  }
}
