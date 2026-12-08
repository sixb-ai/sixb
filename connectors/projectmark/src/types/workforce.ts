import type {
  ProjectMarkCustomField,
  ProjectMarkCustomFieldInput,
  ProjectMarkId,
  ProjectMarkTimestamp,
} from "./common"

/** A professional placed on a team of an opportunity or a project. */
export interface ProjectMarkWorkforceTeamMember {
  id: string
  workforceTeamId: string
  /** The professional holding the slot: read them with `professionals.get()`. */
  professionalId: number
  name: string
  role: string | null
  photo: string | null
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
  customFields: ProjectMarkCustomField[]
}

/** A team of an opportunity (its pursuit team) or of a project (its project team). */
export interface ProjectMarkWorkforceTeam {
  id: string
  companyId: number
  /** The opportunity or the project the team belongs to, whatever the field's name. */
  opportunityId: ProjectMarkId
  name: string
  workforceTeamMembers: ProjectMarkWorkforceTeamMember[]
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
}

/** A member sent with its team. To change one member, use the team's `members`. */
export interface ProjectMarkWorkforceTeamMemberSlot {
  id: string
  workforceTeamId: string
  professionalId: number
  customFields?: ProjectMarkCustomFieldInput[]
}

/** The connector sends the team's own id and its parent's from the call's arguments. */
export interface ProjectMarkWorkforceTeamUpdateInput {
  companyId: number
  name: string
  workforceTeamMembers?: ProjectMarkWorkforceTeamMemberSlot[]
}

export interface ProjectMarkWorkforceTeamCreateInput extends ProjectMarkWorkforceTeamUpdateInput {
  id: string
}

export interface ProjectMarkWorkforceTeamMemberCreateInput {
  professionalId: number
  customFields?: ProjectMarkCustomFieldInput[]
}

/** Custom field values are all ProjectMark documents as editable on a member. */
export interface ProjectMarkWorkforceTeamMemberUpdateInput {
  customFields: ProjectMarkCustomFieldInput[]
}
