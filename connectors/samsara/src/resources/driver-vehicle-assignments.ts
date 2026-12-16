import type { SamsaraHttp } from "../http"
import type {
  SamsaraDriverVehicleAssignment,
  SamsaraDriverVehicleAssignmentListOptions,
  SamsaraDriverVehicleAssignmentsResource,
} from "../types"
import { list, time } from "../validation"
import { listMethods } from "./listing"

export function createDriverVehicleAssignmentsResource(
  http: SamsaraHttp
): SamsaraDriverVehicleAssignmentsResource {
  return listMethods<SamsaraDriverVehicleAssignment, SamsaraDriverVehicleAssignmentListOptions>(
    http,
    "fleet/driver-vehicle-assignments",
    (options) => {
      if (options.filterBy !== "drivers" && options.filterBy !== "vehicles")
        throw new Error('[SixbSamsara] filterBy must be "drivers" or "vehicles".')

      return {
        filterBy: options.filterBy,
        startTime: time(options.startTime, "startTime"),
        endTime: time(options.endTime, "endTime"),
        driverIds: list(options.driverIds, "driverIds"),
        vehicleIds: list(options.vehicleIds, "vehicleIds"),
        driverTagIds: list(options.driverTagIds, "driverTagIds"),
        vehicleTagIds: list(options.vehicleTagIds, "vehicleTagIds"),
        assignmentType: options.assignmentType,
      }
    }
  )
}
