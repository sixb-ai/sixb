import type { SamsaraClient } from "../src"

/**
 * One row per Samsara operation the connector covers: the call, the request Samsara documents for
 * it, a response, and what the call returns.
 */
export interface Endpoint {
  name: string
  call(client: SamsaraClient): Promise<unknown>
  /** Relative to https://api.samsara.com/. */
  path: string
  query?: Record<string, string>
  response: unknown
  result: unknown
}

const VEHICLE = "212014918732717"
const DRIVER = "45821"
const ADDRESS = "9013"
const TAG = "3914"

const START = "2026-12-08T05:00:00Z"
const END = "2026-12-15T05:00:00Z"

const pagination = { endCursor: "cursor-2", hasNextPage: true }

const organization = { id: "53729", name: "Harbor Sweeping Co." }

const vehicle = {
  id: VEHICLE,
  name: "12 LS",
  vin: "1HTMMAAM0EH000001",
  make: "CHEVROLET",
  model: "SILVERADO HD",
  year: "2023",
  gateway: { model: "VG54NA", serial: "GABC-DEF-GHJ" },
  tags: [{ id: TAG, name: "Parking Lot Sweepers" }],
  externalIds: { "samsara.vin": "1HTMMAAM0EH000001" },
  createdAtTime: "2024-10-17T19:21:52Z",
}

const driver = {
  id: DRIVER,
  name: "Sam Rivera",
  username: "srivera",
  driverActivationStatus: "active",
  staticAssignedVehicle: { id: VEHICLE, name: "12 LS" },
}

const tag = { id: TAG, name: "Parking Lot Sweepers", vehicles: [{ id: VEHICLE, name: "12 LS" }] }

const address = {
  id: ADDRESS,
  name: "Riverside Plaza",
  formattedAddress: "100 Main St, Springfield, NY 12000",
  geofence: {
    polygon: {
      vertices: [
        { latitude: 41.59, longitude: -73.9 },
        { latitude: 41.6, longitude: -73.91 },
        { latitude: 41.58, longitude: -73.92 },
      ],
    },
  },
  tags: [{ id: TAG, name: "Parking Lot Sweepers" }],
}

const trip = {
  asset: { id: VEHICLE, name: "12 LS", type: "vehicle" },
  completionStatus: "completed",
  tripStartTime: "2026-12-10T03:02:54Z",
  tripEndTime: "2026-12-10T03:47:06Z",
  startLocation: { latitude: 41.59, longitude: -74.28, headingDegrees: 0, geofence: { id: "0" } },
  endLocation: {
    latitude: 41.52,
    longitude: -74.11,
    headingDegrees: 90,
    geofence: { id: ADDRESS },
  },
  finalDistanceMeters: 18607,
  createdAtTime: "2026-12-10T03:04:22Z",
  updatedAtTime: "2026-12-10T03:52:52Z",
}

const assignment = {
  driver: { id: DRIVER, name: "Sam Rivera" },
  vehicle: { id: VEHICLE, name: "12 LS" },
  startTime: "2026-12-10T02:36:13Z",
  endTime: "2026-12-10T10:39:36Z",
  isPassenger: false,
  assignmentType: "HOS",
}

const snapshot = {
  id: VEHICLE,
  name: "12 LS",
  obdOdometerMeters: { time: "2026-12-15T02:32:39Z", value: 182004000 },
  obdEngineSeconds: { time: "2026-12-15T02:32:39Z", value: 20112000 },
}

const history = {
  id: VEHICLE,
  name: "12 LS",
  obdEngineSeconds: [
    { time: "2026-12-15T02:32:39Z", value: 20112000 },
    { time: "2026-12-15T02:35:39Z", value: 20112180 },
  ],
}

