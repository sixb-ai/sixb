import type {
  SamsaraAttributeValue,
  SamsaraExternalIds,
  SamsaraId,
  SamsaraLimitedPageOptions,
  SamsaraTagReference,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

export type SamsaraDriverActivationStatus = "active" | "deactivated"

export interface SamsaraDriver {
  id: SamsaraId
  name?: string
  /** The driver app login. */
  username?: string
  phone?: string
  email?: string
  notes?: string
  licenseNumber?: string
  licenseState?: string
  /** IANA time zone of the driver's home terminal, such as `America/New_York`. */
  timezone?: string
  driverActivationStatus?: SamsaraDriverActivationStatus
  /** @deprecated Samsara keeps sending it; read `driverActivationStatus`. */
  isDeactivated?: boolean
  /** A country code overriding the organization's locale, such as `us`. */
  locale?: string
  /** The vehicle the driver is statically assigned to. */
  staticAssignedVehicle?: { id?: SamsaraId; name?: string }
  tags?: SamsaraTagReference[]
  /** The tag whose vehicles the driver can pick in the driver app. */
  vehicleGroupTag?: SamsaraTagReference
  /** The tag whose trailers the driver can pick in the driver app. */
  trailerGroupTag?: SamsaraTagReference
  /** The tag the driver is compared with in safety scores. */
  peerGroupTag?: SamsaraTagReference
  attributes?: SamsaraAttributeValue[]
  externalIds?: SamsaraExternalIds
  /** The driver's carrier, when it differs from the organization's. */
  carrierSettings?: {
    carrierName?: string
    dotNumber?: number
    mainOfficeAddress?: string
    homeTerminalName?: string
    homeTerminalAddress?: string
  }
  /** Whether the driver is exempt from the ELD mandate, and why. */
  eldExempt?: boolean
  eldExemptReason?: string
  /** 0 for midnight-to-midnight ELD days, 12 for noon-to-noon. */
  eldDayStartHour?: number
  eldSettings?: {
    rulesets?: {
      cycle?: string
      shift?: string
      restart?: string
      break?: string
      jurisdiction?: string
    }[]
  }
  hasVehicleUnpinningEnabled?: boolean
  hasDrivingFeaturesHidden?: boolean
  profileImageUrl?: string
  createdAtTime?: SamsaraTimestamp
  updatedAtTime?: SamsaraTimestamp
}

export interface SamsaraDriverListOptions extends SamsaraLimitedPageOptions {
  /** Defaults to `active`: deactivated drivers are listed only when asked for. */
  driverActivationStatus?: SamsaraDriverActivationStatus
  tagIds?: SamsaraId[]
  /** Tags whose descendants count too, in a tag hierarchy. */
  parentTagIds?: SamsaraId[]
  /** Only drivers updated at or after this instant. */
  updatedAfterTime?: SamsaraTimeInput
  /** Only drivers created at or after this instant. */
  createdAfterTime?: SamsaraTimeInput
}
