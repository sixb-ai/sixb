import type { UserExpansionPlan } from "../objects/query/user-expansions"
import type { OntologyRegistry } from "../ontology"
import { isUserRef, isUserRefPropertySchema } from "../ontology/user-ref"
import type { AuthUserStore, ExpandedLinkValue, ObjectRow, ObjectRowUsers } from "../storage"
import type { UserProfile, UserProfileOf } from "../users/profile"

/** Ids read per storage call: one call for a typical page, bounded for the largest. */
const LOOKUP_BATCH_SIZE = 500

/** The members expanded user properties resolve against. */
export interface MemberDirectory {
  readonly users: AuthUserStore
  readonly profileOf: UserProfileOf
}

/** One expanded property of one row, and the member ids its value holds, in stored order. */
interface UserSlot {
  readonly users: ObjectRowUsers
  readonly propertyId: string
  readonly many: boolean
  readonly ids: readonly string[]
}

/**
 * Attach the member profiles a query expands to the rows the reader returns.
 *
 * Every row whose type declares an expanded property gets `users`, so reading an entry never
 * throws. An entry is left out when the reader may not view the directory, and when the reader
 * cannot read the value: the rows have already lost their hidden values and carry `redactions`,
 * so a marked value is never looked up. The rows must be the reader's own copies.
 */
export async function attachUserProfiles(input: {
  readonly rows: readonly ObjectRow[]
  readonly plan: UserExpansionPlan
  readonly ontology: OntologyRegistry
  readonly projectId: string
  readonly canViewUsers: boolean
  readonly directory: MemberDirectory | undefined
}): Promise<void> {
  const slots: UserSlot[] = []
  collectSlots(input.rows, input.plan, input.ontology, slots)

  if (!input.canViewUsers) return

  const profiles = await readProfiles(input, slots)

  for (const slot of slots) {
    slot.users[slot.propertyId] = expandedValue(slot, profiles)
  }
}

// An array keeps its members in order and skips ids no member has; a single reference to no
// member, or an empty one, is `null`.
function expandedValue(slot: UserSlot, profiles: ReadonlyMap<string, UserProfile>) {
  const members = slot.ids.flatMap((id) => profiles.get(id) ?? [])
  return slot.many ? members : (members[0] ?? null)
}

function collectSlots(
  rows: readonly ObjectRow[],
  plan: UserExpansionPlan,
  ontology: OntologyRegistry,
  into: UserSlot[]
): void {
  for (const row of rows) {
    const properties = ontology.getObjectTypeById(row.objectTypeId)?.properties ?? []

    for (const propertyId of plan.users) {
      const property = properties.find((candidate) => candidate.id === propertyId)
      if (!property || !isUserRefPropertySchema(property.schema)) continue

      row.users ??= {}
      if (row.redactions?.[propertyId]) continue

      into.push({
        users: row.users,
        propertyId,
        many: property.schema !== "userRef",
        ids: userIdsOf(row.properties[propertyId]),
      })
    }

    for (const link of plan.links) {
      collectSlots(linkedRows(row.links?.[link.linkId]), link.plan, ontology, into)
    }
  }
}

async function readProfiles(
  {
    projectId,
    directory,
  }: { readonly projectId: string; readonly directory: MemberDirectory | undefined },
  slots: readonly UserSlot[]
): Promise<ReadonlyMap<string, UserProfile>> {
  const profiles = new Map<string, UserProfile>()
  const ids = [...new Set(slots.flatMap((slot) => slot.ids))]
  if (!directory || ids.length === 0) return profiles

  for (let start = 0; start < ids.length; start += LOOKUP_BATCH_SIZE) {
    const batch = ids.slice(start, start + LOOKUP_BATCH_SIZE)
    for (const record of await directory.users.getByIds({ projectId, ids: batch })) {
      profiles.set(record.id, directory.profileOf(record))
    }
  }

  return profiles
}

// A single reference, or the references of an array in order. Anything else holds no member.
function userIdsOf(value: unknown): string[] {
  if (isUserRef(value)) return [value.id]
  if (!Array.isArray(value)) return []
  return value.filter(isUserRef).map((ref) => ref.id)
}

function linkedRows(value: ExpandedLinkValue | undefined): readonly ObjectRow[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value
  return [value as ObjectRow]
}
