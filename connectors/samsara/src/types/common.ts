/**
 * The types keep Samsara's field names and shapes. A field Samsara documents as optional is
 * optional here: it is left out of a response when it has no value.
 */

/** A Samsara id. Most are numeric strings; safety events have UUIDs. */
export type SamsaraId = string

/** An RFC 3339 instant in UTC, such as `2026-12-15T02:07:21Z`. */
export type SamsaraTimestamp = string

/** An instant a caller passes: a Date, or an RFC 3339 string with its offset. */
export type SamsaraTimeInput = SamsaraTimestamp | Date

/**
 * External ids by key, such as `{ "samsara.vin": "1FVACWFE0RHUT5380" }`. A vehicle or a driver can
 * also be addressed by one, written `key:value`.
 */
export type SamsaraExternalIds = Record<string, string>

/** One page of a list, and where the next one starts. */
export interface SamsaraPage<T> {
  data: T[]
  pagination: SamsaraPagination
}

export interface SamsaraPagination {
  /** Send as `after` to read the next page. */
  endCursor: string
  hasNextPage: boolean
}

export interface SamsaraPageOptions {
  /** The `endCursor` of the previous page. */
  after?: string
}

export interface SamsaraLimitedPageOptions extends SamsaraPageOptions {
  /** Records per page, 512 at most (Samsara's default). */
  limit?: number
}

/** Another record named in a response: its id, and its name when Samsara includes it. */
export interface SamsaraReference {
  id: SamsaraId
  name?: string
  externalIds?: SamsaraExternalIds
}

export interface SamsaraTagReference {
  id: SamsaraId
  name: string
  /** The parent tag in a tag hierarchy. */
  parentTagId?: SamsaraId
}

/** A value of an attribute set on a vehicle, a driver or an asset. */
export interface SamsaraAttributeValue {
  id?: SamsaraId
  name?: string
  stringValues?: string[]
  numberValues?: number[]
  /** `YYYY-MM-DD` dates. */
  dateValues?: string[]
}

/** The street address Samsara matched a GPS position to. */
export interface SamsaraStreetAddress {
  streetNumber?: string
  street?: string
  neighborhood?: string
  pointOfInterest?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
}

/** Where something happened: a GPS position with its address and the geofence it fell in. */
export interface SamsaraLocation {
  latitude: number
  longitude: number
  /** 0 when the vehicle is not moving. */
  headingDegrees: number
  /** Returned only when the GPS signal was weak. */
  accuracyMeters?: number
  address?: SamsaraStreetAddress
  /**
   * The address (geofence) the position fell in, by its id in `addresses`. Samsara sends the id
   * `"0"` when the position is in none.
   */
  geofence?: { id?: SamsaraId; externalIds?: SamsaraExternalIds }
}

/** The asset (here, a vehicle) a trip or a safety event belongs to. */
export interface SamsaraAssetReference {
  id: SamsaraId
  /** With `includeAsset: true`. */
  name?: string
  /** With `includeAsset: true`. */
  type?: "uncategorized" | "trailer" | "equipment" | "unpowered" | "vehicle"
  /** With `includeAsset: true`. */
  vin?: string
  externalIds?: SamsaraExternalIds
}
