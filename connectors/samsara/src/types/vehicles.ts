import type {
  SamsaraAttributeValue,
  SamsaraExternalIds,
  SamsaraId,
  SamsaraLimitedPageOptions,
  SamsaraReference,
  SamsaraTagReference,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

export interface SamsaraVehicle {
  id: SamsaraId
  name?: string
  vin?: string
  make?: string
  model?: string
  year?: string
  licensePlate?: string
  notes?: string
  /** The serial of the vehicle gateway installed in it. */
  serial?: string
  /** The serial of the dashcam installed in it. */
  cameraSerial?: string
  /** Engine serial number. */
  esn?: string
  gateway?: { model: string; serial: string }
  /** The driver assigned to the vehicle, from any assignment source. */
  staticAssignedDriver?: { id?: SamsaraId; name?: string }
  tags?: SamsaraTagReference[]
  attributes?: SamsaraAttributeValue[]
  externalIds?: SamsaraExternalIds
  harshAccelerationSettingType?: string
  vehicleRegulationMode?: "regulated" | "unregulated"
  /** Only for organizations with commercial speed limits. */
  vehicleType?: "unset" | "passenger" | "truck" | "bus"
  isRemotePrivacyButtonEnabled?: boolean
  createdAtTime: SamsaraTimestamp
  updatedAtTime?: SamsaraTimestamp
}

export interface SamsaraVehicleListOptions extends SamsaraLimitedPageOptions {
  tagIds?: SamsaraId[]
  /** Tags whose descendants count too, in a tag hierarchy. */
  parentTagIds?: SamsaraId[]
  /** Only vehicles updated at or after this instant. */
  updatedAfterTime?: SamsaraTimeInput
  /** Only vehicles created at or after this instant. */
  createdAfterTime?: SamsaraTimeInput
}

/** A vehicle named on another record. */
export type SamsaraVehicleReference = SamsaraReference
