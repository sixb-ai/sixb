/**
 * End-to-end check against the real Samsara API.
 *
 * Not part of `bun test`: it needs a live token. Run it directly:
 *
 *     SAMSARA_API_TOKEN="…" bun connectors/samsara/tests/samsara.e2e.ts
 *
 * Reads only, as the connector does. The token needs the read scopes the README lists; a route
 * the organization's plan does not include answers 403 and is reported, not failed.
 */
import { SamsaraApiError, samsara } from "../src"

const token = process.env.SAMSARA_API_TOKEN
if (!token) {
  console.log("[samsara e2e] Skipped: set SAMSARA_API_TOKEN to run.")
  process.exit(0)
}

const client = await samsara({ token }).connect({
  projectId: "e2e",
  connectorId: "samsara",
  signal: new AbortController().signal,
})

let failures = 0

function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ✓ ${label}`)
    return
  }

  failures += 1
  console.log(`  ✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = []
  for await (const item of items) collected.push(item)

  return collected
}

/** A route the plan does not license answers 403, which says nothing about the connector. */
async function licensed(label: string, read: () => Promise<void>) {
  try {
    await read()
  } catch (error) {
    if (error instanceof SamsaraApiError && error.status === 403) {
      console.log(`  - ${label}: not licensed for this organization (${error.message})`)
      return
    }

    failures += 1
    console.log(`  ✗ ${label} — ${String(error)}`)
  }
}

const now = new Date()
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000)

console.log("\norganization")
const organization = await client.organization.get()
check("get returns the token's organization", Boolean(organization.id && organization.name))

console.log("\nvehicles")
const vehicles = await collect(client.vehicles.listAll())
check("listAll returns vehicles", vehicles.length > 0, vehicles.length)
const firstVehicles = await client.vehicles.list({ limit: 5 })
check("list honors limit", firstVehicles.data.length <= 5, firstVehicles.data.length)
const walked = await collect(client.vehicles.listAll({ limit: 5 }))
check(
  "listAll over pages of 5 finds the same vehicles",
  walked
    .map((vehicle) => vehicle.id)
    .sort()
    .join() ===
    vehicles
      .map((vehicle) => vehicle.id)
      .sort()
      .join(),
  { pages: walked.length, all: vehicles.length }
)
const vehicle = vehicles.find((candidate) => candidate.vin) ?? vehicles[0]
if (vehicle) {
  check("get returns the vehicle", (await client.vehicles.get(vehicle.id)).id === vehicle.id)
  if (vehicle.vin) {
    const byVin = await client.vehicles.get(`samsara.vin:${vehicle.vin}`)
    check("get by external id returns the vehicle", byVin.vin === vehicle.vin)
  }
}
const updated = await client.vehicles.list({ updatedAfterTime: now })
check("a time filter is applied", updated.data.length < vehicles.length, updated.data.length)

console.log("\ndrivers")
const active = await collect(client.drivers.listAll())
const deactivated = await collect(client.drivers.listAll({ driverActivationStatus: "deactivated" }))
check("listAll returns active drivers", active.length > 0, active.length)
check(
  "driverActivationStatus selects deactivated drivers",
  deactivated.every((driver) => driver.driverActivationStatus === "deactivated"),
  deactivated.length
)
const driver = active[0]
if (driver) check("get returns the driver", (await client.drivers.get(driver.id)).id === driver.id)

console.log("\ntags")
const tags = await collect(client.tags.listAll())
check(
  "listAll returns tags with names",
  tags.every((tag) => Boolean(tag.id && tag.name)),
  tags.length
)

console.log("\naddresses")
const addresses = await collect(client.addresses.listAll())
check("listAll returns addresses", addresses.length > 0, addresses.length)
check(
  "every address has a geofence",
  addresses.every((address) => Boolean(address.geofence.polygon || address.geofence.circle))
)
const address = addresses[0]
if (address)
  check("get returns the address", (await client.addresses.get(address.id)).id === address.id)

