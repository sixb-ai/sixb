import { expect, test } from "bun:test"
import IORedis from "ioredis"
import { BullMqQueues } from "../src"

// A branch's sandbox reaches production's queues only where they declare they connect: a branch
// shares production's Redis, under its own queue names. Guard check: set `endpoints` to `[]` in
// `BullMqQueues`' constructor.

test("says where its Redis is, by host and port, without its password", async () => {
  const queues = new BullMqQueues({
    connection: "redis://default:secret@redis.shop.internal:6380/0?lazyConnect=true",
  })

  try {
    expect(queues.endpoints).toEqual([{ name: "Redis", url: "redis.shop.internal:6380" }])
  } finally {
    await queues.close()
  }
})

test("says nothing of a Unix socket", async () => {
  const connection = new IORedis({
    path: "/var/run/redis.sock",
    lazyConnect: true,
    maxRetriesPerRequest: null,
  })
  const queues = new BullMqQueues({ connection })

  try {
    expect(queues.endpoints).toEqual([])
  } finally {
    await queues.close()
    connection.disconnect()
  }
})
