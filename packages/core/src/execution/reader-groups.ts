import { snapshotRequesterGroupIds } from "../auth/attribution"
import { type GroupCatalog, type GroupRef, groupRef } from "../ontology/group-ref"
import type { AuthStorage } from "../storage/auth"
import type { AuthorizablePrincipal } from "./types"

/**
 * The groups `currentGroups()` stands for.
 *
 * Only groups the project defines count. Storage keeps the memberships of a group the code removed,
 * and objects may still name it: neither shows anything until the project defines it again.
 */
export class ReaderGroups {
  readonly #projectId: string
  readonly #groups: GroupCatalog | undefined
  readonly #auth: AuthStorage | undefined

  constructor(input: {
    readonly projectId: string
    readonly groups?: GroupCatalog
    readonly auth?: AuthStorage
  }) {
    this.#projectId = input.projectId
    this.#groups = input.groups
    this.#auth = input.auth
    Object.freeze(this)
  }

  /** References to the groups among these that the project defines, once each. */
  defined(groupIds: readonly string[]): readonly GroupRef[] {
    return [...new Set(groupIds)].filter((id) => this.#groups?.getGroupById(id)).map(groupRef)
  }

  /** The groups a principal belongs to now, read from auth storage. */
  async of(principal: AuthorizablePrincipal): Promise<readonly GroupRef[]> {
    return this.defined(
      await snapshotRequesterGroupIds({ auth: this.#auth, projectId: this.#projectId, principal })
    )
  }
}
