import type {
  ProcoreDateRange,
  ProcorePageOptions,
  ProcoreReference,
  ProcoreRequestOptions,
  ProcoreSort,
} from "./common"

/**
 * A user of a company's directory. `id` is the user's login id, the same in every company.
 *
 * Procore answers a slightly different set of fields from each endpoint; this type holds them all.
 * The fields marked "Extended view" come only with `view: "extended"` on a list; those marked
 * "Written view" come from show, create, update and sync instead of the matching object.
 */
export interface ProcoreCompanyUser {
  id: number
  name?: string
  first_name?: string | null
  last_name?: string
  initials?: string | null
  email_address?: string | null
  job_title?: string | null
  is_active?: boolean | null
  /** Whether the user is an employee of the company. */
  is_employee?: boolean | null
  employee_id?: string | null
  /** Show only, without `view`: an insurance manager of the company. */
  is_insurance_manager?: boolean | null
  /** Whether the user can push data to the company's integrated ERP. */
  erp_integrated_accountant?: boolean

  address?: string | null
  city?: string | null
  zip?: string | null
  /** ISO 3166 alpha-2. */
  country_code?: string | null
  /** ISO 3166 alpha-2 subdivision. */
  state_code?: string | null
  business_phone?: string | null
  business_phone_extension?: number | null
  mobile_phone?: string | null
  fax_number?: string | null
  email_signature?: string | null
  notes?: string | null
  /** URL of the user's avatar. */
  avatar?: string | null
  /** Interface language the user chose. */
  locale?: string | null

  /** The user's contact record in this company, which differs from `id`. */
  contact_id?: number
  /** The user's party in the Directory; null for a user without a person record. */
  party_id?: number | null
  /** Show current user only. */
  login_information_uuid?: string | null
  business_id?: string | null
  work_classification_id?: number | null
  /** The vendor (the user's employer in the directory). Null or absent for none. */
  vendor?: ProcoreReference | null

  /** Template applied by default when the user is added to a project. */
  permission_template?: ProcorePermissionTemplate | null
  company_permission_template?: ProcorePermissionTemplate | null
  /** Written view: the id of `permission_template`. */
  default_permission_template_id?: number | null
  /** Written view: the id of `company_permission_template`. */
  company_permission_template_id?: number | null

  /** Extended view. */
  role?: string
  /** Extended view. */
  verified_employee?: boolean
  /** Extended view and show: whether the user joins every new project. */
  add_to_new_projects?: boolean
  /** Extended view and show: whether the user may create projects. */
  can_add_new_projects?: boolean
  /** Show only: a bid contact of their vendor. */
  bid_contact?: boolean

  origin_id?: string | null
  origin_data?: string | null

  /** ISO 8601. */
  created_at?: string
  updated_at?: string
  last_login_at?: string | null
  last_activated_at?: string | null
  welcome_email_sent_at?: string | null
}

export interface ProcorePermissionTemplate {
  id?: number
  name?: string
  project_specific?: boolean
  type?: "company_tools" | "global" | "project_specific"
  /** Whether the template is meant for people inside or outside the company. */
  category?: "external" | "internal" | null
}

export type ProcoreCompanyUserSortField =
  | "name"
  | "vendor_name"
  | "permission_template"
  | "full_name"
  | "projects"
  | "email"
  | "job_title"

/** List Company Users. Only active users are listed. */
export interface ProcoreListCompanyUsersOptions extends ProcorePageOptions {
  /** `extended` adds the fields marked "Extended view". Defaults to `normal`. */
  view?: "normal" | "extended"
  sort?: ProcoreSort<ProcoreCompanyUserSortField>
  filters?: ProcoreCompanyUserFilters
}

export interface ProcoreCompanyUserFilters {
  created_at?: ProcoreDateRange
  updated_at?: ProcoreDateRange
  vendor_id?: number[]
  /** Users whose vendor has one of these trades. */
  trade_id?: number[]
  origin_id?: string
  /** Matches first or last name, email, keywords, job title or vendor name. */
  search?: string
}

export type ProcoreListCompanyUserIdsOptions = Omit<ProcoreListCompanyUsersOptions, "view">

/**
 * Create Company User. Fields marked "Directory Admin" are refused unless the connected user, or
 * the service account, has Directory Admin permissions.
 */
