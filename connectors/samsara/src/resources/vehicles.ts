import type { SamsaraHttp } from "../http"
import type { SamsaraVehicle, SamsaraVehicleListOptions, SamsaraVehiclesResource } from "../types"
import { list, pageSize, pathId, time } from "../validation"
import { listMethods } from "./listing"

const PATH = "fleet/vehicles"

export function createVehiclesResource(http: SamsaraHttp): SamsaraVehiclesResource {
  return {
    ...listMethods<SamsaraVehicle, SamsaraVehicleListOptions | undefined>(
      http,
      PATH,
      (options) => ({
        limit: pageSize(options?.limit),
        tagIds: list(options?.tagIds, "tagIds"),
        parentTagIds: list(options?.parentTagIds, "parentTagIds"),
        updatedAfterTime: time(options?.updatedAfterTime, "updatedAfterTime"),
        createdAfterTime: time(options?.createdAfterTime, "createdAfterTime"),
      })
    ),

    async get(id) {
      return http.record<SamsaraVehicle>(`${PATH}/${pathId(id, "vehicle id")}`)
    },
  }
}
