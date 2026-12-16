import type { SamsaraHttp } from "../http"
import type { SamsaraOrganization, SamsaraOrganizationResource } from "../types"

export function createOrganizationResource(http: SamsaraHttp): SamsaraOrganizationResource {
  return {
    async get() {
      return http.record<SamsaraOrganization>("me")
    },
  }
}