export interface ProcoreCreateCompanyUserInput {
  last_name: string
  email_address: string
  first_name?: string
  initials?: string
  job_title?: string
  is_active?: boolean
  /** Defaults to false. */
  is_employee?: boolean
  /** With `is_employee: true`. */
  employee_id?: string

  address?: string
  city?: string
  zip?: string
  /** ISO 3166 alpha-2. */
  country_code?: string
  /** ISO 3166 alpha-2 subdivision. */
  state_code?: string
  business_phone?: string
  business_phone_extension?: number
  mobile_phone?: string
  fax_number?: string
  email_signature?: string
  /** Notes, keywords and tags. */
  notes?: string
  /** Sent as `multipart/form-data`, the only way Procore accepts an avatar. */
  avatar?: Blob

  vendor_id?: number
  /** Adds the user to their vendor's bid contacts. Requires `vendor_id`. */
  bid_contact?: boolean
  /** Directory Admin. */
  default_permission_template_id?: number
  /** Directory Admin. */
  company_permission_template_id?: number
  work_classification_id?: number

  origin_id?: string
  origin_data?: string
}

/** Update Company User. A user without Directory Admin permissions can still update themselves. */
export interface ProcoreUpdateCompanyUserInput
  extends Partial<Omit<ProcoreCreateCompanyUserInput, "bid_contact">> {
  /** Directory Admin. */
  add_to_new_projects?: boolean
  /** Directory Admin. */
  can_add_new_projects?: boolean
}

/**
 * One user of a Sync Company Users batch: updated when `id` or `origin_id` matches a user,
 * created otherwise. Requires Directory Admin permissions. An avatar, which Procore takes only as
 * a file in a form, goes with `create` or `update`.
 */
export interface ProcoreSyncCompanyUserInput
  extends Partial<Omit<ProcoreCreateCompanyUserInput, "avatar" | "bid_contact">> {
  id?: number
}

export interface ProcoreWriteCompanyUserOptions extends ProcoreRequestOptions {
  /** Runs the validations of the company's configurable field set. Defaults to false. */
  run_configurable_validations?: boolean
}

/** A user on a project, with what they hold there: the template and the roles. */
export interface ProcoreProjectAssignment {
  user_id: number
  project_id: number
  permission_template_id?: number
  project_role_ids?: number[]
}

export interface ProcoreProjectMembership {
  user_id: number
  project_id: number
}

/**
 * What a bulk users endpoint answers. Up to 50 rows (1,000 for the project details endpoints) are
 * processed in the request, and `data` holds the outcome; above that, Procore queues the batch and
 * `data` holds a {@link ProcoreBulkUsersJob} to follow with `bulkStatus`.
 */
export interface ProcoreBulkUsersResponse<TResult> {
  data?: (TResult | ProcoreBulkUsersJob)[]
  /** Bulk add answers HTTP 207 with the rows it could not process here. */
  errors?: ProcoreBulkUserErrors[]
}

export interface ProcoreBulkUsersJob {
  status?: string
  batch_id?: string
}

/** The outcome of bulk add and of the project details endpoints. */
export interface ProcoreBulkUsersResult {
  entities?: ProcoreBulkUserEntity[]
  /** Present when Procore answers HTTP 207, some rows having failed. */
  errors?: ProcoreBulkUserErrors[]
}

export interface ProcoreBulkUserEntity {
  user_id?: number
  projects?: {
    project_id?: number
    /** One message, or one per role added and removed by the project details endpoints. */
    message?: string | string[]
  }[]
}

export interface ProcoreBulkUserErrors {
  user_id?: number
  errors?: { project_id?: number; message?: string }[]
}

/**
 * The outcome of bulk remove, by user id then project id. `skipped_managed` means the membership
 * is managed by a Group and was kept.
 */
export type ProcoreBulkRemoveUsersResult = Record<
  string,
  Record<string, "success" | "failure" | "skipped_managed">
>

/** A queued bulk users batch. Timestamps are Unix seconds. */
export interface ProcoreBulkUsersStatus {
  is_complete?: boolean
  /** The batch id. */
  bid?: string
  /** Jobs in the batch. */
  total?: number
  /** Jobs that have not succeeded yet. */
  pending?: number
  failures?: number
  description?: string | null
  created_at?: number | null
  complete_at?: number | null
  /** Null if a job failed. */
  success_at?: number | null
  /** When a job ran out of retries. */
  death_at?: number | null
}
