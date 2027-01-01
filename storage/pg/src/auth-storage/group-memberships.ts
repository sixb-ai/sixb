import type {
  AuthGroupMembershipStore,
  GroupMembershipRecord,
  UpsertAuthGroupMembershipInput,
} from "@sixb/core/storage"
import type { PgStoreClient } from "../transactions"
import type { PgAuthGroupMembershipRow } from "./rows"
import { rowToGroupMembershipRecord } from "./rows"
import { listMembershipsForUser, removeGroupMembership, upsertGroupMembership } from "./shared"

export class PgAuthGroupMembershipStore implements AuthGroupMembershipStore {
  constructor(private readonly sql: PgStoreClient) {}

  async upsert(input: UpsertAuthGroupMembershipInput): Promise<GroupMembershipRecord> {
    return upsertGroupMembership(this.sql, input)
  }

  async remove(params: {
    readonly projectId: string
    readonly userId: string
    readonly groupId: string
  }): Promise<GroupMembershipRecord | null> {
    return removeGroupMembership(this.sql, params)
  }

  async listForUser(params: {
    readonly projectId: string
    readonly userId: string
  }): Promise<readonly GroupMembershipRecord[]> {
    return listMembershipsForUser(this.sql, params)
  }

  async listForUsers(params: {
    readonly projectId: string
    readonly userIds: readonly string[]
  }): Promise<readonly GroupMembershipRecord[]> {
    if (params.userIds.length === 0) return []

    const rows = await this.sql<PgAuthGroupMembershipRow[]>`
      SELECT *
      FROM auth_group_memberships
      WHERE project_id = ${params.projectId}
        AND user_id = ANY(${[...params.userIds]}::text[])
      ORDER BY user_id ASC, group_id ASC
    `

    return rows.map(rowToGroupMembershipRecord)
  }

  async listForGroup(params: {
    readonly projectId: string
    readonly groupId: string
  }): Promise<readonly GroupMembershipRecord[]> {
    const rows = await this.sql<PgAuthGroupMembershipRow[]>`
      SELECT *
      FROM auth_group_memberships
      WHERE project_id = ${params.projectId}
        AND group_id = ${params.groupId}
      ORDER BY user_id ASC
    `

    return rows.map(rowToGroupMembershipRecord)
  }
}
