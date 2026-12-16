import type {
  SamsaraExternalIds,
  SamsaraId,
  SamsaraPageOptions,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

/**
 * The vehicle readings the connector types. Samsara offers more; these are the ones a vehicle
 * gateway reports without an add-on license.
 */
export type SamsaraVehicleStatType =
  | "gps"
  | "obdOdometerMeters"
  | "gpsOdometerMeters"
  | "obdEngineSeconds"
  | "faultCodes"

/** A numeric reading at a time. */
export interface SamsaraStatValue {
  time: SamsaraTimestamp
  value: number
}

export interface SamsaraGpsReading {
  time: SamsaraTimestamp
  latitude: number
  longitude: number
  headingDegrees?: number
  speedMilesPerHour?: number
  /** Whether the speed came from the engine computer rather than GPS. */
  isEcuSpeed?: boolean
  reverseGeo?: { formattedLocation?: string }
  /** The address-book address the vehicle was in, if any. */
  address?: { id?: SamsaraId; name?: string }
}

/** A diagnostic trouble code of a passenger vehicle (OBD-II). */
export interface SamsaraObdDtc {
  dtcId: number
  /** Such as `P0446`. */
  dtcShortCode: string
  dtcDescription?: string
}

export interface SamsaraFaultCodes {
  time: SamsaraTimestamp
  canBusType?: string
  /** Passenger vehicles. */
  obdii?: {
    checkEngineLightIsOn?: boolean
    diagnosticTroubleCodes?: {
      txId: number
      milStatus?: boolean
      ignitionType?: "spark" | "compression"
      confirmedDtcs?: SamsaraObdDtc[]
      pendingDtcs?: SamsaraObdDtc[]
      permanentDtcs?: SamsaraObdDtc[]
      /** Readiness of each emissions monitor, as Samsara reports it. */
      monitorStatus?: Record<string, unknown>
    }[]
  }
  /** Heavy-duty vehicles. */
  j1939?: {
    checkEngineLights?: {
      emissionsIsOn: boolean
      protectIsOn: boolean
      stopIsOn: boolean
      warningIsOn: boolean
    }
    diagnosticTroubleCodes?: {
      txId: number
      spnId: number
      spnDescription?: string
      fmiId: number
      fmiDescription?: string
      milStatus: number
      occurrenceCount: number
      sourceAddressName?: string
      vendorSpecificFields?: Record<string, unknown>
    }[]
  }
  /** Vehicles read through their manufacturer's cloud. */
  oem?: {
    diagnosticTroubleCodes?: {
      codeIdentifier?: string
      codeDescription?: string
      codeSeverity?: string
      codeSource?: string
    }[]
  }
}

interface SamsaraVehicleStatsBase {
  /** The vehicle. */
  id: SamsaraId
  name: string
  externalIds?: SamsaraExternalIds
}

/** The last reading of each requested type, per vehicle. A type the vehicle never reported is left out. */
export interface SamsaraVehicleStatsSnapshot extends SamsaraVehicleStatsBase {
  gps?: SamsaraGpsReading
  /** Odometer from the engine computer. */
  obdOdometerMeters?: SamsaraStatValue
  /** Odometer from GPS distance and the last manual odometer entry. */
  gpsOdometerMeters?: SamsaraStatValue
  /** Engine hours from the engine computer, in seconds. */
  obdEngineSeconds?: SamsaraStatValue
  faultCodes?: SamsaraFaultCodes
}

/** Every reading of each requested type within the window, per vehicle, oldest first. */
export interface SamsaraVehicleStatsHistory extends SamsaraVehicleStatsBase {
  gps?: SamsaraGpsReading[]
  obdOdometerMeters?: SamsaraStatValue[]
  gpsOdometerMeters?: SamsaraStatValue[]
  obdEngineSeconds?: SamsaraStatValue[]
  faultCodes?: SamsaraFaultCodes[]
}

interface SamsaraVehicleStatsFilters extends SamsaraPageOptions {
  /** One to three reading types. */
  types: SamsaraVehicleStatType[]
  vehicleIds?: SamsaraId[]
  tagIds?: SamsaraId[]
  /** Tags whose descendants count too, in a tag hierarchy. */
  parentTagIds?: SamsaraId[]
}

export interface SamsaraVehicleStatsSnapshotOptions extends SamsaraVehicleStatsFilters {
  /** The last readings at or before this instant. Defaults to now. */
  time?: SamsaraTimeInput
}

export interface SamsaraVehicleStatsHistoryOptions extends SamsaraVehicleStatsFilters {
  startTime: SamsaraTimeInput
  endTime: SamsaraTimeInput
}
