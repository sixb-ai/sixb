import type {
  ProcoreCustomFields,
  ProcoreDateRange,
  ProcoreLoginInformation,
  ProcorePageOptions,
  ProcoreReference,
  ProcoreRequestOptions,
  ProcoreSort,
} from "./common"

/**
 * A project. Dates are `YYYY-MM-DD`, timestamps ISO 8601, amounts decimal strings.
 *
 * Procore answers a different set of fields from each view and endpoint; this type holds them all.
 * The `compact` list view answers `id` and `name` only, `minimal` on show a dozen fields, and the
 * fields marked "Extended view" come from `view: "extended"`, show, create and update.
 */
export interface ProcoreProject {
  id: number
  name?: string
  display_name?: string
  project_number?: string | null
  code?: string | null
  description?: string | null
  active?: boolean
  /** A test project. */
  is_demo?: boolean | null
  /** Show, create and update: a template other projects can be created from. */
  template?: boolean
  company?: ProcoreReference
  created_by?: ProcoreLoginInformation | null
  /** How the project was created; null for projects older than this field. */
  creation_source?: ProcoreProjectCreationSource | null

  address?: string | null
  city?: string | null
  county?: string | null
  zip?: string | null
  /** ISO 3166 alpha-2. */
  country_code?: string | null
  /** ISO 3166 alpha-2 subdivision. */
  state_code?: string | null
  latitude?: number | null
  longitude?: number | null
  phone?: string | null
  fax?: string | null
  /** Such as `US/Pacific`. */
  time_zone?: string
  /** Extended view: the tz database name, such as `America/Los_Angeles`. */
  tz_name?: string
  designated_market_area?: string | null
  store_number?: string | null
  accounting_project_number?: string | null
  square_feet?: number | null

  project_stage?: ProcoreReference
  /** Show, create and update: the id of `project_stage`. */
  project_stage_id?: number
  project_type?: ProcoreReference
  /** Extended view. */
  program?: ProcoreReference
  /** UUID of the Portfolio Program; null when unassigned or without Portfolio Management. */
  portfolio_program_uuid?: string | null
  /** Extended view. */
  office?: ProcoreOffice
  /** Extended view. */
  departments?: ProcoreReference[]
  /** Extended view. */
  project_bid_type?: ProcoreReference
  project_bid_type_id?: number | null
  /** Extended view. */
  project_owner_type?: ProcoreReference
  project_owner_type_id?: number | null
  /** Extended view. */
  project_region?: ProcoreReference
  project_region_id?: number | null
  project_sector_id?: number | null
  /** One of Procore's sector codes, such as `commercial` or `data_center`. */
  sector?: string | null
  work_scope?: ProcoreProjectWorkScope | null
  delivery_method?: ProcoreProjectDeliveryMethod | null
  priority?: ProcoreProjectPriority | null
  /** Extended view. */
  flag?: ProcoreProjectFlag | null
  /** @deprecated Normal list view only, and Procore no longer documents it there. */
  project_template?: ProcoreReference
  /** Show, create and update: the template the project was created from. */
  from_project_template_id?: number | null
  parent_job_id?: number | null
  /** Show, create and update. */
  parent_job?: ProcoreReference
  owners_project_id?: number | null
  /** Extended view. */
  standard_cost_code_list_id?: number | null
  /** Whether the project is integrated with the company's ERP. */
  erp_integrated?: boolean
  /** Show, create and update: the same as `erp_integrated`. */
  is_erp_integrated?: boolean

  /** The date the contract is signed. */
  start_date?: string | null
  /** The date of substantial completion. */
  completion_date?: string | null
  actual_start_date?: string
  projected_finish_date?: string | null
  /** In effect as `actual_start_date` only while `override_start_date_check` is true. */
  override_start_date?: string | null
  override_start_date_check?: boolean | null
  /** In effect as `projected_finish_date` only while `override_end_date_check` is true. */
  override_end_date?: string | null
  override_end_date_check?: boolean | null
  /** Extended view. */
  warranty_start_date?: string | null
  /** Extended view. */
  warranty_end_date?: string | null
  /** @deprecated Mirrors `start_date`. */
  estimated_start_date?: string | null
  /** @deprecated Mirrors `completion_date`. */
  estimated_completion_date?: string | null

  /** The value of the construction work, as a decimal string. */
  total_value?: string | null
  /** @deprecated Mirrors `total_value`. */
  estimated_value?: string | null
  estimated_budget?: number | null

