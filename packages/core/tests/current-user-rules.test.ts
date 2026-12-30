import { describe, expect, test } from "bun:test"
import { defineGroup, groupRef, userRef } from "../src"
import { isJsonValue } from "../src/json"
import { createCurrentUser } from "../src/users/current-user"

const field = defineGroup("field")
const support = defineGroup("support")

const alice = createCurrentUser({
  id: "usr_alice",
  email: "alice@example.com",
  displayName: "Alice",
  groupIds: [field.id],
})

describe("the current user", () => {
  test("is one user, or one of a list", () => {
    const [self, bob] = [userRef("usr_alice"), userRef("usr_bob")]

    expect(alice.is(self)).toBe(true)
    expect(alice.is([bob, self])).toBe(true)

    expect(alice.is(bob)).toBe(false)
    expect(alice.is([bob])).toBe(false)
  })

  test("is in a group named by its definition, its id or a reference, or in one of a list", () => {
    for (const group of [field, field.id, groupRef(field)]) {
      expect(alice.inGroup(group)).toBe(true)
      expect(alice.inGroup([support, group])).toBe(true)
    }

    expect(alice.inGroup(support)).toBe(false)
    expect(alice.inGroup([support])).toBe(false)
  })

  test("is no one, and in no group, of an empty property", () => {
    for (const empty of [null, undefined, []]) {
      expect(alice.is(empty)).toBe(false)
      expect(alice.inGroup(empty)).toBe(false)
    }
  })

  // Guard: make the details enumerable in `createCurrentUser`, and each copy carries them.
  test("is copied, sent and stored as a user reference", () => {
    const reference = { type: "user", id: "usr_alice" }

    expect(alice.email).toBe("alice@example.com")
    expect(JSON.parse(JSON.stringify(alice))).toStrictEqual(reference)
    expect(structuredClone(alice) as unknown).toStrictEqual(reference)
    expect(isJsonValue([alice])).toBe(true)
  })
})
