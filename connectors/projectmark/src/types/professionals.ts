import type {
  ProjectMarkCustomField,
  ProjectMarkCustomFieldInput,
  ProjectMarkListOptions,
} from "./common"

/** A person of the firm: someone who can be assigned to records and placed on teams. */
export interface ProjectMarkProfessional {
  /** Professionals have numeric ids, unlike CRM records. */
  id: number
  companyId: number
  name: string
  role: string | null
  email: string | null
  photo: string | null
  address: string | null
  customFields: ProjectMarkCustomField[]
}

export interface ProjectMarkProfessionalListOptions extends ProjectMarkListOptions {
  /** Also return deactivated people. */
  includeInactive?: boolean
}

/** ProjectMark's reference lists these fields without saying which ones a write needs. */
export interface ProjectMarkProfessionalUpdateInput {
  name?: string
  companyId?: number
  role?: string | null
  email?: string | null
  photo?: string | null
  address?: string | null
  customFields?: ProjectMarkCustomFieldInput[]
}

export interface ProjectMarkProfessionalCreateInput extends ProjectMarkProfessionalUpdateInput {
  id?: number
  name: string
}
