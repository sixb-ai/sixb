import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { posix } from "node:path"
import {
  defineMarking,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  link,
  prop,
  SixbHost,
} from "@sixb/core"
import type { ArtifactKind } from "@sixb/core/artifacts"
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import { BUILT_IN_SKILLS } from "../src/skills/built-in"

// The finished artifacts the sixb-artifacts skill points at: each publishes, and works, as it is.

const financial = defineMarking("financial")

const Customer = defineObjectType({
  id: "Customer",
  name: "Customer",
  properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
})

/** The invoices the skill's live sheet example reads. */
const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("number", "string"),
    prop("status", "string", { query: { searchable: true, filterable: true } }),
    prop("dueDate", "date", { query: { searchable: true, sortable: true } }),
    prop("amount", "double", { markings: [financial] }),
    prop("paid", "double"),
  ],
  links: [link("customer", Customer, { cardinality: "one" })],
})

/** The project, as someone who reads its invoices, amounts included. */
function invoiceReader() {
  const host = new SixbHost({
    id: "artifact-examples",
    ontology: [Customer, Invoice],
    markings: [financial],
    storage: new InMemoryStorage(),
    blobStorage: new InMemoryBlobStorage(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
  })
  const { artifacts } = bindRequestExecution(host, {
    request: new Request("http://localhost/test"),
    authorization: {
      type: "principal",
      credential: { type: "session", id: "session" },
      context: {
        principal: { type: "user", id: "usr_ava" },
        sessionId: "session",
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), "view:object": new Set(["Invoice", "Customer"]) },
        clearances: new Set([financial.id]),
      },
    },
  })
  return { artifacts, blobStorage: host.blobStorage }
}

describe("the sixb-artifacts skill's examples", () => {
  test("publish as they are", async () => {
    // The skill describes what the publisher accepts; its examples prove it.
    const { artifacts, blobStorage } = invoiceReader()
    const skill = BUILT_IN_SKILLS.find((candidate) => candidate.name === "sixb-artifacts")
    const files = new Map(
      (skill?.files ?? [])
        .filter((file) => file.path.startsWith("examples/"))
        .map((file) => [file.path, String(file.contents)])
    )
    const directories = [
      ...new Set([...files.keys()].map((path) => path.split("/").slice(0, 3).join("/"))),
    ]
    expect(directories).toEqual([
      "examples/document/operations-review",
      "examples/document/incident-report",
      "examples/document/service-proposal",
      "examples/slides/q3-review",
      "examples/slides/launch-plan",
      "examples/sheet/service-metrics",
      "examples/sheet/parts-inventory",
      "examples/sheet/overdue-invoices",
      "examples/page/fleet-planner",
      "examples/page/service-explorer",
      "examples/page/dispatch-board",
      "examples/page/collections-desk",
      "examples/canvas/onboarding-flow",
      "examples/canvas/retro",
      "examples/video/launch-teaser",
    ])
    // A video's example leaves out its recordings: a stand-in for each one it plays.
    const teaser = "examples/video/launch-teaser"
    for (const recording of ["media/dispatch.mp4", "media/music.m4a"]) {
      files.set(`${teaser}/${recording}`, "a recording")
    }
    // slides.md says the decks use its layouts and classes alone; a legend's swatch is one.
    const decks = [...files].filter(
      ([path]) => path.startsWith("examples/slides/") && path.endsWith(".html")
    )
    expect(decks).toHaveLength(2)
    for (const [, deck] of decks) {
      expect(deck).not.toMatch(/<style|style="(?!--swatch:)/)
    }
    for (const directory of directories) {
      const kind = directory.split("/")[1] as ArtifactKind
      const published = await artifacts.create({
        kind,
        title: directory,
        files: await Promise.all(
          [...files]
            .filter(([path]) => path.startsWith(`${directory}/`))
            .map(async ([path, text]) => ({
              path: path.slice(directory.length + 1),
              file: await blobStorage.put({
                body: new TextEncoder().encode(text),
                fileName: posix.basename(path),
              }),
            }))
        ),
      })
      expect(published.artifact.kind).toBe(kind)
      // A live sheet's query is run as its author, who reads the invoices and their amounts.
      expect(published.warnings).toEqual([])
    }
  })
})

describe("the sixb-artifacts skill's live page", () => {
  afterEach(() => setSystemTime())

  test("shows a value the reader may not see as locked, and totals nothing over it", async () => {
    // The page example the Agent copies for live rows: an amount the reader isn't cleared for is
    // in the row's `redactions`, not its `properties`. Reproduce by computing collections-desk's
    // outstanding amount as `(amount ?? 0) - (paid ?? 0)` for every row again: the tile adds the
    // hidden amount as 0, and its row reads $0.
    const skill = BUILT_IN_SKILLS.find((candidate) => candidate.name === "sixb-artifacts")
    const html = String(
      skill?.files.find((file) => file.path === "examples/page/collections-desk/index.html")
        ?.contents
    )
    const script = /<script type="module">([\s\S]*)<\/script>/.exec(html)?.[1] ?? ""
    const page = fakePage()

    const invoice = (number: string, properties: Record<string, unknown>) => ({
      primaryId: number,
      objectTypeId: "Invoice",
      properties: { number, dueDate: "2026-09-01", paid: 0, ...properties },
    })
    const objects = [
      invoice("INV-1", { amount: 1000 }),
      { ...invoice("INV-2", {}), redactions: { amount: { reason: "missing_clearance" } } },
    ]
    const sixb = { query: async () => ({ kind: "objects", objects, total: 2, truncated: false }) }

    setSystemTime(new Date("2026-10-23T12:00:00.000Z"))
    const run = Object.getPrototypeOf(async () => {}).constructor("sixb", "document", script)
    await run(sixb, page.document)

    const money = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 0,
    })
    expect(page.byId("outstanding").textContent).toBe("Locked")
    expect(page.byId("outstanding-locked").textContent).toBe(
      "You don't have permission to see Amount"
    )
    expect(page.byId("rows").children.map((row) => row.children.at(-1)?.textContent)).toEqual([
      money.format(1000),
      "Locked",
    ])
    // What reads no amount still counts every row.
    expect(page.byId("count").textContent).toBe("2")
  })
})

/** Just enough of a document for the example's script: elements by id, and the age chips. */
function fakePage() {
  class Element {
    textContent = ""
    className = ""
    title = ""
    innerHTML = ""
    value = ""
    children: Element[] = []
    readonly classes = new Set<string>()
    readonly classList = {
      add: (name: string) => this.classes.add(name),
      remove: (name: string) => this.classes.delete(name),
      contains: (name: string) => this.classes.has(name),
      toggle: (name: string, on: boolean) =>
        on ? this.classes.add(name) : this.classes.delete(name),
    }
    append(child: Element) {
      this.children.push(child)
    }
    replaceChildren(...children: Element[]) {
      this.children = children
    }
    addEventListener() {}
  }

  const elements = new Map<string, Element>()
  const byId = (id: string) => {
    const known = elements.get(id) ?? new Element()
    elements.set(id, known)
    return known
  }
  const chip = Object.assign(new Element(), { value: "0" })
  const document = {
    querySelector: (selector: string) =>
      selector.startsWith("#") ? byId(selector.slice(1)) : chip,
    querySelectorAll: () => [chip],
    createElement: () => new Element(),
  }
  return { document, byId }
}
