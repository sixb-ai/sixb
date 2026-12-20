import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { LiveRoots } from "../src/materializer/projections/live-roots"

const key = (index: number) => JSON.stringify(["object", "Device", `device-${index}`])
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

describe("live roots of a whole-version read", () => {
  // Removal proof: compare only the low byte of a slot's digest in `find`; keys whose digests
  // share it are then taken for one another, and the matches below go wrong.
  test("finds every root it grew to hold, and compares each by its assertions hash", () => {
    const live = new LiveRoots()
    const count = 5_000
    for (let index = 0; index < count; index++) {
      live.add(key(index), index % 3 === 0 ? null : hash(`v1-${index}`))
    }

    const matches = { unchanged: 0, changed: 0, new: 0, repeated: 0 }
    for (let index = 0; index < count; index += 2) {
      const next = index % 4 === 0 ? `v1-${index}` : `v2-${index}`
      matches[live.see(key(index), hash(next))] += 1
    }
    // Even roots: those whose hash matches and was stored are unchanged; the rest changed.
    const even = Array.from({ length: count / 2 }, (_, half) => half * 2)
    const unchanged = even.filter((index) => index % 4 === 0 && index % 3 !== 0).length
    expect(matches).toEqual({
      unchanged,
      changed: even.length - unchanged,
      new: 0,
      repeated: 0,
    })

    expect(live.see(key(count), hash("new"))).toBe("new")
    expect(live.see(key(0), hash("v1-0"))).toBe("repeated")
    expect(live.seen(key(2))).toBe(true)
    expect(live.seen(key(3))).toBe(false)
    expect(live.seen(key(count))).toBe(true)
    expect(live.unseenCount).toBe(count / 2)
  })

  test("deletes a root once, unless what deleted it did not commit", () => {
    const live = new LiveRoots()
    live.add(key(1), hash("v1"))
    live.displace(key(1))
    expect(live.isUnseen(key(1))).toBe(false)
    expect(live.unseenCount).toBe(0)

    live.restore(key(1))
    expect(live.isUnseen(key(1))).toBe(true)
    expect(live.unseenCount).toBe(1)

    // Read after it was deleted, it is asserted again whatever its hash, and no longer deletable.
    live.displace(key(1))
    expect(live.see(key(1), hash("v1"))).toBe("changed")
    live.restore(key(1))
    expect(live.isUnseen(key(1))).toBe(false)
    expect(live.unseenCount).toBe(0)
  })

  test("keeps the first hash of a root listed twice", () => {
    const live = new LiveRoots()
    live.add(key(1), hash("first"))
    live.add(key(1), hash("second"))
    expect(live.see(key(1), hash("first"))).toBe("unchanged")
  })
})