  /** Extended view. */
  logo_url?: string
  /** Show, create and update. */
  logo_id?: number | null
  photo_id?: number | null
  /** Show, create and update. */
  photo_url?: string | null
  /** Extended view: the suffix of the project's inbound email address. */
  inbound_email?: string | null
  /** Show, create and update. */
  inbound_email_address?: string | null
  /** Extended view. */
  public_notes?: string | null
  /** Extended view. */
  persistent_message?: { title?: string | null; message?: string | null }
  /** Extended view. */
  dictionary_type?: string
  /** Show, create and update. */
  locale?: string | null
  custom_fields?: ProcoreCustomFields

  origin_id?: string | null
  origin_data?: string | null
  origin_code?: string | null

  /** Create and sync: the generated project number is already held by another active project. */
  warnings?: ProcoreProjectWarning[]

  created_at?: string
  updated_at?: string
}

export type ProcoreProjectCreationSource =
  | "mfe_single"
  | "mfe_bulk"
  | "api_single"
  | "api_bulk"
  | "erp_import"
  | "api_sync"
  | "internal_other"

export type ProcoreProjectWorkScope =
  | "new_construction"
  | "renovation_alteration"
  | "maintenance_service"

export type ProcoreProjectDeliveryMethod =
  | "construction_management_at_risk_cmar"
  | "construction_manager_as_agent_owners_rep"
  | "design_bid_build_dbb"
  | "design_build_db"
  | "indefinite_delivery_indefinite_quantity_idiq"
  | "integrated_project_delivery"
  | "multi_prime"
  | "public_private_partnership_p3"
  | "other"

export type ProcoreProjectPriority = "low" | "medium" | "high"

export type ProcoreProjectFlag = "Red" | "Yellow" | "Green"

export interface ProcoreOffice extends ProcoreReference {
  address?: string | null
  city?: string | null
  state_code?: string | null
  country_code?: string | null
  zip?: string | null
  phone?: string | null
  fax?: string | null
  division?: string | null
  logo?: { id?: number; name?: string; url?: string }
}

export interface ProcoreProjectWarning {
  code: string
  message: string
  conflicting_project_id: number
}

export type ProcoreProjectSortField = "name" | "display_name" | "project_number" | "status"

/**
 * List Projects. Only active projects are listed unless `filters.by_status` says otherwise; a user
 * without full company admin permissions sees only the projects they were added to.
 */
export interface ProcoreListProjectsOptions extends ProcorePageOptions {
  /** Defaults to `normal`. */
  view?: "compact" | "normal" | "extended"
  sort?: ProcoreSort<ProcoreProjectSortField>
  filters?: ProcoreProjectFilters
}

export type ProcoreListProjectIdsOptions = Omit<ProcoreListProjectsOptions, "view" | "per_page">

/** A filter taking one id or several, such as `by_stage`. */
type ProcoreIdFilter = number | number[]

export interface ProcoreProjectFilters {
  by_status?: "All" | "Active" | "Inactive"
  /** Projects whose name matches. */
  name?: string
  project_number?: string
  id?: number[]
  origin_id?: string
  created_at?: ProcoreDateRange
  updated_at?: ProcoreDateRange
  synced?: boolean
  vendor_id?: number
  is_demo?: boolean
  template?: boolean
  /** Values of custom fields to match, keyed by definition id: `{ 1: true, 5: [4, 3] }`. */
  custom_fields?: Record<number, string | number | boolean | number[]>
  by_owner_type?: ProcoreIdFilter
  by_department?: ProcoreIdFilter
  by_region?: ProcoreIdFilter
  by_office?: ProcoreIdFilter
  by_program?: ProcoreIdFilter
  by_stage?: ProcoreIdFilter
  by_type?: ProcoreIdFilter
  by_bid_type?: ProcoreIdFilter
}

export interface ProcoreGetProjectOptions extends ProcoreRequestOptions {
  /** `minimal` answers a dozen fields. Defaults to every field. */
  view?: "minimal"
}

export interface ProcoreWriteProjectOptions extends ProcoreRequestOptions {
  /** Runs the validations of the company's configurable field set. Defaults to false. */
  run_configurable_validations?: boolean
}

