import { afterEach, expect, test } from "bun:test"
import { redisEndpoint } from "../src/connection"
import { RedisBroker } from "../src/redis-broker"

// A branch's sandbox reaches production's broker only where the broker declares it connects: a
// branch shares production's Redis, under its own keys. Guard check: set `endpoints` to `[]` in
// `RedisBroker`'s constructor.

const brokers: RedisBroker[] = []

afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()))
})

test("says where it connects, by host and port, without its password", () => {
  const broker = new RedisBroker({
    connection: { url: "rediss://default:secret@Redis.shop.internal:6380/2" },
  })
  brokers.push(broker)

  expect(broker.endpoints).toEqual([{ name: "Redis", url: "redis.shop.internal:6380" }])
})

test("reads a URL as Bun's Redis client does", () => {
  expect(redisEndpoint(undefined)).toBe("localhost:6379")
  expect(redisEndpoint("redis://10.0.0.8")).toBe("10.0.0.8:6379")
  expect(redisEndpoint("valkey://[fd00::8]:7000")).toBe("[fd00::8]:7000")
  expect(redisEndpoint("redis+unix:///var/run/redis.sock")).toBeNull()
})
