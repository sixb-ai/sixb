# @sixb/connector-samsara

Read a [Samsara](https://www.samsara.com) fleet from Sixb: vehicles, drivers, tags, the address
book and its geofences, trips, which driver was on which vehicle, vehicle readings (position,
odometer, engine hours, fault codes) and dashcam safety events.

The connector reads only, and follows Samsara's
[REST API](https://developers.samsara.com/reference/overview). Results keep Samsara's field names,
so its reference describes every value.

## Define the connector

In Samsara, go to **Settings > API Tokens**, click **Add an API Token**, and give it the read
scopes below. **Global Read** grants all of them, and no write scope is needed.

```ts
// connectors/samsara.ts
import { defineConnector } from "@sixb/core"
import { samsara } from "@sixb/connector-samsara"

export const fleet = defineConnector("samsara", samsara({
  token: process.env.SAMSARA_API_TOKEN!,
}))
```

| Option | Description |
| --- | --- |
| `token` | **Required.** The API token, or a function that returns it. |
| `baseUrl` | Defaults to `https://api.samsara.com/`. EU organizations use `https://api.eu.samsara.com/`. |
| `timeoutMs` | Timeout of one request. Defaults to 30 seconds. |
| `maxRetries` | Retries after the first attempt. Defaults to 2. |
| `minDelayMs` | Minimum time between two requests. Defaults to 200 ms. |

| Client | Read scope |
| --- | --- |
| `organization` | Read Org Information |
| `vehicles` | Read Vehicles |
| `drivers` | Read Drivers |
| `tags` | Read Tags |
| `addresses` | Read Addresses |
| `trips` | Read Trips |
| `driverVehicleAssignments` | Read Assignments |
| `vehicleStats` | Read Vehicle Statistics |
| `safetyEvents` | Read Safety Events & Scores |

## Use it

Read the trips that ended in the last hour, with the address each one ended at:

```ts
const samsara = await sixb.connector(fleet)

const vehicles = []
for await (const vehicle of samsara.vehicles.listAll()) vehicles.push(vehicle)

for await (const trip of samsara.trips.listAll({
  ids: vehicles.slice(0, 50).map((vehicle) => vehicle.id),
  startTime: lastRun,
  endTime: new Date(),
  completionStatus: "completed",
  includeAsset: true,
})) {
  const addressId = trip.endLocation?.geofence?.id // "0" when the trip ended outside every address
}
```

A trip does not name its driver. Read who was on the vehicle over the trip's time:

```ts
for await (const assignment of samsara.driverVehicleAssignments.listAll({
  filterBy: "vehicles",
  vehicleIds: [vehicleId],
  startTime: trip.tripStartTime,
  endTime: trip.tripEndTime,
})) {
  // assignment.driver, assignment.startTime, assignment.endTime, assignment.assignmentType
}
```

Read each vehicle's odometer and engine hours now, and its safety events of the last day:

```ts
for await (const reading of samsara.vehicleStats.snapshotAll({
  types: ["obdOdometerMeters", "obdEngineSeconds"],
})) {
  // reading.obdOdometerMeters?.value, reading.obdEngineSeconds?.value
}

for await (const event of samsara.safetyEvents.listAll({
  startTime: new Date(Date.now() - 86_400_000),
  endTime: new Date(),
  includeDriver: true,
})) {
  // event.behaviorLabels, event.eventState, event.media
}
```

## Lists

- `list()` reads one page and resolves with `{ data, pagination }`. Pass `pagination.endCursor` as
  `after` for the next page.
- `listAll()` walks every page from `after`, or the first, to the last. It checks its options when
  called, before any request.
- `vehicles`, `drivers`, `tags` and `addresses` take a `limit` of up to 512 a page, Samsara's
  default.
- Times take a `Date` or an RFC 3339 string with its offset, such as `2026-12-15T02:07:21Z`.
- Ids and other lists take arrays, sent comma separated. An empty array is no filter.
- `trips` reads 50 vehicles at most in one call, and `vehicleStats` 3 types of reading. The
  connector refuses more before sending anything.
- `trips` and `safetyEvents` require an `endTime`. Without one, Samsara streams changes without
  end. Both compare the window to `updatedAtTime` by default, so a read from the last run's end
  also returns a trip that ended or an event that was reviewed since. Keep that instant as the
  checkpoint.
- `vehicles.get` and `drivers.get` also take an external id, such as `samsara.vin:1FVACWFE0RHUT5380`.

## Rate limits

Samsara allows 150 requests a second per token and 200 per organization. Most routes the
connector reads also allow only 5 a second per organization, among them trips, drivers, tags,
addresses, driver-vehicle assignments and safety events. That is why requests are 200 ms apart by
default. A 429 or a 5xx is retried after `Retry-After`, or after a
backoff when Samsara gives none.

## Errors

A response with an error status throws a `SamsaraApiError`:

| Property | Description |
| --- | --- |
| `status` | The HTTP status. |
| `operation` | What was attempted, such as `GET trips/stream`. |
| `requestId` | Samsara's id for the request, which its support asks for. |
| `responseBody` | The body as Samsara sent it. |
| `retryAfterMs` | How long Samsara asked to wait, when it said so. |

A 403 that mentions licenses means the organization's plan does not include the feature. A 403
that mentions scopes means the token lacks the resource's read scope.

## What the connector covers

Routes are relative to `https://api.samsara.com`.

| Client | Routes |
| --- | --- |
| `organization` | `GET /me` |
| `vehicles` | `GET /fleet/vehicles`<br>`GET /fleet/vehicles/{id}` |
| `drivers` | `GET /fleet/drivers`<br>`GET /fleet/drivers/{id}` |
| `tags` | `GET /tags` |
| `addresses` | `GET /addresses`<br>`GET /addresses/{id}` |
| `trips` | `GET /trips/stream` |
| `driverVehicleAssignments` | `GET /fleet/driver-vehicle-assignments` |
| `vehicleStats` | `GET /fleet/vehicles/stats` (`snapshot`)<br>`GET /fleet/vehicles/stats/history` (`history`) |
| `safetyEvents` | `GET /safety-events/stream` |

`vehicleStats` types five readings a vehicle gateway reports without an add-on: `gps`,
`obdOdometerMeters`, `gpsOdometerMeters`, `obdEngineSeconds` and `faultCodes`.

## What is not covered

- **Writes.** No route creates, changes or deletes anything in Samsara.
- **Hours of service, inspections (DVIRs), maintenance, idling, routes, forms, documents,
  trailers, equipment, fuel and alerts.** Each can be added as one more resource.
- **Feeds.** The stats and locations feeds, and `trips` or `safetyEvents` without an `endTime`.
  Read a window from a checkpoint instead.
- **Webhooks.** Samsara posts alerts and event subscriptions signed with HMAC-SHA256 in
  `X-Samsara-Signature`. Receive them with a [webhook](https://docs.sixb.ai/connectors/webhooks)
  of your own.
- **The legacy v1 API**, such as `/v1/fleet/trips`. `trips` reads the same trips with the address
  each one started and ended in.
