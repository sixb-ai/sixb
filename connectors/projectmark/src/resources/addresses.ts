import type { ProjectMarkHttp } from "../http"
import type { ProjectMarkAddressesResource } from "../types"
import { recordId } from "../validation"

/** `path` is the collection of a record that has addresses, such as `crm/contacts`. */
export function createAddressesResource(
  http: ProjectMarkHttp,
  path: string,
  idLabel: string
): ProjectMarkAddressesResource {
  const addresses = (id: string) => `${path}/${recordId(id, idLabel)}/addresses`

  return {
    async list(id) {
      return http.records("GET", addresses(id))
    },

    async replace(id, input) {
      if (!Array.isArray(input)) throw new Error("[SixbProjectMark] addresses must be an array.")

      return http.records("PUT", addresses(id), { body: input })
    },
  }
}
