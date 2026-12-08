import type {
  ProjectMarkAddress,
  ProjectMarkAddressInput,
  ProjectMarkCustomField,
  ProjectMarkCustomFieldInput,
  ProjectMarkId,
  ProjectMarkRecordReference,
  ProjectMarkTimestamp,
} from "./common"
import type { ProjectMarkCompany } from "./companies"
import type { ProjectMarkContact } from "./contacts"
import type { ProjectMarkWorkforceTeam } from "./workforce"

/** A stage of the opportunity pipeline. */
export interface ProjectMarkOpportunityStage {
  id: string
  /** Chance of winning an opportunity in this stage, in percent. */
  winProbability: number
  name: string
  /** The stage's rank in the pipeline. */
  position: number
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
}

export type ProjectMarkOpportunityStatus = "inProgress" | "archived" | "deleted"

/** `0` none, `1` medium, `2` high. */
export type ProjectMarkOpportunityPriority = 0 | 1 | 2

export interface ProjectMarkOpportunity {
  id: ProjectMarkId
  companyId: number
  title: string
  addresses: ProjectMarkAddress[]
  customFields: ProjectMarkCustomField[]
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
  deletedAt: ProjectMarkTimestamp | null
  stage: ProjectMarkOpportunityStage
  /** The opportunity's rank in its stage. */
  position: number
  /** Ids of the professionals assigned to the opportunity. */
  professionalsAssigned: number[]
  dueDate: ProjectMarkTimestamp | null
  dueDateTime: ProjectMarkTimestamp | null
  status: ProjectMarkOpportunityStatus
  priority: ProjectMarkOpportunityPriority
  contacts: ProjectMarkContact[]
  companiesInvolved: ProjectMarkCompany[]
  workforceTeams: ProjectMarkWorkforceTeam[]
  /** Whether the opportunity groups others. The group fields are read-only. */
  isGroup?: boolean
  groupType?: string | null
  groupId?: string | null
  masterGroupId?: string | null
}

/** The connector sends the opportunity's id from the call's argument. */
export interface ProjectMarkOpportunityUpdateInput {
  /** ProjectMark requires the title on every update. */
  title: string
  /** The stage to move the opportunity to: an id from `opportunityStages.list()`. */
  stageId?: string
  companyId?: number
  addresses?: ProjectMarkAddressInput[]
  customFields?: ProjectMarkCustomFieldInput[]
  contacts?: ProjectMarkRecordReference[]
  companiesInvolved?: ProjectMarkRecordReference[]
}

export interface ProjectMarkOpportunityCreateInput extends ProjectMarkOpportunityUpdateInput {
  id: ProjectMarkId
  stageId: string
}
