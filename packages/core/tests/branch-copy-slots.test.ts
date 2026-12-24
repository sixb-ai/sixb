import { expect, test } from "bun:test"
import { takeBranchCopySlot } from "../src/branches/copy-slots"

const alice = { type: "user", id: "usr_alice" } as const
const bob = { type: "user", id: "usr_bob" } as const
const carol = { type: "user", id: "usr_carol" } as const

// A copy holds a consistent read open in production: two at a time per project, one per person
// or service account.

// Guard check: drop the requester check from `takeBranchCopySlot`: Alice's second copy runs beside
// her first.
test("gives one place per person, and two per project", () => {
  const first = takeBranchCopySlot("slots-a", alice)
  expect("release" in first).toBe(true)

  expect(takeBranchCopySlot("slots-a", alice)).toEqual({ refused: "requester", running: 1 })

  const second = takeBranchCopySlot("slots-a", bob)
  expect("release" in second).toBe(true)
  expect(takeBranchCopySlot("slots-a", carol)).toEqual({ refused: "project", running: 2 })

  // Another project counts its own.
  const other = takeBranchCopySlot("slots-b", carol)
  expect("release" in other).toBe(true)

  for (const slot of [first, second, other]) if ("release" in slot) slot.release()
})

// A copy that ends, however it ends, gives its place back. Guard check: drop the `delete` from
// `release`: Alice stays refused after her copy ended.
test("gives a place back once its copy ends", () => {
  const first = takeBranchCopySlot("slots-c", alice)
  if (!("release" in first)) throw new Error("Alice gets a place")
  first.release()

  const second = takeBranchCopySlot("slots-c", alice)
  expect("release" in second).toBe(true)
  if ("release" in second) second.release()
})
