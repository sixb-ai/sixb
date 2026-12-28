import type {
  ObjectReadCondition,
  ObjectReadVisibility,
  ObjectVisibilityKeys,
} from "@sixb/core/storage"
import { compilePredicate } from "./query-compiler"
import { literal } from "./sql-text"

/**
 * Visibility keys as SQL: one expression over `properties` returning who the condition shows the
 * row to: `*` for everyone holding it, `u:<id>` for a user and `g:<id>` for the members of a group.
 *
 * The expression is IMMUTABLE and holds its values inline, so PostgreSQL can index it and match a
 * read that repeats it, whatever the reader. An id is written as jsonb prints it between its
 * quotes: that is how a list's ids come out of `jsonb_path_query_array` with no subquery, which an
 * index expression cannot hold. An escaped quote holds a `"`, so `\\` and `\"` are first written as
 * control characters jsonb never prints raw: `", "` then only separates two ids, and `\x1f` never
 * appears in one. A reader's key is written the same way.
 *
 * A GIN entry holds at most 2,712 bytes, and jsonb prints a character in up to 6 bytes, so ids
 * longer than `MAX_KEYED_ID_LENGTH` characters get no key: a reader with such an id reads the
 * predicate instead. A short list keeps its long ids, which no reader looks up, rather than run a
 * regex on each of its ids.
 *
 * Reads number every `?` of a statement as a parameter, so none is written: text goes in `E''`
 * strings, where `?` is written `\x3f`.
 */
export function compilePgVisibilityKeys(keys: ObjectVisibilityKeys): string {
  switch (keys.kind) {
    case "everyone":
      return `CASE WHEN ${predicateSql(keys.when)} THEN ARRAY[${text(EVERYONE)}]::text[] ELSE ${NO_KEYS} END`

    case "user":
    case "group": {
      // `eq` compares the whole reference, so the property holds exactly a type and a string id.
      const ref = propertySql(keys.propertyId)
      const { type, prefix } = REFERENCES[keys.kind]
      return `CASE WHEN jsonb_typeof(${ref}) = 'object' AND (${ref} - 'type' - 'id') = '{}'::jsonb AND ${ref} -> 'type' = '"${type}"'::jsonb AND jsonb_typeof(${ref} -> 'id') = 'string' AND char_length(${ref} ->> 'id') <= ${MAX_KEYED_ID_LENGTH} THEN ARRAY[${text(prefix)} || ${withoutEscapes(`left(substr((${ref} -> 'id')::text, 2), -1)`)}] ELSE ${NO_KEYS} END`
    }

    case "users":
    case "groups": {
      const { type, prefix } = REFERENCES[keys.kind]
      // Strict mode keeps the elements `@>` matches: objects of this type whose id is a string.
      const refs = `@.type == "${type}" && @.id.type() == "string"`
      const keysOf = (filter: string) => {
        const path = text(`strict $[*] ? (${filter}).id`)
        const ids = withoutEscapes(
          `jsonb_path_query_array(${propertySql(keys.propertyId)}, ${path}, '{}', true)::text`
        )
        const separator = `E'\\x1f'`
        return `coalesce(string_to_array(${text(prefix)} || replace(NULLIF(left(substr(${ids}, 3), -2), ''), '", "', ${separator} || ${text(prefix)}), ${separator}), ${NO_KEYS})`
      }

      // No id of a short list is too long for an entry: only a longer one pays for the regex.
      const bounded = `${refs} && @.id like_regex "^.{0,${MAX_KEYED_ID_LENGTH}}$" flag "s"`
      return `CASE WHEN octet_length(${propertySql(keys.propertyId)}::text) <= ${SHORT_LIST_BYTES} THEN ${keysOf(refs)} ELSE ${keysOf(bounded)} END`
    }

    case "union":
      return `(${keys.items.map((item) => `(${compilePgVisibilityKeys(item)})`).join(" || ")})`

    case "when":
      return `CASE WHEN ${predicateSql(keys.when)} THEN ${compilePgVisibilityKeys(keys.keys)} ELSE ${NO_KEYS} END`
  }
}