const safetyEvent = {
  id: "3f6a1c2e-8b4d-4e5f-9a7b-1c2d3e4f5a6b",
  asset: { id: VEHICLE },
  driver: { id: DRIVER },
  startMs: "2026-12-15T02:44:15Z",
  endMs: "2026-12-15T02:45:38Z",
  location: { latitude: 41.5, longitude: -74.1, headingDegrees: 180 },
  behaviorLabels: [{ label: "MobileUsage", source: "automated" }],
  contextLabels: [],
  eventState: "needsReview",
  maxAccelerationGForce: 0,
  inboxEventUrl: "https://cloud.samsara.com/o/1/fleet/safety/event_review",
  incidentReportUrl: "https://cloud.samsara.com/o/1/fleet/reports/safety",
  createdAtTime: "2026-12-15T02:46:23Z",
  updatedAtTime: "2026-12-15T02:46:23Z",
}

/** A record route answers `{ data: record }`, and the call resolves with the record. */
function record(value: unknown) {
  return { response: { data: value }, result: value }
}

/** A list route answers a page, and the call resolves with the page as it came. */
function listed(value: unknown) {
  return { response: { data: [value], pagination }, result: { data: [value], pagination } }
}

export const ENDPOINTS: Endpoint[] = [
  {
    name: "organization.get",
    call: (client) => client.organization.get(),
    path: "me",
    ...record(organization),
  },

  {
    name: "vehicles.list",
    call: (client) => client.vehicles.list(),
    path: "fleet/vehicles",
    ...listed(vehicle),
  },
  {
    name: "vehicles.list with every filter",
    call: (client) =>
      client.vehicles.list({
        limit: 100,
        after: "cursor-1",
        tagIds: [TAG, "3915"],
        parentTagIds: ["1"],
        updatedAfterTime: new Date(START),
        createdAfterTime: "2024-01-01T00:00:00-05:00",
      }),
    path: "fleet/vehicles",
    query: {
      limit: "100",
      after: "cursor-1",
      tagIds: `${TAG},3915`,
      parentTagIds: "1",
      updatedAfterTime: "2026-12-08T05:00:00.000Z",
      createdAfterTime: "2024-01-01T00:00:00-05:00",
    },
    ...listed(vehicle),
  },
  {
    name: "vehicles.get",
    call: (client) => client.vehicles.get(VEHICLE),
    path: `fleet/vehicles/${VEHICLE}`,
    ...record(vehicle),
  },
  {
    name: "vehicles.get by external id",
    call: (client) => client.vehicles.get("samsara.vin:1HTMMAAM0EH000001"),
    path: "fleet/vehicles/samsara.vin:1HTMMAAM0EH000001",
    ...record(vehicle),
  },

  {
    name: "drivers.list",
    call: (client) => client.drivers.list(),
    path: "fleet/drivers",
    ...listed(driver),
  },
  {
    name: "drivers.list with every filter",
    call: (client) =>
      client.drivers.list({
        driverActivationStatus: "deactivated",
        limit: 512,
        tagIds: [TAG],
        parentTagIds: ["1"],
        updatedAfterTime: START,
        createdAfterTime: END,
      }),
    path: "fleet/drivers",
    query: {
      driverActivationStatus: "deactivated",
      limit: "512",
      tagIds: TAG,
      parentTagIds: "1",
      updatedAfterTime: START,
      createdAfterTime: END,
    },
    ...listed(driver),
  },
  {
    name: "drivers.get",
    call: (client) => client.drivers.get(DRIVER),
    path: `fleet/drivers/${DRIVER}`,
    ...record(driver),
  },

  {
    name: "tags.list",
    call: (client) => client.tags.list({ limit: 10 }),
    path: "tags",
    query: { limit: "10" },
    ...listed(tag),
  },

  {
    name: "addresses.list",
    call: (client) =>
      client.addresses.list({ tagIds: [TAG], parentTagIds: ["1"], createdAfterTime: START }),
    path: "addresses",
    query: { tagIds: TAG, parentTagIds: "1", createdAfterTime: START },
    ...listed(address),
  },
  {
    name: "addresses.get",
    call: (client) => client.addresses.get(ADDRESS),
    path: `addresses/${ADDRESS}`,
    ...record(address),
  },

  {
    name: "trips.list",
    call: (client) => client.trips.list({ ids: [VEHICLE], startTime: START, endTime: END }),
    path: "trips/stream",
    query: { ids: VEHICLE, startTime: START, endTime: END },
    ...listed(trip),
  },
  {
    name: "trips.list with every option",
    call: (client) =>
      client.trips.list({
        ids: [VEHICLE, "212014918732718"],
        startTime: START,
        endTime: END,
        queryBy: "tripStartTime",
        completionStatus: "completed",
        includeAsset: true,
        after: "cursor-1",
      }),
    path: "trips/stream",
    query: {
      ids: `${VEHICLE},212014918732718`,
      startTime: START,
      endTime: END,
      queryBy: "tripStartTime",
      completionStatus: "completed",
      includeAsset: "true",
      after: "cursor-1",
    },
    ...listed(trip),
  },

  {
    name: "driverVehicleAssignments.list",
    call: (client) => client.driverVehicleAssignments.list({ filterBy: "drivers" }),
    path: "fleet/driver-vehicle-assignments",
    query: { filterBy: "drivers" },
    ...listed(assignment),
  },
  {
    name: "driverVehicleAssignments.list with every filter",
    call: (client) =>
      client.driverVehicleAssignments.list({
        filterBy: "vehicles",
        startTime: START,
        endTime: END,
        driverIds: [DRIVER, "payroll:4841"],
        vehicleIds: [VEHICLE],
        driverTagIds: [TAG],
        vehicleTagIds: [TAG],
        assignmentType: "static",
      }),
    path: "fleet/driver-vehicle-assignments",
    query: {
      filterBy: "vehicles",
      startTime: START,
      endTime: END,
      driverIds: `${DRIVER},payroll:4841`,
      vehicleIds: VEHICLE,
      driverTagIds: TAG,
      vehicleTagIds: TAG,
      assignmentType: "static",
    },
    ...listed(assignment),
  },

  {
    name: "vehicleStats.snapshot",
    call: (client) =>
      client.vehicleStats.snapshot({
        types: ["obdOdometerMeters", "obdEngineSeconds"],
        vehicleIds: [VEHICLE],
        tagIds: [TAG],
        parentTagIds: ["1"],
        time: END,
      }),
    path: "fleet/vehicles/stats",
    query: {
      types: "obdOdometerMeters,obdEngineSeconds",
      vehicleIds: VEHICLE,
      tagIds: TAG,
      parentTagIds: "1",
      time: END,
    },
    ...listed(snapshot),
  },
  {
    name: "vehicleStats.history",
    call: (client) =>
      client.vehicleStats.history({
        types: ["obdEngineSeconds"],
        startTime: START,
        endTime: END,
        vehicleIds: [VEHICLE],
      }),
    path: "fleet/vehicles/stats/history",
    query: { types: "obdEngineSeconds", startTime: START, endTime: END, vehicleIds: VEHICLE },
    ...listed(history),
  },

  {
    name: "safetyEvents.list",
    call: (client) => client.safetyEvents.list({ startTime: START, endTime: END }),
    path: "safety-events/stream",
    query: { startTime: START, endTime: END },
    ...listed(safetyEvent),
  },
  {
    name: "safetyEvents.list with every filter",
    call: (client) =>
      client.safetyEvents.list({
        startTime: START,
        endTime: END,
        queryByTimeField: "createdAtTime",
        assetIds: [VEHICLE],
        driverIds: [DRIVER],
        tagIds: [TAG],
        behaviorLabels: ["MobileUsage", "NoSeatbelt"],
        eventStates: ["needsReview", "coached"],
        includeAsset: true,
        includeDriver: true,
        includeVgOnlyEvents: false,
      }),
    path: "safety-events/stream",
    query: {
      startTime: START,
      endTime: END,
      queryByTimeField: "createdAtTime",
      assetIds: VEHICLE,
      driverIds: DRIVER,
      tagIds: TAG,
      behaviorLabels: "MobileUsage,NoSeatbelt",
      eventStates: "needsReview,coached",
      includeAsset: "true",
      includeDriver: "true",
      includeVgOnlyEvents: "false",
    },
    ...listed(safetyEvent),
  },
]
