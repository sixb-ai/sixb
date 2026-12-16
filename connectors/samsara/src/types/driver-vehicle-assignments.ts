import type {
  SamsaraId,
  SamsaraPageOptions,
  SamsaraReference,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

/** How a driver came to be on a vehicle. */
export type SamsaraAssignmentType =
  | "HOS"
  | "idCard"
  | "static"
  | "faceId"
  | "tachograph"
  | "safetyManual"
  | "RFID"
  | "trailer"
  | "external"
  | "qrCode"
  | "driverApp"
  | "voiceSignIn"
  | "smartAssign"

/** A span of time a driver was on a vehicle. */
export interface SamsaraDriverVehicleAssignment {
  driver: SamsaraReference
  vehicle: SamsaraReference
  startTime: SamsaraTimestamp
  /** Left out while the assignment is ongoing. */
  endTime?: SamsaraTimestamp
  isPassenger: boolean
  /** `invalid` and `unknown` are returned too, but cannot be filtered on. */
  assignmentType?: SamsaraAssignmentType | "invalid" | "unknown"
  /** When the assignment was made, which can be after it started. Sometimes sent empty. */
  assignedAtTime?: SamsaraTimestamp
  metadata?: { sourceName?: string }
}

export interface SamsaraDriverVehicleAssignmentListOptions extends SamsaraPageOptions {
  /** Whether the filters below select drivers or vehicles. */
  filterBy: "drivers" | "vehicles"
  /** Defaults to now. */
  startTime?: SamsaraTimeInput
  /** Defaults to now. */
  endTime?: SamsaraTimeInput
  /** Samsara ids or external ids (`key:value`). */
  driverIds?: string[]
  /** Samsara ids or external ids (`key:value`). */
  vehicleIds?: string[]
  driverTagIds?: SamsaraId[]
  vehicleTagIds?: SamsaraId[]
  assignmentType?: SamsaraAssignmentType
}