/**
 * What a reader holds of a condition's keys: everyone's, its user's, and one per group when the
 * condition names groups. PostgreSQL adds up an estimate per key, so groups no object of the
 * condition can name would make it expect rows that never come.
 *
 * Undefined when one of its ids is too long to have a key, so the reader reads the condition's
 * predicate instead.
 */
export function pgVisibilityReaderKeys(
  keys: ObjectVisibilityKeys,
  reader: Pick<ObjectReadVisibility, "user" | "groups">
): string[] | undefined {
  const user = reader.user ? [reader.user] : []
  const groups = namesGroups(keys) ? (reader.groups ?? []) : []
  const refs = [...user, ...groups]
  // UTF-16 code units, never fewer than the characters PostgreSQL counts.
  if (refs.some((ref) => ref.id.length > MAX_KEYED_ID_LENGTH)) return undefined

  return [EVERYONE, ...refs.map((ref) => `${REFERENCES[ref.type].prefix}${printedId(ref.id)}`)]
}

function namesGroups(keys: ObjectVisibilityKeys): boolean {
  switch (keys.kind) {
    case "group":
    case "groups":
      return true
    case "union":
      return keys.items.some(namesGroups)
    case "when":
      return namesGroups(keys.keys)
    default:
      return false
  }
}

/** An id as `withoutEscapes` writes the ids the keys hold. */
function printedId(id: string): string {
  return JSON.stringify(id)
    .slice(1, -1)
    .replaceAll("\\\\", ESCAPED_BACKSLASH)
    .replaceAll('\\"', ESCAPED_QUOTE)
}

/**
 * A conditioned type's filter: each condition's keys meet the reader's, or the remainder matches.
 * Without keys, or for a reader with an id too long to have one, the condition's predicate.
 */
export function compilePgConditionFilter(condition: ObjectReadCondition): {
  readonly sql: string
  readonly args: readonly unknown[]
} {
  const visibility = condition.visibility
  if (!visibility) return compilePredicate(condition.predicate)

  const clauses: string[] = []
  const args: unknown[] = []
  for (const keys of visibility.keys) {
    const readerKeys = pgVisibilityReaderKeys(keys, visibility)
    if (!readerKeys) return compilePredicate(condition.predicate)

    clauses.push(`((${compilePgVisibilityKeys(keys)}) && ?::text[])`)
    args.push(readerKeys)
  }

  if (visibility.remainder) {
    const remainder = compilePredicate(visibility.remainder)
    clauses.push(remainder.sql)
    args.push(...remainder.args)
  }

  return { sql: `(${clauses.join(" OR ")})`, args }
}

const MAX_KEYED_ID_LENGTH = 200
const ESCAPED_BACKSLASH = "\x1e"
const ESCAPED_QUOTE = "\x1d"
// A list whose JSON is this short holds no id whose key would overflow an entry.
const SHORT_LIST_BYTES = 2000
const EVERYONE = "*"
// The `type` a reference holds, and the prefix of its keys: a user and a group may share an id.
const USER = { type: "user", prefix: "u:" } as const
const GROUP = { type: "group", prefix: "g:" } as const
const REFERENCES = { user: USER, users: USER, group: GROUP, groups: GROUP } as const
const NO_KEYS = "'{}'::text[]"

function propertySql(propertyId: string): string {
  return `(properties -> ${text(propertyId)}::text)`
}

/** jsonb's `\\` and `\"` in printed ids, as control characters it never prints raw. */
function withoutEscapes(printed: string): string {
  return `replace(replace(${printed}, ${text("\\\\")}, E'\\x1e'), ${text('\\"')}, E'\\x1d')`
}

function text(value: string): string {
  return literal(value).replace(/\?/g, "\\x3f")
}

/** The reader's own predicate compiler, so a part means exactly what the condition does. */
function predicateSql(predicate: Parameters<typeof compilePredicate>[0]): string {
  const compiled = compilePredicate(predicate)
  let index = 0
  return `(${compiled.sql.replace(/\?/g, () => inlineValue(compiled.args[index++]))})`
}

/** The values the predicate compiler binds: property ids and compared values, text or numbers. */
function inlineValue(value: unknown): string {
  if (typeof value === "string") return text(value)
  if (typeof value === "number" && Number.isFinite(value)) return `(${String(value)})`

  throw new Error(`[SixbPg] A view condition compares a value it cannot index: ${String(value)}.`)
}
