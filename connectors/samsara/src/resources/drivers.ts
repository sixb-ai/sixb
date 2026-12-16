import type { SamsaraHttp } from "../http"
import type { SamsaraDriver, SamsaraDriverListOptions, SamsaraDriversResource } from "../types"
import { list, pageSize, pathId, time } from "../validation"
import { listMethods } from "./listing"

const PATH = "fleet/drivers"

export function createDriversResource(http: SamsaraHttp): SamsaraDriversResource {
  return {
    ...listMethods<SamsaraDriver, SamsaraDriverListOptions | undefined>(http, PATH, (options) => ({
      limit: pageSize(options?.limit),
      driverActivationStatus: options?.driverActivationStatus,
      tagIds: list(options?.tagIds, "tagIds"),
      parentTagIds: list(options?.parentTagIds, "parentTagIds"),
      updatedAfterTime: time(options?.updatedAfterTime, "updatedAfterTime"),
      createdAfterTime: time(options?.createdAfterTime, "createdAfterTime"),
    })),

    async get(id) {
      return http.record<SamsaraDriver>(`${PATH}/${pathId(id, "driver id")}`)
    },
  }
}
