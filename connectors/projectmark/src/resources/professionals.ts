import type { ProjectMarkHttp } from "../http"
import type {
  ProjectMarkProfessional,
  ProjectMarkProfessionalListOptions,
  ProjectMarkProfessionalsResource,
} from "../types"
import { nonEmpty, professionalId } from "../validation"
import { listMethods } from "./listing"

const PATH = "portfolio/professionals"

export function createProfessionalsResource(
  http: ProjectMarkHttp
): ProjectMarkProfessionalsResource {
  const professional = (id: number) => `${PATH}/${professionalId(id)}`

  return {
    ...listMethods<ProjectMarkProfessional, ProjectMarkProfessionalListOptions>(
      http,
      PATH,
      (options) => ({ includeInactive: options?.includeInactive ? true : undefined })
    ),

    async get(id) {
      return http.record("GET", professional(id))
    },

    async create(input) {
      if (input.id !== undefined) professionalId(input.id)

      return http.record("POST", PATH, {
        body: { ...input, name: nonEmpty(input.name, "name") },
      })
    },

    async update(id, input) {
      return http.record("PUT", professional(id), { body: { ...input, id } })
    },

    async delete(id) {
      await http.send("DELETE", professional(id))
    },

    async customFields() {
      return http.records("GET", `${PATH}/custom-fields/all`)
    },
  }
}
