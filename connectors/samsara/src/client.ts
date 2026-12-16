import type { SamsaraHttp } from "./http"
import { createAddressesResource } from "./resources/addresses"
import { createDriverVehicleAssignmentsResource } from "./resources/driver-vehicle-assignments"
import { createDriversResource } from "./resources/drivers"
import { createOrganizationResource } from "./resources/organization"
import { createSafetyEventsResource } from "./resources/safety-events"
import { createTagsResource } from "./resources/tags"
import { createTripsResource } from "./resources/trips"
import { createVehicleStatsResource } from "./resources/vehicle-stats"
import { createVehiclesResource } from "./resources/vehicles"
import type { SamsaraClient } from "./types"

export function createSamsaraClient(http: SamsaraHttp): SamsaraClient {
  return {
    organization: createOrganizationResource(http),
    vehicles: createVehiclesResource(http),
    drivers: createDriversResource(http),
    tags: createTagsResource(http),
    addresses: createAddressesResource(http),
    trips: createTripsResource(http),
    driverVehicleAssignments: createDriverVehicleAssignmentsResource(http),
    vehicleStats: createVehicleStatsResource(http),
    safetyEvents: createSafetyEventsResource(http),
  }
}
