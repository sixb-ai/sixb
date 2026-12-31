import type { AuthorizablePrincipal } from "../../execution/types"
import type { UserAttributes, UserProfile } from "../../users"
import type { EventEnvelope } from "../envelope"
import type { PropertyChange } from "../property-changes"

/** A person signed in for the first time, whether the project had added them before or not. */
export interface UserJoinedEvent extends EventEnvelope {
  type: "user.joined"
  topic: "users"
  partitionKey: string
  payload: {
    user: UserProfile
    /** The invitation they accepted. Absent when they joined without one. */
    invitationId?: string
  }
}

/** A member was suspended: they can no longer sign in, and their sessions ended. */
export interface UserSuspendedEvent extends EventEnvelope {
  type: "user.suspended"
  topic: "users"
  partitionKey: string
  payload: {
    user: UserProfile
    /** Who asked. Absent when the identity provider's directory or server code did it. */
    requestedBy?: AuthorizablePrincipal
  }
}

export interface UserReactivatedEvent extends EventEnvelope {
  type: "user.reactivated"
  topic: "users"
  partitionKey: string
  payload: {
    user: UserProfile
    /** Who asked. Absent when the identity provider's directory or server code did it. */
    requestedBy?: AuthorizablePrincipal
  }
}

/** Someone was invited: they are a pending member until `user.joined`, at their first sign-in. */
export interface UserInvitedEvent extends EventEnvelope {
  type: "user.invited"
  topic: "users"
  partitionKey: string
  payload: {
    invitationId: string
    email: string
    expiresAt: string
    requestedBy: AuthorizablePrincipal
  }
}

/** What changed in a member's attributes, by attribute id. */
export type UserAttributePropertyChanges = {
  readonly [TId in keyof UserAttributes]?: PropertyChange<NonNullable<UserAttributes[TId]>>
}

/** A member's name, picture or attributes changed, or a pending member's email. */
export interface UserProfileUpdatedEvent extends EventEnvelope {
  type: "user.profile.updated"
  topic: "users"
  partitionKey: string
  payload: {
    user: UserProfile
    /** Only the fields that changed. */
    changes: {
      email?: PropertyChange<string>
      displayName?: PropertyChange<string>
      avatarUrl?: PropertyChange<string>
      attributes?: UserAttributePropertyChanges
    }
    /**
     * The member who edited their profile, or the administrator who did. Absent when their identity
     * provider or server code changed it.
     */
    requestedBy?: AuthorizablePrincipal
  }
}

export type UserEvent =
  | UserJoinedEvent
  | UserSuspendedEvent
  | UserReactivatedEvent
  | UserInvitedEvent
  | UserProfileUpdatedEvent
