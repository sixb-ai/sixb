import type {
  SamsaraAssetReference,
  SamsaraAttributeValue,
  SamsaraExternalIds,
  SamsaraId,
  SamsaraLocation,
  SamsaraPageOptions,
  SamsaraTagReference,
  SamsaraTimeInput,
  SamsaraTimestamp,
} from "./common"

export type SamsaraSafetyEventState =
  | "unknown"
  | "needsReview"
  | "reviewed"
  | "needsCoaching"
  | "coached"
  | "dismissed"
  | "needsRecognition"
  | "recognized"

/** A dashcam recording of a safety event. Its URL is signed and expires within hours. */
export interface SamsaraSafetyEventMedia {
  input: "dashcamRoadFacing" | "dashcamDriverFacing" | "analog1" | "analog2" | "analog3" | "analog4"
  url: string
  cameraRole?: string
  auxcamSerial?: string
}

/** A harsh event, a speeding event or a behavior a dashcam detected, with its review state. */
export interface SamsaraSafetyEvent {
  /** A UUID. */
  id: SamsaraId
  asset: SamsaraAssetReference & {
    tags?: SamsaraTagReference[]
    attributes?: SamsaraAttributeValue[]
  }
  /** The driver on the vehicle; id `"0"` when there was none. Named with `includeDriver: true`. */
  driver: {
    id: SamsaraId
    name?: string
    externalIds?: SamsaraExternalIds
    tags?: SamsaraTagReference[]
    attributes?: SamsaraAttributeValue[]
  }
  /** When the event started and ended, despite the `Ms` in their names. */
  startMs: SamsaraTimestamp
  endMs: SamsaraTimestamp
  location: SamsaraLocation
  /**
   * What was detected, such as `Braking`, `MobileUsage`, `NoSeatbelt` or `MaxSpeed`. Samsara adds
   * labels over time, so the type stays open. `source` comes as `SYSTEM` for a label Samsara set
   * and `SAMSARA_USER` for one a reviewer set, not as the values its reference lists.
   */
  behaviorLabels: { label?: string; source?: string }[]
  /** Road and weather context, such as `Highway`. */
  contextLabels: { name: string; authorId: SamsaraId; createdAtTime: SamsaraTimestamp }[]
  eventState: SamsaraSafetyEventState
  dismissalReason?: { code?: "incorrect" | "minorEvent" | "other"; comment?: string }
  maxAccelerationGForce: number
  /** Only for speeding events. */
  speedingMetadata?: {
    maxSpeedKilometersPerHour: number
    postedSpeedLimitKilometersPerHour: number
  }
  media?: SamsaraSafetyEventMedia[]
  detectedStreams?: SamsaraSafetyEventMedia[]
  /** The event's page in the Samsara safety inbox. */
  inboxEventUrl: string
  incidentReportUrl: string
  assignedCoach?: SamsaraId
  updatedByUserId?: SamsaraId
  /** The trip the event happened on, if any. */
  tripStartTime?: SamsaraTimestamp
  tripEndTime?: SamsaraTimestamp
  createdAtTime: SamsaraTimestamp
  /** Moves when the event is reviewed, coached, dismissed or relabeled. */
  updatedAtTime: SamsaraTimestamp
}

export interface SamsaraSafetyEventListOptions extends SamsaraPageOptions {
  startTime: SamsaraTimeInput
  endTime: SamsaraTimeInput
  /**
   * What `startTime` and `endTime` are compared to. Defaults to `updatedAtTime`, which returns an
   * event again after a review changed it; `createdAtTime` compares the time it was detected.
   */
  queryByTimeField?: "updatedAtTime" | "createdAtTime"
  assetIds?: SamsaraId[]
  driverIds?: SamsaraId[]
  tagIds?: SamsaraId[]
  /** Such as `Braking` or `MobileUsage`. */
  behaviorLabels?: string[]
  eventStates?: SamsaraSafetyEventState[]
  /** Adds the vehicle's name, type, VIN, tags and attributes to `asset`. */
  includeAsset?: boolean
  /** Adds the driver's name, tags and attributes to `driver`. */
  includeDriver?: boolean
  /** Includes events of vehicles with a gateway but no dashcam. */
  includeVgOnlyEvents?: boolean
}
