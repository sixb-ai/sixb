import type { RestQueryParams } from "@sixb/connector-rest"
import type { SamsaraHttp } from "../http"
import type {
  SamsaraVehicleStatsHistory,
  SamsaraVehicleStatsHistoryOptions,
  SamsaraVehicleStatsResource,
  SamsaraVehicleStatsSnapshot,
  SamsaraVehicleStatsSnapshotOptions,
} from "../types"
import { list, requiredList, requiredTime, time } from "../validation"
import { listMethods } from "./listing"

/** Samsara returns three types of reading at most in one request. */
const MAX_TYPES = 3

export function createVehicleStatsResource(http: SamsaraHttp): SamsaraVehicleStatsResource {
  const snapshot = listMethods<SamsaraVehicleStatsSnapshot, SamsaraVehicleStatsSnapshotOptions>(
    http,
    "fleet/vehicles/stats",
    (options) => ({ ...filters(options), time: time(options.time, "time") })
  )

  const history = listMethods<SamsaraVehicleStatsHistory, SamsaraVehicleStatsHistoryOptions>(
    http,
    "fleet/vehicles/stats/history",
    (options) => ({
      ...filters(options),
      startTime: requiredTime(options.startTime, "startTime"),
      endTime: requiredTime(options.endTime, "endTime"),
    })
  )

  return {
    snapshot: snapshot.list,
    snapshotAll: snapshot.listAll,
    history: history.list,
    historyAll: history.listAll,
  }
}

function filters(
  options: SamsaraVehicleStatsSnapshotOptions | SamsaraVehicleStatsHistoryOptions
): RestQueryParams {
  return {
    types: requiredList(options.types, "types", MAX_TYPES),
    vehicleIds: list(options.vehicleIds, "vehicleIds"),
    tagIds: list(options.tagIds, "tagIds"),
    parentTagIds: list(options.parentTagIds, "parentTagIds"),
  }
}
