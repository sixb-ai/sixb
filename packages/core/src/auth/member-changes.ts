import type {
  AuthStorage,
  UpdateAuthUserResult,
  UserAttributeChanges,
  UserAttributeValue,
  UserRecord,
} from "../storage/auth"
import {
  type UserAttributeCatalog,
  type UserAttributesInput,
  userAttributeValueProblem,
} from "../users/attributes"
import type { AddUserInput, UpdateUserInput } from "../users/execution"
import { AuthRuntimeError } from "./errors"
import { normalizeDisplayName } from "./profile"

/** The longest address a member can have. */
export const MAX_EMAIL_LENGTH = 320

const MAX_ATTRIBUTE_LENGTH = 1000

interface MemberChanges {
  readonly email?: string
  readonly displayName?: string | null
  readonly attributes: UserAttributeChanges
}

/** Validates an update before anything is read or written. */
export function normalizeMemberChanges(
  catalog: UserAttributeCatalog,
  input: UpdateUserInput
): MemberChanges {
  if (
    input.email === undefined &&
    input.displayName === undefined &&
    input.attributes === undefined
  ) {
    throw new AuthRuntimeError(
      "invalid_auth_input",
      "[Sixb] A member update needs email, displayName or attributes."
    )
  }

  return {
    ...(input.email === undefined ? {} : { email: normalizeMemberEmail(input.email) }),
    ...(input.displayName === undefined
      ? {}
      : {
          displayName: input.displayName === null ? null : normalizeDisplayName(input.displayName),
        }),
    attributes: normalizeAttributes(catalog, input.attributes ?? {}),
  }
}

/**
 * Writes the changes, in the caller's transaction. Throwing undoes them: who the person was is read
 * with their row locked, so a sign-in under way cannot slip in between. A name and an email they
 * already have are no change, so an import can send them again after they signed in.
 */
export async function applyMemberChanges(
  auth: AuthStorage,
  input: { readonly projectId: string; readonly id: string; readonly changes: MemberChanges }
): Promise<UpdateAuthUserResult> {
  const { projectId, id, changes } = input
  const now = new Date()
  const updated = await auth.users.updateProfile({ projectId, id, ...changes, updatedAt: now })
  const { user, previousUser } = updated

  const emailChanged = user.email !== previousUser.email
  const nameChanged = user.displayName !== previousUser.displayName
  if (previousUser.joinedAt && (emailChanged || nameChanged)) {
    throw new AuthRuntimeError(
      "invalid_auth_input",
      `[Sixb] '${previousUser.email}' has signed in, so only they or their identity provider ` +
        "change their name and email."
    )
  }

  // Their invitations follow them, so the same administrators still manage them. One sent to the old
  // address stops working: whoever reads it is not them.
  if (emailChanged) {
    await auth.invitations.changeEmail({
      projectId,
      from: previousUser.email,
      to: user.email,
      changedAt: now,
    })
  }

  return updated
}

interface NewMember {
  readonly email: string
  readonly displayName?: string
  readonly attributes: UserRecord["attributes"]
}

/** A new member's fields, validated. */
export function normalizeNewMember(catalog: UserAttributeCatalog, input: AddUserInput): NewMember {
  const displayName = normalizeDisplayName(input.displayName ?? "") ?? undefined
  const attributes = normalizeAttributes(catalog, input.attributes ?? {})

  return {
    email: normalizeMemberEmail(input.email),
    ...(displayName === undefined ? {} : { displayName }),
    attributes: Object.fromEntries(
      Object.entries(attributes).filter(
        (entry): entry is [string, UserAttributeValue] => entry[1] !== null
      )
    ),
  }
}

/**
 * The attributes an identity provider sent, held to the rules every value follows. One that breaks
 * them counts as not sent, so it never makes a sign-in fail. A provider knows no Sixb user, so it
 * cannot fill a `ref.user()` attribute.
 */
export function acceptedUserAttributes(
  catalog: UserAttributeCatalog,
  sent: Readonly<Record<string, unknown>>,
  onRefused?: (reason: string) => void
): UserAttributeChanges {
  const accepted: Record<string, UserAttributeValue | null> = {}

  for (const [id, value] of Object.entries(sent)) {
    if (value === undefined) continue

    if (catalog.getById(id)?.schema === "userRef") {
      onRefused?.(`[Sixb] User attribute '${id}' is a ref.user().`)
      continue
    }

    try {
      accepted[id] = normalizeAttribute(catalog, id, value)
    } catch (error) {
      onRefused?.(error instanceof Error ? error.message : String(error))
    }
  }

  return accepted
}

function normalizeAttributes(
  catalog: UserAttributeCatalog,
  input: UserAttributesInput
): UserAttributeChanges {
  return Object.fromEntries(
    Object.entries(input)
      .filter(([, value]) => value !== undefined)
      .map(([id, value]) => [id, normalizeAttribute(catalog, id, value)])
  )
}

// A blank string clears an attribute, as it clears a name.
function normalizeAttribute(
  catalog: UserAttributeCatalog,
  id: string,
  value: unknown
): UserAttributeValue | null {
  const attribute = catalog.getById(id)
  if (!attribute) {
    throw new AuthRuntimeError(
      "invalid_auth_input",
      `[Sixb] Unknown user attribute '${id}'. Declare it in createSixb({ users: { attributes } }).`
    )
  }

  const normalized = typeof value === "string" ? value.trim() : value
  if (normalized === null || normalized === "") return null

  const problem =
    userAttributeValueProblem(attribute, normalized) ??
    (typeof normalized === "string" && normalized.length > MAX_ATTRIBUTE_LENGTH
      ? `[Sixb] User attribute '${id}' can be at most ${MAX_ATTRIBUTE_LENGTH} characters.`
      : null)
  if (problem) throw new AuthRuntimeError("invalid_auth_input", problem)

  return normalized as UserAttributeValue
}

function normalizeMemberEmail(value: string): string {
  const email = value.trim().toLowerCase()
  const [local, domain, ...rest] = email.split("@")
  if (!local || !domain || rest.length > 0 || /\s/.test(email) || email.length > MAX_EMAIL_LENGTH) {
    throw new AuthRuntimeError("invalid_auth_input", `[Sixb] '${value}' is not an email address.`)
  }

  return email
}
