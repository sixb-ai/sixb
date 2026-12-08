import type { ProjectMarkHttp } from "../http"
import type {
  ProjectMarkCompanyLinksResource,
  ProjectMarkProjectContactLinksResource,
} from "../types"
import { nonEmpty, recordId } from "../validation"

/**
 * The contacts of an opportunity or a project. `path` is the record's collection, such as
 * `crm/opportunities`. Adding without a role is allowed here: the opportunities resource narrows
 * it in its type, where ProjectMark requires one.
 */
export function createContactLinksResource(
  http: ProjectMarkHttp,
  path: string,
  idLabel: string
): ProjectMarkProjectContactLinksResource {
  const link = (id: string, contactId: string) =>
    `${path}/${recordId(id, idLabel)}/contacts/${recordId(contactId, "contact id")}`

  return {
    async add(id, contactId, input = {}) {
      const body = input.role === undefined ? {} : { role: nonEmpty(input.role, "role") }

      return http.record("POST", link(id, contactId), { body })
    },

    async update(id, contactId, input) {
      return http.record("PUT", link(id, contactId), {
        body: { role: nonEmpty(input.role, "role") },
      })
    },

    async remove(id, contactId) {
      await http.send("DELETE", link(id, contactId))
    },
  }
}

/** The companies of an opportunity or a project. */
export function createCompanyLinksResource(
  http: ProjectMarkHttp,
  path: string,
  idLabel: string
): ProjectMarkCompanyLinksResource {
  const link = (id: string, companyId: string) =>
    `${path}/${recordId(id, idLabel)}/companies-involved/${recordId(companyId, "company id")}`

  return {
    async add(id, companyId, input) {
      return http.record("POST", link(id, companyId), {
        body: { opportunityRole: nonEmpty(input.opportunityRole, "opportunityRole") },
      })
    },

    async update(id, companyId, input) {
      return http.record("PUT", link(id, companyId), {
        body: { opportunityRole: nonEmpty(input.opportunityRole, "opportunityRole") },
      })
    },

    async remove(id, companyId) {
      await http.send("DELETE", link(id, companyId))
    },
  }
}