/** The fields create, update and sync share. Country and state codes are ISO 3166 alpha-2. */
interface ProcoreProjectFields {
  name?: string
  project_number?: string
  description?: string
  active?: boolean
  address?: string
  city?: string
  zip?: string
  country_code?: string
  state_code?: string
  phone?: string
  /** Such as `US/Pacific`. */
  time_zone?: string
  square_feet?: number
  designated_market_area?: string
  store_number?: string
  accounting_project_number?: string
  public_notes?: string
  flag?: ProcoreProjectFlag
  image_id?: number
  office_id?: number
  program_id?: number
  /** Null or left out leaves the project unassigned. */
  portfolio_program_uuid?: string | null
  project_stage_id?: number
  project_type_id?: number
  project_bid_type_id?: number
  project_owner_type_id?: number
  project_region_id?: number
  project_sector_id?: number
  /** A project of the company with `template: true`. */
  project_template_id?: number
  /** Every department of the project: an id left out is removed. */
  department_ids?: number[]
  sector?: string | null
  work_scope?: ProcoreProjectWorkScope | null
  delivery_method?: ProcoreProjectDeliveryMethod | null
  start_date?: string
  completion_date?: string
  warranty_start_date?: string
  warranty_end_date?: string
  /** @deprecated Mirrors `start_date`. */
  estimated_start_date?: string
  /** @deprecated Mirrors `completion_date`. */
  estimated_completion_date?: string
  total_value?: number
  /** @deprecated Mirrors `total_value`. */
  estimated_value?: number
  origin_id?: string | null
  origin_data?: string | null
}

/** Create Project. The project is active unless `active: false`. */
export interface ProcoreCreateProjectInput extends ProcoreProjectFields {
  name: string
  code?: string
  locale?: string
  latitude?: number
  longitude?: number
  parent_job_id?: number
  estimated_budget?: number
  priority?: ProcoreProjectPriority
  /** Defaults to false. */
  erp_integrated?: boolean
  /** Gives the project the next number no active project holds; `project_number` is ignored. */
  advance_to_next_project_number?: boolean
  /** Copies the company's standard cost codes. Defaults to false. */
  enable_copy_of_standard_cost_codes?: boolean
  override_start_date?: string
  override_start_date_check?: boolean
  override_end_date?: string
  override_end_date_check?: boolean
  /** The project's currency, which must be in the company's exchange rates. */
  currency_configuration?: {
    /** Such as `USD`. */
    currency_iso_code: string
    /** A fixed project-to-company rate instead of the company's. */
    exchange_rate_override?: number | null
  } | null
  origin_code?: string | null
}

/** Update Project. */
export interface ProcoreUpdateProjectInput extends ProcoreProjectFields {
  county?: string
  fax?: string
  locale?: string
  parent_job_id?: number
  standard_cost_code_list_id?: number
  erp_integrated?: boolean
  origin_code?: string | null
  /** A custom field's value, keyed by its definition id: `custom_field_123`. */
  [customField: `custom_field_${number}`]: string | number | boolean | number[] | null | undefined
}

/**
 * One project of a Sync Projects batch: updated when `id` or `origin_id` matches a project,
 * created otherwise. Procore advises against sync for creating many projects.
 */
export interface ProcoreSyncProjectInput extends ProcoreProjectFields {
  id?: number
  estimated_budget?: number
  priority?: ProcoreProjectPriority
  /** On a created project only; see {@link ProcoreCreateProjectInput}. */
  advance_to_next_project_number?: boolean
  enable_copy_of_standard_cost_codes?: boolean
}

/** The tools whose filters a project lists. */
export type ProcoreFilterTool = "commitments" | "change_orders" | "direct_costs"

export interface ProcoreProjectFiltersOptions extends ProcoreRequestOptions {
  tool: ProcoreFilterTool
  /** The tab of the tool, as Procore names it. */
  tab: string
}

export interface ProcoreProjectFilterList {
  filters?: ProcoreProjectFilter[]
  saved_filters?: ProcoreProjectFilter[]
}

export interface ProcoreProjectFilter {
  /** Order of the filter. */
  index?: number
  /** The field it filters on. */
  key?: string
  /** The path that lists its values. */
  endpoint?: string
  value?: string
  type?: string
}

export interface ProcoreProjectFilterValue {
  key?: string
  value?: string
  groupId?: string
}

/** A logo from a completed upload. See Procore's Company Uploads and Project Uploads. */
export interface ProcoreProjectLogoInput {
  upload_uuid: string
  file_name?: string
}
