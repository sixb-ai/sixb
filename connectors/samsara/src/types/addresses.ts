import type {
  SamsaraExternalIds,
  SamsaraId,
  SamsaraLimitedPageOptions,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

export interface SamsaraLatLng {
  latitude: number
  longitude: number
}

/** The area of an address: a circle around a point, or a polygon. */
export interface SamsaraGeofence {
  circle?: { latitude?: number; longitude?: number; radiusMeters: number }
  polygon?: { vertices: SamsaraLatLng[] }
  settings?: { showAddresses?: boolean }
}

export type SamsaraAddressType =
  | "yard"
  | "shortHaul"
  | "workforceSite"
  | "riskZone"
  | "industrialSite"
  | "alertsOnly"
  | "agricultureSource"
  | "avoidanceZone"
  | "knownGPSJammingZone"
  | "authorizedZone"
  | "unauthorizedZone"
  | "vendor"

/**
 * An address of the organization's address book, with its geofence. Trips and safety events name
 * the address they happened in by its `id`.
 */
export interface SamsaraAddress {
  id: SamsaraId
  name: string
  formattedAddress: string
  geofence: SamsaraGeofence
  latitude?: number
  longitude?: number
  notes?: string
  addressTypes?: SamsaraAddressType[]
  tags?: { id?: SamsaraId; name?: string; parentTagId?: SamsaraId }[]
  contacts?: { id?: SamsaraId; firstName?: string; lastName?: string }[]
  externalIds?: SamsaraExternalIds
  createdAtTime?: SamsaraTimestamp
}

export interface SamsaraAddressListOptions extends SamsaraLimitedPageOptions {
  tagIds?: SamsaraId[]
  /** Tags whose descendants count too, in a tag hierarchy. */
  parentTagIds?: SamsaraId[]
  /** Only addresses created at or after this instant. */
  createdAfterTime?: SamsaraTimeInput
}
