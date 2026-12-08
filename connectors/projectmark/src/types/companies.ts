import type {
  ProjectMarkAddress,
  ProjectMarkAddressInput,
  ProjectMarkCustomField,
  ProjectMarkCustomFieldInput,
  ProjectMarkId,
  ProjectMarkTimestamp,
} from "./common"
import type { ProjectMarkContact, ProjectMarkContactCreateInput } from "./contacts"

/** A company of the CRM. ProjectMark's API calls it a "company involved". */
export interface ProjectMarkCompany {
  id: ProjectMarkId
  companyId: number
  name: string
  /** Ids of the professionals assigned to the company. */
  professionalsAssigned: number[]
  email: string | null
  companyWebsite: string | null
  photo: string | null
  addresses: ProjectMarkAddress[]
  /** The company's contacts. Left out where the company is shown inside one of them. */
  contacts?: ProjectMarkContact[]
  customFields: ProjectMarkCustomField[]
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
}

/** A company as an opportunity or a project holds it, with its role there. */
export interface ProjectMarkLinkedCompany extends ProjectMarkCompany {
  opportunityRole: string | null
}

/** ProjectMark's reference lists these fields without saying which ones a write needs. */
export interface ProjectMarkCompanyUpdateInput {
  name?: string
  companyId?: number
  professionalsAssigned?: number[]
  email?: string | null
  /** ProjectMark refuses a website another company already has, with a 409. */
  companyWebsite?: string | null
  photo?: string | null
  addresses?: ProjectMarkAddressInput[]
  contacts?: ProjectMarkContactCreateInput[]
  customFields?: ProjectMarkCustomFieldInput[]
}

export interface ProjectMarkCompanyCreateInput extends ProjectMarkCompanyUpdateInput {
  /** ProjectMark's reference lists the id among the fields to send, without requiring it. */
  id?: ProjectMarkId
  name: string
}

/** The role a company plays on an opportunity or a project, such as `General Contractor`. */
export interface ProjectMarkCompanyRoleInput {
  opportunityRole: string
}
