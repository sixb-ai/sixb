import { type GroupRef, isCurrentGroups } from "../../ontology/group-ref"
import { isCurrentUser, type UserRef } from "../../ontology/user-ref"
import type { ObjectQuery, ObjectQueryPredicate } from "./ir"

/** Whom `currentUser()` and `currentGroups()` stand for. Without either, they match no one. */
export interface QueryReader {
  readonly user?: UserRef
  readonly groups?: readonly GroupRef[]
}

/**
 * Replace every `currentUser()` and `currentGroups()` of a validated query with the reader's user
 * and groups.
 *
 * Validation admits the placeholders only where a predicate compares such references, so storage
 * never receives them. Without a user, as for a service account, a schedule, or a share, or for a
 * reader in no group, `eq`, `in` and `contains` become a constant that matches nothing, and `neq`
 * one that matches every row: it stays the complement of `eq`.
 *
 * The bound query is valid again and holds no placeholder: the executor validates parts of it
 * once more, and binding it twice changes nothing.
 */
export function bindReader(query: ObjectQuery, reader: QueryReader): ObjectQuery {
  switch (query.kind) {
    case "start":
    case "refs":
      return query
    case "filter":
      return {
        ...query,
        input: bindReader(query.input, reader),
        predicate: bindReaderPredicate(query.predicate, reader),
      }
    case "set":
      return { ...query, inputs: query.inputs.map((input) => bindReader(input, reader)) }
    default:
      return { ...query, input: bindReader(query.input, reader) }
  }
}

/** Replace the placeholders of a validated predicate, with the rules of {@link bindReader}. */
export function bindReaderPredicate(
  predicate: ObjectQueryPredicate,
  reader: QueryReader
): ObjectQueryPredicate {
  const { user, groups = [] } = reader

  switch (predicate.op) {
    case "and":
    case "or":
      return {
        ...predicate,
        items: predicate.items.map((item) => bindReaderPredicate(item, reader)),
      }
    case "not":
      return { ...predicate, item: bindReaderPredicate(predicate.item, reader) }
    case "exists":
    case "constant":
      return predicate
    case "in": {
      if (!predicate.values.some(isReaderPlaceholder)) return predicate

      const values = predicate.values.flatMap((value): readonly unknown[] => {
        if (isCurrentUser(value)) return user ? [user] : []
        return isCurrentGroups(value) ? groups : [value]
      })
      return values.length > 0 ? { ...predicate, values } : NO_ROW
    }
    case "contains": {
      if (isCurrentGroups(predicate.value)) {
        const items = groups.map((group) => ({ ...predicate, value: group }))
        if (items.length <= 1) return items[0] ?? NO_ROW

        return { op: "or", items }
      }

      if (!isCurrentUser(predicate.value)) return predicate
      if (user) return { ...predicate, value: user }

      return NO_ROW
    }
    default: {
      if (!isCurrentUser(predicate.value)) return predicate
      if (user) return { ...predicate, value: user }

      return predicate.op === "neq" ? EVERY_ROW : NO_ROW
    }
  }
}

/** Whether a query reads `currentGroups()`, so its reader's groups are needed to bind it. */
export function readsCurrentGroups(query: ObjectQuery): boolean {
  switch (query.kind) {
    case "start":
    case "refs":
      return false
    case "filter":
      return predicateReadsCurrentGroups(query.predicate) || readsCurrentGroups(query.input)
    case "set":
      return query.inputs.some(readsCurrentGroups)
    default:
      return readsCurrentGroups(query.input)
  }
}

function predicateReadsCurrentGroups(predicate: ObjectQueryPredicate): boolean {
  switch (predicate.op) {
    case "and":
    case "or":
      return predicate.items.some(predicateReadsCurrentGroups)
    case "not":
      return predicateReadsCurrentGroups(predicate.item)
    case "in":
      return predicate.values.some(isCurrentGroups)
    case "contains":
      return isCurrentGroups(predicate.value)
    default:
      return false
  }
}

/** `currentUser()` or `currentGroups()`: a value that stands for the reader until it is bound. */
export function isReaderPlaceholder(value: unknown): boolean {
  return isCurrentUser(value) || isCurrentGroups(value)
}

// A constant rather than a comparison with a reserved user id: auth strategies choose user ids, so
// any id could one day name a real user.
const NO_ROW: ObjectQueryPredicate = Object.freeze({ op: "constant", value: false })
const EVERY_ROW: ObjectQueryPredicate = Object.freeze({ op: "constant", value: true })
