import { describe, expect, test } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import { createSessionCredential } from "@sixb/core/internal/auth"
import { createTestSixb } from "@sixb/core/testing"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", {
      required: true,
      query: { searchable: true, text: true },
    }),
  ],
  search: { title: "name", defaultText: ["name"] },
})

const Contact = defineObjectType({
  id: "Contact",
  name: "Contact",
  properties: [
    prop("id", "string", { required: true, primary: true }),
    prop("name", "string", { required: true, query: { searchable: true, text: true } }),
    prop("email", "string", { query: { searchable: true, text: true } }),
  ],
  search: { title: "name", defaultText: ["name", "email"] },
})

const invoiceViewers = defineGroup("invoice-viewers")
const invoiceViewer = defineRole("invoice.viewer", {
  grantedTo: [invoiceViewers],
  grants: [can.view(Invoice), can.view(Contact)],
})

function createApp() {
  const storage = new InMemoryStorage()
  const sixb = new SixbHost({
    id: "object-search-tests",
    ontology: [Invoice, Contact],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    groups: [invoiceViewers],
    roles: [invoiceViewer],
    auth: { id: "test", kind: "dev" },
  })
  const app = createSixbApi(
    new SixbServer({ host: sixb, quiet: true, browser: createTestBrowserPolicy() })
  )
  return { app, sixb, storage }
}

async function seedSession(storage: InMemoryStorage, userId: string, groupIds: readonly string[]) {
  const credential = createSessionCredential(`ses_${userId}`)
  await storage.auth.users.create({
    id: userId,
    projectId: "object-search-tests",
    email: `${userId}@acme.com`,
  })
  for (const groupId of groupIds) {
    await storage.auth.groupMemberships.upsert({
      projectId: "object-search-tests",
      userId,
      groupId,
      source: "manual",
    })
  }
  await storage.auth.sessions.create({
    id: credential.sessionId,
    projectId: "object-search-tests",
    userId,
    strategyId: "test",
    tokenHash: credential.tokenHash,
    createdAt: new Date("2026-06-27T10:00:00.000Z"),
    expiresAt: new Date("2099-06-27T10:00:00.000Z"),
  })
  return { cookie: `sixb_session_app=${credential.cookieValue}` }
}

describe("object search routes", () => {
  test("searches visible objects by text and primary id, and hides them from others", async () => {
    const { app, sixb, storage } = createApp()
    const viewer = await seedSession(storage, "usr_viewer", [invoiceViewers.id])
    const hidden = await seedSession(storage, "usr_hidden", [])
    await createTestSixb(sixb)
      .objects(Invoice)
      .upsert({
        properties: { id: "inv-123", name: "July maintenance" },
      })
    const search = (q: string, headers: Record<string, string>) =>
      app.fetch(new Request(`http://localhost/api/objects/search?q=${q}`, { headers }))

    for (const q of ["maintenance", "inv-1"]) {
      const response = await search(q, viewer)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        items: [
          {
            ref: { objectTypeId: "Invoice", primaryId: "inv-123" },
            label: "Invoice: July maintenance (inv-123)",
            title: "July maintenance",
          },
        ],
      })
    }

    const response = await search("inv-1", hidden)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [] })
  })

  // Guard proof: drop the sort in searchObjects; the invoice comes first, as its type is listed
  // first and answers first.
  test("ranks a name that starts with the words above one that only contains them", async () => {
    const { app, sixb, storage } = createApp()
    const viewer = await seedSession(storage, "usr_viewer", [invoiceViewers.id])
    const objects = createTestSixb(sixb)
    await objects
      .objects(Invoice)
      .upsert({ properties: { id: "inv-1", name: "Redundant filters" } })
    await objects.objects(Contact).upsert({
      properties: { id: "c-2", name: "Jordan Danforth", email: "jordan@example.com" },
    })
    await objects.objects(Contact).upsert({
      properties: { id: "c-1", name: "Dana Reyes", email: "dana@example.com" },
    })

    const response = await app.fetch(
      new Request("http://localhost/api/objects/search?q=dan", { headers: viewer })
    )

    expect(await response.json()).toEqual({
      items: [
        {
          ref: { objectTypeId: "Contact", primaryId: "c-1" },
          label: "Contact: Dana Reyes (c-1)",
          title: "Dana Reyes",
          detail: "dana@example.com",
        },
        {
          ref: { objectTypeId: "Contact", primaryId: "c-2" },
          label: "Contact: Jordan Danforth (c-2)",
          title: "Jordan Danforth",
          detail: "jordan@example.com",
        },
        {
          ref: { objectTypeId: "Invoice", primaryId: "inv-1" },
          label: "Invoice: Redundant filters (inv-1)",
          title: "Redundant filters",
        },
      ],
    })
  })

  test("keeps to one type, and lists it without words", async () => {
    const { app, sixb, storage } = createApp()
    const viewer = await seedSession(storage, "usr_viewer", [invoiceViewers.id])
    const objects = createTestSixb(sixb)
    await objects.objects(Invoice).upsert({ properties: { id: "inv-1", name: "Dana's invoice" } })
    await objects.objects(Contact).upsert({ properties: { id: "c-1", name: "Dana Reyes" } })
    await objects.objects(Contact).upsert({ properties: { id: "c-2", name: "Jordan Lee" } })
    const search = async (params: string) => {
      const response = await app.fetch(
        new Request(`http://localhost/api/objects/search?${params}`, { headers: viewer })
      )
      const body = (await response.json()) as { items: { ref: { primaryId: string } }[] }
      return body.items.map((item) => item.ref.primaryId).sort()
    }

    expect(await search("q=dana&objectTypeId=Contact")).toEqual(["c-1"])
    expect(await search("objectTypeId=Contact")).toEqual(["c-1", "c-2"])
    expect(await search("q=&objectTypeId=Contact")).toEqual(["c-1", "c-2"])
    expect(await search("objectTypeId=Missing")).toEqual([])
  })

  test("asks for words or a type", async () => {
    const { app, storage } = createApp()
    const viewer = await seedSession(storage, "usr_viewer", [invoiceViewers.id])

    const response = await app.fetch(
      new Request("http://localhost/api/objects/search?q=", { headers: viewer })
    )

    expect(response.status).toBe(400)
  })
})
