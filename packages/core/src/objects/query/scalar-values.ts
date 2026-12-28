import { compareDecimalValues } from "../../ontology"
import type { QueryScalarKind } from "./ir"

/** Compare two values according to the scalar schema resolved by query validation. */
export function compareQueryScalarValues(
  left: unknown,
  right: unknown,
  scalarKind?: QueryScalarKind
): number {
  if (left === undefined || right === undefined || left === null || right === null) {
    return Number.NaN
  }

  if (scalarKind === undefined) return compareRuntimeValues(left, right)

  switch (scalarKind) {
    case "string":
    case "uuid":
      return typeof left === "string" && typeof right === "string"
        ? compareStrings(left, right)
        : Number.NaN
    case "boolean":
      return typeof left === "boolean" && typeof right === "boolean"
        ? Number(left) - Number(right)
        : Number.NaN
    case "integer":
    case "double":
      return typeof left === "number" && typeof right === "number" ? left - right : Number.NaN
    case "decimal":
      return typeof left === "string" && typeof right === "string"
        ? compareDecimalValues(left, right)
        : Number.NaN
    case "date":
    case "timestamp":
      return compareTemporalValues(left, right)
    case "userRef":
    case "groupRef":
    case "artifactRef":
      // Identity only: references have no order.
      return Number.NaN
  }
}

/** Test equality with the same schema semantics used for ordered comparisons. */
export function queryScalarValuesEqual(
  left: unknown,
  right: unknown,
  scalarKind?: QueryScalarKind
): boolean {
  if (scalarKind === "decimal") {
    const comparison = compareQueryScalarValues(left, right, scalarKind)
    return !Number.isNaN(comparison) && comparison === 0
  }

  if (scalarKind === "date" || scalarKind === "timestamp") {
    const comparison = compareTemporalValues(left, right)
    return !Number.isNaN(comparison) && comparison === 0
  }

  if (scalarKind === "userRef" || scalarKind === "groupRef" || scalarKind === "artifactRef") {
    return refsEqual(left, right)
  }
  if (scalarKind !== undefined) return Object.is(left, right)
  return runtimeValuesEqual(left, right)
}

/** References are equal when they point at the same kind of thing with the same id. */
function refsEqual(left: unknown, right: unknown): boolean {
  if (left === null || right === null) return left === right
  return (
    isRecord(left) &&
    isRecord(right) &&
    left.type === right.type &&
    typeof left.id === "string" &&
    left.id === right.id
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function compareRuntimeValues(left: unknown, right: unknown): number {
  if (typeof left === "number" && typeof right === "number") return left - right
  if (typeof left === "string" && typeof right === "string") return compareStrings(left, right)
  if (typeof left === "boolean" && typeof right === "boolean") {
    return Number(left) - Number(right)
  }
  if (left instanceof Date || right instanceof Date) return compareTemporalValues(left, right)
  return Number.NaN
}

function runtimeValuesEqual(left: unknown, right: unknown): boolean {
  if (left instanceof Date || right instanceof Date) {
    const comparison = compareTemporalValues(left, right)
    return !Number.isNaN(comparison) && comparison === 0
  }
  return Object.is(left, right)
}

function compareTemporalValues(left: unknown, right: unknown): number {
  const leftTime = dateTime(left)
  const rightTime = dateTime(right)
  if (leftTime === null || rightTime === null) return Number.NaN
  return leftTime - rightTime
}

function dateTime(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : time
  }
  if (typeof value === "string" || typeof value === "number") {
    const time = new Date(value).getTime()
    return Number.isNaN(time) ? null : time
  }
  return null
}

/**
 * Code-point order, as SQLite's BINARY and PostgreSQL's "C" collation compare UTF-8 bytes.
 * JavaScript's `<` compares UTF-16 code units, which puts a surrogate pair (U+10000 and above)
 * before U+E000–U+FFFF; only that range needs its units remapped.
 */
function compareStrings(left: string, right: string): number {
  if (left === right) return 0

  const length = Math.min(left.length, right.length)
  let index = 0
  while (index < length && left.charCodeAt(index) === right.charCodeAt(index)) index++
  if (index === length) return left.length - right.length

  return codePointRank(left.charCodeAt(index)) - codePointRank(right.charCodeAt(index))
}

function codePointRank(unit: number): number {
  if (unit >= 0xe000) return unit - 0x800
  if (unit >= 0xd800) return unit + 0x2000
  return unit
}