console.log("\ntrips")
const ids = vehicles.slice(0, 50).map((candidate) => candidate.id)
const trips = await collect(
  client.trips.listAll({ ids, startTime: hoursAgo(48), endTime: now, includeAsset: true })
)
check("listAll returns the last two days' trips", trips.length > 0, trips.length)
check(
  "includeAsset names each trip's vehicle",
  trips.every((trip) => Boolean(trip.asset.name))
)
const addressIds = new Set(addresses.map((candidate) => candidate.id))
const inGeofence = trips.filter((trip) => (trip.endLocation?.geofence?.id ?? "0") !== "0")
check(
  "a trip's end geofence is an address of the address book",
  inGeofence.every((trip) => addressIds.has(trip.endLocation?.geofence?.id ?? "")),
  { trips: trips.length, endingInAGeofence: inGeofence.length }
)
const started = await collect(
  client.trips.listAll({
    ids,
    startTime: hoursAgo(48),
    endTime: now,
    queryBy: "tripStartTime",
    completionStatus: "completed",
  })
)
check(
  "queryBy and completionStatus are applied",
  started.every(
    (trip) => trip.completionStatus === "completed" && new Date(trip.tripStartTime) >= hoursAgo(48)
  ),
  started.length
)

console.log("\ndriver-vehicle assignments")
const assignments = await collect(
  client.driverVehicleAssignments.listAll({
    filterBy: "vehicles",
    startTime: hoursAgo(72),
    endTime: now,
  })
)
check(
  "listAll returns the last three days' assignments",
  assignments.length > 0,
  assignments.length
)
check(
  "each names a driver and a vehicle",
  assignments.every((assignment) => Boolean(assignment.driver.id && assignment.vehicle.id))
)
const assigned = assignments[0]?.driver
if (assigned) {
  const forOne = await collect(
    client.driverVehicleAssignments.listAll({
      filterBy: "drivers",
      driverIds: [assigned.id],
      startTime: hoursAgo(72),
      endTime: now,
    })
  )
  check(
    "driverIds is applied",
    forOne.length > 0 && forOne.every((assignment) => assignment.driver.id === assigned.id),
    forOne.length
  )
}

console.log("\nvehicle stats")
await licensed("snapshot", async () => {
  const snapshots = await collect(
    client.vehicleStats.snapshotAll({ types: ["gps", "obdOdometerMeters", "obdEngineSeconds"] })
  )
  check("snapshotAll returns a reading per vehicle", snapshots.length > 0, snapshots.length)
  check(
    "gps readings carry a position and a time",
    snapshots.every(
      (snapshot) => !snapshot.gps || Boolean(snapshot.gps.time && snapshot.gps.latitude)
    )
  )

  const faults = await collect(
    client.vehicleStats.snapshotAll({ types: ["faultCodes", "gpsOdometerMeters"] })
  )
  check(
    "fault codes are read",
    faults.some((snapshot) => snapshot.faultCodes),
    faults.length
  )
})
await licensed("history", async () => {
  const histories = await collect(
    client.vehicleStats.historyAll({
      types: ["obdEngineSeconds"],
      startTime: hoursAgo(6),
      endTime: now,
    })
  )
  const readings = histories.flatMap((history) => history.obdEngineSeconds ?? [])
  check("historyAll returns engine-hour readings", readings.length > 0, readings.length)
  check(
    "readings fall within the window",
    readings.every((reading) => new Date(reading.time) >= hoursAgo(6))
  )
})

console.log("\nsafety events")
await licensed("stream", async () => {
  const events = await collect(
    client.safetyEvents.listAll({
      startTime: hoursAgo(24 * 14),
      endTime: now,
      includeAsset: true,
      includeDriver: true,
    })
  )
  check("listAll returns the last two weeks' events", events.length > 0, events.length)
  check(
    "each has a state and its labels",
    events.every((event) => Boolean(event.eventState) && Array.isArray(event.behaviorLabels))
  )

  const label = events.flatMap((event) => event.behaviorLabels).find((entry) => entry.label)?.label
  if (label) {
    const labeled = await collect(
      client.safetyEvents.listAll({
        startTime: hoursAgo(24 * 14),
        endTime: now,
        behaviorLabels: [label],
      })
    )
    check(
      `behaviorLabels selects ${label} events`,
      labeled.length > 0 &&
        labeled.every((event) => event.behaviorLabels.some((entry) => entry.label === label)),
      labeled.length
    )
  }
})

console.log("\nerrors")
try {
  await client.vehicles.get("0")
  check("an unknown vehicle is refused", false)
} catch (error) {
  check(
    "an unknown vehicle answers a SamsaraApiError with Samsara's request id",
    error instanceof SamsaraApiError && error.status >= 400 && Boolean(error.requestId),
    error instanceof SamsaraApiError
      ? { status: error.status, message: error.message }
      : String(error)
  )
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.")
process.exit(failures ? 1 : 0)
