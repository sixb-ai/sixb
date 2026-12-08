/**
 * The types keep ProjectMark's field names. Its reference types every text field as a plain string;
 * the ones a record can lack are typed nullable here, so a caller handles a value that is not set.
 */

/** The id of a CRM record: a UUID, chosen by the caller when it creates the record. */
export type ProjectMarkId = string

/** An ISO 8601 instant, such as `2026-11-10T14:25:00Z`. */
export type ProjectMarkTimestamp = string

export interface ProjectMarkListOptions {
  /** Page to read, starting at 1. */
  page?: number
  /** Records per page, 500 at most. */
  amount?: number
  /** Only records updated at or after this instant. A string must be ISO 8601. */
  updatedAt?: ProjectMarkTimestamp | Date
  /** Only records created at or after this instant. A string must be ISO 8601. */
  createdAt?: ProjectMarkTimestamp | Date
}

export interface ProjectMarkAddress {
  id: string
  /** Whether this is the record's main address. */
  primary: boolean
  formattedAddress: string | null
  street: string | null
  /** The second address line, such as a suite. */
  complement: string | null
  city: string | null
  state: string | null
  zipCode: string | null
  country: string | null
}

export type ProjectMarkAddressInput = Partial<ProjectMarkAddress>

/** Another record named in a write, such as a contact to attach to an opportunity. */
export interface ProjectMarkRecordReference {
  id: ProjectMarkId
  name?: string
}

/** The options of a `select` custom field. Other kinds of field leave it empty. */
export interface ProjectMarkCustomFieldOptions {
  items?: string[]
  /** Whether several items can be selected. */
  multiple?: boolean
}

/**
 * A custom field: its definition from a resource's `customFields()`, or its value on one record.
 * Editing a value moves the record's `updatedAt`, so a list filtered by `updatedAt` returns it.
 */
export interface ProjectMarkCustomField {
  id: string
  companyId: number
  icon: string | null
  name: string
  /** The kind of field, such as `text` or `select`. ProjectMark does not publish the full list. */
  type: string
  options: ProjectMarkCustomFieldOptions
  value: string | null
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
  /** What the token's user may do with the field. */
  allowedActions: string[]
  /** The built-in field this custom field stands for, when it stands for one. */
  representativeOfEntityField: string | null
  showOnFilters: boolean
  /** On the fields of an opportunity or a project: the record the value belongs to. */
  opportunityId?: string | null
  /** On phone fields: the number as ProjectMark parsed it. */
  valueMetadata?: Record<string, unknown>
}

/** Name the field by its `id` and send its `value`. The rest is accepted as ProjectMark returned it. */
export type ProjectMarkCustomFieldInput = Partial<ProjectMarkCustomField>
