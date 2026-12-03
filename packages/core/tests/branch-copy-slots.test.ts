import { expect, test } from "bun:test"
import { takeBranchCopySlot } from "../src/branches/copy-slots"

// A copy holds a consistent read open in production: two at a time per project, one per person.

// Guard check: drop the person check from `takeBranchCopySlot`: Alice's second copy runs beside
// her first.
test("gives one place per person, and two per project", () => {
  const alice = takeBranchCopySlot("slots-a", "usr_alice")
  expect("release" in alice).toBe(true)

  expect(takeBranchCopySlot("slots-a", "usr_alice")).toEqual({ refused: "person", running: 1 })

  const bob = takeBranchCopySlot("slots-a", "usr_bob")
  expect("release" in bob).toBe(true)
  expect(takeBranchCopySlot("slots-a", "usr_carol")).toEqual({ refused: "project", running: 2 })

  // Another project counts its own.
  const other = takeBranchCopySlot("slots-b", "usr_carol")
  expect("release" in other).toBe(true)

  for (const slot of [alice, bob, other]) if ("release" in slot) slot.release()
})

// A copy that ends, however it ends, gives its place back. Guard check: drop the `delete` from
// `release`: Alice stays refused after her copy ended.
test("gives a place back once its copy ends", () => {
  const first = takeBranchCopySlot("slots-c", "usr_alice")
  if (!("release" in first)) throw new Error("Alice gets a place")
  first.release()

  const second = takeBranchCopySlot("slots-c", "usr_alice")
  expect("release" in second).toBe(true)
  if ("release" in second) second.release()
})
