import {
  defineGroup,
  defineObjectType,
  groupRef,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"

const Ticket = defineObjectType({
  id: "Ticket",
  name: "Ticket",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("team", ref.group(), { nullable: true }),
    prop("sharedWith", { type: "array", items: ref.group() }),
  ],
})

const storage = new InMemoryStorage()

function project(groupIds: readonly string[]): SixbHost {
  return new SixbHost({
    id: "removed-group-project",
    ontology: [Ticket],
    groups: groupIds.map((id) => defineGroup(id)),
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
}

// Tickets written while the project still had its field team, which the code below renames.
const tickets = createTestSixb(project(["support", "field"])).objects(Ticket)
await tickets.upsert({ properties: { id: "t1", team: groupRef("field") } })
await tickets.upsert({ properties: { id: "t2", team: groupRef("field") } })
await tickets.upsert({
  properties: {
    id: "t3",
    team: groupRef("support"),
    sharedWith: [groupRef("support"), groupRef("field")],
  },
})

export default project(["support", "field-service"])
