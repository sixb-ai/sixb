import type { SamsaraAddress, SamsaraAddressListOptions } from "./addresses"
import type { SamsaraId, SamsaraLimitedPageOptions, SamsaraPage } from "./common"
import type {
  SamsaraDriverVehicleAssignment,
  SamsaraDriverVehicleAssignmentListOptions,
} from "./driver-vehicle-assignments"
import type { SamsaraDriver, SamsaraDriverListOptions } from "./drivers"
import type { SamsaraOrganization } from "./organization"
import type { SamsaraSafetyEvent, SamsaraSafetyEventListOptions } from "./safety-events"
import type { SamsaraTag } from "./tags"
import type { SamsaraTrip, SamsaraTripListOptions } from "./trips"
import type {
  SamsaraVehicleStatsHistory,
  SamsaraVehicleStatsHistoryOptions,
  SamsaraVehicleStatsSnapshot,
  SamsaraVehicleStatsSnapshotOptions,
} from "./vehicle-stats"
import type { SamsaraVehicle, SamsaraVehicleListOptions } from "./vehicles"

/**
 * The Samsara API, read only, grouped by resource. Each method names the route it calls, relative
 * to `https://api.samsara.com`.
 *
 * A `list` reads one page; pass its `pagination.endCursor` as `after` for the next. A `listAll`
 * reads every page from `after` (or the first) to the last.
 */
export interface SamsaraClient {
  organization: SamsaraOrganizationResource
  vehicles: SamsaraVehiclesResource
  drivers: SamsaraDriversResource
  tags: SamsaraTagsResource
  /** The address book: named places and their geofences. */
  addresses: SamsaraAddressesResource
  trips: SamsaraTripsResource
  /** Which driver was on which vehicle, and when. */
  driverVehicleAssignments: SamsaraDriverVehicleAssignmentsResource
  /** Readings of the vehicle gateways: position, odometer, engine hours, fault codes. */
  vehicleStats: SamsaraVehicleStatsResource
  safetyEvents: SamsaraSafetyEventsResource
}

/** The paged reads of a list route. */
export interface SamsaraListMethods<TRecord, TOptions> {
  list(options: TOptions): Promise<SamsaraPage<TRecord>>
  listAll(options: TOptions): AsyncIterable<TRecord>
}

/** The paged reads of a list route whose options are all optional. */
export interface SamsaraOptionalListMethods<TRecord, TOptions> {
  list(options?: TOptions): Promise<SamsaraPage<TRecord>>
  listAll(options?: TOptions): AsyncIterable<TRecord>
}

export interface SamsaraOrganizationResource {
  /** `GET /me`: the organization the token belongs to. */
  get(): Promise<SamsaraOrganization>
}

/** `GET /fleet/vehicles`, 512 a page by default. */
export interface SamsaraVehiclesResource extends SamsaraOptionalListMethods<
  SamsaraVehicle,
  SamsaraVehicleListOptions
> {
  /** `GET /fleet/vehicles/{id}`. Takes a Samsara id or an external id, such as `samsara.vin:…`. */
  get(id: string): Promise<SamsaraVehicle>
}

/** `GET /fleet/drivers`, 512 a page by default. Active drivers unless `driverActivationStatus` says otherwise. */
export interface SamsaraDriversResource extends SamsaraOptionalListMethods<
  SamsaraDriver,
  SamsaraDriverListOptions
> {
  /** `GET /fleet/drivers/{id}`. Takes a Samsara id or an external id. */
  get(id: string): Promise<SamsaraDriver>
}

/** `GET /tags`, 512 a page by default. */
export type SamsaraTagsResource = SamsaraOptionalListMethods<SamsaraTag, SamsaraLimitedPageOptions>

/** `GET /addresses`, 512 a page by default. */
export interface SamsaraAddressesResource extends SamsaraOptionalListMethods<
  SamsaraAddress,
  SamsaraAddressListOptions
> {
  /** `GET /addresses/{id}` */
  get(id: SamsaraId): Promise<SamsaraAddress>
}

/** `GET /trips/stream`: the trips of up to 50 vehicles within a time window. */
export type SamsaraTripsResource = SamsaraListMethods<SamsaraTrip, SamsaraTripListOptions>

/** `GET /fleet/driver-vehicle-assignments` */
export type SamsaraDriverVehicleAssignmentsResource = SamsaraListMethods<
  SamsaraDriverVehicleAssignment,
  SamsaraDriverVehicleAssignmentListOptions
>

export interface SamsaraVehicleStatsResource {
  /** `GET /fleet/vehicles/stats`: the last reading of each type, per vehicle. */
  snapshot(
    options: SamsaraVehicleStatsSnapshotOptions
  ): Promise<SamsaraPage<SamsaraVehicleStatsSnapshot>>
  snapshotAll(
    options: SamsaraVehicleStatsSnapshotOptions
  ): AsyncIterable<SamsaraVehicleStatsSnapshot>
  /** `GET /fleet/vehicles/stats/history`: every reading of each type within a time window. */
  history(
    options: SamsaraVehicleStatsHistoryOptions
  ): Promise<SamsaraPage<SamsaraVehicleStatsHistory>>
  historyAll(options: SamsaraVehicleStatsHistoryOptions): AsyncIterable<SamsaraVehicleStatsHistory>
}

/** `GET /safety-events/stream`: safety events within a time window. */
export type SamsaraSafetyEventsResource = SamsaraListMethods<
  SamsaraSafetyEvent,
  SamsaraSafetyEventListOptions
>
