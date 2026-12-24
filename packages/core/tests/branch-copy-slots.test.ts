import { expect, test } from "bun:test"
import { takeBranchCopySlot } from "../src/branches/copy-slots"

const alice = { type: "user", id: "usr_alice" } as const
const bob = { type: "user", id: "usr_bob" } as const

// Guard check: drop the check from `takeBranchCopySlot`: Alice's second copy runs beside her first.
test("gives one place per person and project", () => {
  const first = takeBranchCopySlot("slots-a", alice)
  expect(first).not.toBeNull()
  expect(takeBranchCopySlot("slots-a", alice)).toBeNull()

  const others = [takeBranchCopySlot("slots-a", bob), takeBranchCopySlot("slots-b", alice)]
  expect(others).not.toContain(null)

  for (const slot of [first, ...others]) slot?.release()
})

// A copy that ends, however it ends, gives its place back. Guard check: drop the `delete` from
// `release`: Alice stays refused after her copy ended.
test("gives a place back once its copy ends", () => {
  takeBranchCopySlot("slots-c", alice)?.release()

  const second = takeBranchCopySlot("slots-c", alice)
  expect(second).not.toBeNull()
  second?.release()
})
