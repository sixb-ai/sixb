import type { SamsaraHttp } from "../http"
import type {
  SamsaraSafetyEvent,
  SamsaraSafetyEventListOptions,
  SamsaraSafetyEventsResource,
} from "../types"
import { list, requiredTime } from "../validation"
import { listMethods } from "./listing"

export function createSafetyEventsResource(http: SamsaraHttp): SamsaraSafetyEventsResource {
  return listMethods<SamsaraSafetyEvent, SamsaraSafetyEventListOptions>(
    http,
    "safety-events/stream",
    (options) => ({
      startTime: requiredTime(options.startTime, "startTime"),
      // Required here: without it the route is an unending feed, which a page walk never finishes.
      endTime: requiredTime(options.endTime, "endTime"),
      queryByTimeField: options.queryByTimeField,
      assetIds: list(options.assetIds, "assetIds"),
      driverIds: list(options.driverIds, "driverIds"),
      tagIds: list(options.tagIds, "tagIds"),
      behaviorLabels: list(options.behaviorLabels, "behaviorLabels"),
      eventStates: list(options.eventStates, "eventStates"),
      includeAsset: options.includeAsset,
      includeDriver: options.includeDriver,
      includeVgOnlyEvents: options.includeVgOnlyEvents,
    })
  )
}
