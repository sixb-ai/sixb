import type {
  SamsaraAssetReference,
  SamsaraId,
  SamsaraLocation,
  SamsaraPageOptions,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

/**
 * A trip of a vehicle, from ignition to stop. The driver is not part of it: read it from the
 * driver-vehicle assignments over the trip's time.
 */
export interface SamsaraTrip {
  asset: SamsaraAssetReference
  completionStatus: "inProgress" | "completed"
  tripStartTime: SamsaraTimestamp
  /** Set once the trip has ended. */
  tripEndTime?: SamsaraTimestamp
  startLocation: SamsaraLocation
  /** Set once the trip has ended. */
  endLocation?: SamsaraLocation
  /** Distance driven, from GPS. Set once the trip has ended. */
  finalDistanceMeters?: number
  /** Only for organizations that ask drivers for one. */
  tripPurpose?: "unknown" | "unassigned" | "personal" | "business" | "commute"
  createdAtTime: SamsaraTimestamp
  /** Moves when the trip ends or its purpose changes. */
  updatedAtTime: SamsaraTimestamp
}

export interface SamsaraTripListOptions extends SamsaraPageOptions {
  /** The vehicles to read, 50 at most. */
  ids: SamsaraId[]
  startTime: SamsaraTimeInput
  endTime: SamsaraTimeInput
  /**
   * What `startTime` and `endTime` are compared to. Defaults to `updatedAtTime`, which also returns
   * a trip that started earlier and ended in the window.
   */
  queryBy?: "updatedAtTime" | "tripStartTime"
  /** Defaults to `all`. */
  completionStatus?: "inProgress" | "completed" | "all"
  /** Adds the vehicle's name, type and VIN to `asset`. */
  includeAsset?: boolean
}
