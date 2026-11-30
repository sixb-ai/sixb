import { describe, expect, test } from "bun:test"
import { can, defineGroup, defineObjectType, defineRole, link, prop, SixbHost } from "../src"
import { exportSnapshot, hostSnapshotSource } from "../src/snapshots"
import { createTestSixb } from "../src/testing"
import { readAll } from "./helpers/snapshot-desk"
import { createTestRuntimeDeps } from "./test-runtime-deps"

// What a snapshot takes besides objects and properties, whoever it is taken for: links to a type
// they cannot read.

const projectId = "snapshot-boundaries"

const Vault = defineObjectType({
  id: "vault",
  name: "Vault",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const Site = defineObjectType({
  id: "site",
  name: "Site",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const Sensor = defineObjectType({
  id: "sensor",
  name: "Sensor",
  properties: [prop("id", "string", { required: true, primary: true })],
  links: [link("site", Site, { cardinality: "one" }), link("vault", Vault, { cardinality: "one" })],
})

// Operators read sensors and sites, never a vault.
const operators = defineGroup("operators")
const roles = [
  defineRole("operators", { grantedTo: [operators], grants: [can.view([Sensor, Site])] }),
]

async function operatorSnapshot() {
  const host = new SixbHost({
    id: projectId,
    ontology: [Vault, Site, Sensor],
    groups: [operators],
    roles,
    ...createTestRuntimeDeps(),
  })
  const trusted = createTestSixb(host)
  await host.storage.auth?.users.create({ projectId, id: "usr_ops", email: "ops@example.com" })
  await host.storage.auth?.groupMemberships.upsert({
    projectId,
    userId: "usr_ops",
    groupId: operators.id,
    source: "manual",
  })

  await trusted.objects(Site).upsert({ properties: { id: "site-1" } })
  await trusted.objects(Vault).upsert({ properties: { id: "vault-1" } })
  await trusted.objects(Sensor).upsert({ properties: { id: "sensor-1" } })
  const sensor = trusted.objects(Sensor).byId("sensor-1")
  await sensor.link(Sensor.l.site, { objectTypeId: Site.id, primaryId: "site-1" })
  await sensor.link(Sensor.l.vault, { objectTypeId: Vault.id, primaryId: "vault-1" })

  const { records } = await readAll(
    exportSnapshot(hostSnapshotSource(host), { takenBy: { type: "user", id: "usr_ops" } })
  )
  return records
}

describe("a snapshot taken for someone who reads less", () => {
  // Reproduce: read the export through a principal scope for `takenBy`, with the operators'
  // groups, in takeSnapshot: the link to the vault stays in production.
  test("takes the links to a type they cannot read", async () => {
    const links = (await operatorSnapshot()).flatMap((record) =>
      record.kind === "links" ? record.rows.map((row) => `${row[1]}:${row[3]}`) : []
    )

    expect(links.sort()).toEqual(["site:site-1", "vault:vault-1"])
  })
})
