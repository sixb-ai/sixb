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

export interface ProjectMarkContact {
  id: ProjectMarkId
  companyId: number
  email: string | null
  name: string
  addresses: ProjectMarkAddress[]
  photo: string | null
  /** Ids of the professionals assigned to the contact. */
  professionalsAssigned: number[]
  group: string[]
  customFields: ProjectMarkCustomField[]
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
  /** The company the contact belongs to. Left out where the contact is listed inside that company. */
  companyInvolved?: ProjectMarkCompany | null
}

/** A contact as an opportunity or a project holds it, with its role there. */
export interface ProjectMarkLinkedContact extends ProjectMarkContact {
  role: string | null
}

/** ProjectMark's reference lists these fields without saying which ones an update needs. */
export interface ProjectMarkContactUpdateInput {
  name?: string
  /** ProjectMark refuses an email another contact already has, with a 409. */
  email?: string | null
  companyId?: number
  addresses?: ProjectMarkAddressInput[]
  photo?: string | null
  professionalsAssigned?: number[]
  group?: string[]
  customFields?: ProjectMarkCustomFieldInput[]
  /** The company the contact belongs to. */
  companyInvolved?: ProjectMarkRecordReference | null
}

export interface ProjectMarkContactCreateInput extends ProjectMarkContactUpdateInput {
  id: ProjectMarkId
  name: string
}

/** The role a contact plays on an opportunity or a project, such as `Project Manager`. */
export interface ProjectMarkContactRoleInput {
  role: string
}
