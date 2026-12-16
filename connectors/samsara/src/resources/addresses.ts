import type { SamsaraHttp } from "../http"
import type { SamsaraAddress, SamsaraAddressesResource, SamsaraAddressListOptions } from "../types"
import { list, pageSize, pathId, time } from "../validation"
import { listMethods } from "./listing"

const PATH = "addresses"

export function createAddressesResource(http: SamsaraHttp): SamsaraAddressesResource {
  return {
    ...listMethods<SamsaraAddress, SamsaraAddressListOptions | undefined>(
      http,
      PATH,
      (options) => ({
        limit: pageSize(options?.limit),
        tagIds: list(options?.tagIds, "tagIds"),
        parentTagIds: list(options?.parentTagIds, "parentTagIds"),
        createdAfterTime: time(options?.createdAfterTime, "createdAfterTime"),
      })
    ),

    async get(id) {
      return http.record<SamsaraAddress>(`${PATH}/${pathId(id, "address id")}`)
    },
  }
}
