import type { SamsaraHttp } from "../http"
import type { SamsaraTrip, SamsaraTripListOptions, SamsaraTripsResource } from "../types"
import { requiredList, requiredTime } from "../validation"
import { listMethods } from "./listing"

/** Samsara reads the trips of 50 vehicles at most in one request. */
const MAX_VEHICLES = 50

export function createTripsResource(http: SamsaraHttp): SamsaraTripsResource {
  return listMethods<SamsaraTrip, SamsaraTripListOptions>(http, "trips/stream", (options) => ({
    ids: requiredList(options.ids, "ids", MAX_VEHICLES),
    startTime: requiredTime(options.startTime, "startTime"),
    // Required here: without it the route is an unending feed, which a page walk never finishes.
    endTime: requiredTime(options.endTime, "endTime"),
    queryBy: options.queryBy,
    completionStatus: options.completionStatus,
    includeAsset: options.includeAsset,
  }))
}
