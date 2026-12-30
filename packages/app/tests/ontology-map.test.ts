import { describe, expect, test } from "bun:test"
import {
  arrangeAreas,
  buildOntologyMap,
  linkNameSaysMore,
  type MapNode,
  type MapType,
} from "../src/pages/console/ontology/lib/ontology-map"

function type(
  id: string,
  folder: string | undefined,
  links: Record<string, string | string[]> = {},
  options: { readonly many?: readonly string[]; readonly extends?: string } = {}
): MapType {
  return {
    id,
    name: id.replace(/([a-z])([A-Z])/g, "$1 $2"),
    ...(folder ? { folder } : {}),
    ...(options.extends ? { extends: options.extends } : {}),
    links: Object.entries(links).map(([name, target]) => ({
      id: name,
      name,
      targetObjectTypeId: target,
      cardinality: options.many?.includes(name) ? "many" : "one",
    })),
  }
}

/** `Contract(Version Request(Signer))`: each type with those under it. */
function outline(nodes: readonly MapNode[]): string {
  return nodes
    .map((node) => (node.children.length ? `${node.label}(${outline(node.children)})` : node.label))
    .join(", ")
}

const contracts = [
  type("Contract", "contracts", { party: "Organization" }),
  type("ContractSignatureRequest", "contracts", { contract: "Contract" }),
  type("ContractSigner", "contracts", { request: "ContractSignatureRequest" }),
  type("NumberCounter", "contracts"),
  type("Organization", "network"),
]

describe("the ontology map", () => {
  test("puts each type under the one it belongs to, in its folder's area", () => {
    const { areas } = buildOntologyMap(contracts)

    expect(areas.map((area) => area.folder)).toEqual(["contracts", "network"])
    expect(outline(areas[0]?.roots ?? [])).toBe("Contract(Signature Request(Signer))")
    expect(outline(areas[0]?.alone ?? [])).toBe("Number Counter")
    // The only type of its area is never listed apart, linked or not.
    expect(outline(areas[1]?.roots ?? [])).toBe("Organization")
  })

  test("nests by what a type extends, then by the type that starts its name", () => {
    const { areas } = buildOntologyMap([
      type("Asset", "plant", { site: "Site" }),
      type("Pump", "plant", { site: "Site" }, { extends: "Asset" }),
      type("Site", "plant"),
      type("Meeting", "talks", { topics: "MeetingTopic" }, { many: ["topics"] }),
      type("MeetingTopic", "talks"),
    ])

    expect(outline(areas[0]?.roots ?? [])).toBe("Site(Asset(Pump))")
    expect(outline(areas[1]?.roots ?? [])).toBe("Meeting(Topic)")
  })

  // Removal proof: drop the `isUnder` check in parentsOf. Both types then sit under each other and
  // neither is on the map.
  test("keeps two types that link to each other", () => {
    const { areas } = buildOntologyMap([
      type("Order", "shop", { invoice: "Invoice" }),
      type("Invoice", "shop", { order: "Order" }),
    ])

    expect(outline(areas[0]?.roots ?? [])).toBe("Order(Invoice)")
  })

  test("drops an area's name from its types only as a whole", () => {
    const { areas } = buildOntologyMap([
      type("VoiceNote", "voice-notes"),
      type("VoiceNoteRequest", "voice-notes", { note: "VoiceNote" }),
      type("VoiceCall", "voice-notes", { to: "Person" }),
      type("Person", undefined),
    ])

    expect(outline(areas[0]?.roots ?? [])).toBe("Voice Note(Request), Voice Call")
  })

  test("reads every link, once for each type it may reach", () => {
    const { edges } = buildOntologyMap([
      type("Note", undefined, { about: ["Order", "Order", "Person", "Gone"], subject: "*" }),
      type("Order", undefined),
      type("Person", undefined),
    ])

    expect(edges.map((edge) => [edge.label, edge.to])).toEqual([
      ["About", "Order"],
      ["About", "Person"],
      ["Subject", undefined],
    ])
  })

  test("places every area once, and those that link to each other side by side", () => {
    const folders = ["a", "b", "c", "d", "e", "f"]
    const types = folders.flatMap((folder) => [
      type(`${folder}One`, folder),
      type(`${folder}Two`, folder, { one: `${folder}One` }),
    ])
    // `a` and `f` alone link to each other, many times over.
    const linked = Array.from({ length: 12 }, (_, index) =>
      type(`aMore${index}`, "a", { far: "fOne", near: "aOne" })
    )
    const all = [...types, ...linked]
    const map = buildOntologyMap(all)
    const columns = arrangeAreas(map, all, 4)

    expect(columns).toHaveLength(4)
    expect(
      columns
        .flat()
        .map((area) => area.folder)
        .sort()
    ).toEqual(folders)
    const columnOf = (folder: string) =>
      columns.findIndex((column) => column.some((area) => area.folder === folder))
    expect(Math.abs(columnOf("a") - columnOf("f"))).toBeLessThanOrEqual(1)
    expect(arrangeAreas(map, all, 4)).toEqual(columns)
  })

  test("names a link only when that says more than the type it reaches", () => {
    expect(linkNameSaysMore("Organization", "Organization")).toBe(false)
    expect(linkNameSaysMore("Threads", "Thread")).toBe(false)
    expect(linkNameSaysMore("Request", "Signature Request")).toBe(false)
    expect(linkNameSaysMore("Client contact", "Person")).toBe(true)
  })
})
