import { expect, test } from "bun:test"
import { natsEndpoints } from "../src/connection"
import { NatsBroker } from "../src/nats-broker"

// A branch's sandbox reaches production's broker only where the broker declares it connects: a
// branch shares production's NATS, under its own subjects. Guard check: set `endpoints` to `[]` in
// `NatsBroker`'s constructor.

test("says where each of its servers is, by host and port", async () => {
  const broker = new NatsBroker({
    connection: { servers: ["tls://nats-1.shop.internal:4443", "nats-2.shop.internal"] },
  })

  try {
    expect(broker.endpoints).toEqual([
      { name: "NATS", url: "nats-1.shop.internal:4443" },
      { name: "NATS", url: "nats-2.shop.internal:4222" },
    ])
  } finally {
    await broker.close()
  }
})

test("reads servers as the NATS client does", () => {
  expect(natsEndpoints(undefined)).toEqual(["127.0.0.1:4222"])
  expect(natsEndpoints("nats://10.0.0.9")).toEqual(["10.0.0.9:4222"])
})
