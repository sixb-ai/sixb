import type { ProcoreDateRange, ProcorePageOptions } from "./common"

/**
 * A role held on a project by a directory contact, a person or a vendor, such as "Project Manager".
 * Procore calls these memberships project roles.
 */
export interface ProcoreProjectRole {
  /** The id of the membership, which `delete` takes. */
  id: number
  /** The name of the role. */
  role?: string
  /** The name of the contact. */
  name?: string
  /** The contact's login id. */
  user_id?: number
  /** The same as `user_id`. */
  contact_id?: number
  /** The vendor holding the role; null when a person holds it. */
  vendor_id?: number | null
  is_active?: boolean
  created_at?: string
  /** Extended view. */
  email_address?: string | null
  /** Extended view. */
  business_phone?: string | null
  /** Extended view. */
  business_phone_extension?: number | null
  /** Extended view. */
  mobile_phone?: string | null
}

export interface ProcoreListProjectRolesOptions extends ProcorePageOptions {
  /** `extended` adds the contact's email address and phone numbers. Defaults to `normal`. */
  view?: "normal" | "extended"
  filters?: {
    /** Only active contacts. Defaults to true. */
    active?: boolean
    created_at?: ProcoreDateRange
    /** Only roles included on the project team. */
    add_to_project_team?: boolean
  }
}

export interface ProcoreCreateProjectRoleInput {
  /** The name of a project role the company defines. */
  role: string
  /** The login id of a contact of the project's directory. */
  user_id: number
}
