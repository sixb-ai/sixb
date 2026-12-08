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

/** A project of the CRM. ProjectMark's API calls it a "company project". */
export interface ProjectMarkCompanyProject {
  id: ProjectMarkId
  companyId: number
  title: string
  addresses: ProjectMarkAddress[]
  customFields: ProjectMarkCustomField[]
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
  deletedAt: ProjectMarkTimestamp | null
  /** Ids of the professionals who own the project. */
  projectOwners: number[]
  contacts: ProjectMarkContact[]
  companiesInvolved: ProjectMarkCompany[]
  workforceTeams: ProjectMarkWorkforceTeam[]
}

/** The connector sends the project's id from the call's argument. */
export interface ProjectMarkCompanyProjectUpdateInput {
  /** ProjectMark requires the title on every update. */
  title: string
  companyId?: number
  addresses?: ProjectMarkAddressInput[]
  customFields?: ProjectMarkCustomFieldInput[]
  projectOwners?: number[]
  contacts?: ProjectMarkRecordReference[]
  companiesInvolved?: ProjectMarkRecordReference[]
}

export interface ProjectMarkCompanyProjectCreateInput extends ProjectMarkCompanyProjectUpdateInput {
  id: ProjectMarkId
}
