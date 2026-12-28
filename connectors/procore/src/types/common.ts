/** Accepted by every client method. Connector shutdown cancels requests as well. */
export interface ProcoreRequestOptions {
  signal?: AbortSignal
}

/** The `page` and `per_page` parameters of a Procore list. Pages start at 1. */
export interface ProcorePageOptions extends ProcoreRequestOptions {
  page?: number
  /** Procore recommends at most 2,000; some lists, such as projects, accept fewer. */
  per_page?: number
}

/**
 * One page of a list, with what Procore says about the others in its `Total`, `Per-Page` and `Link`
 * headers. Pass `nextPage` back as `page` to read the next one; it is absent on the last page.
 */
export interface ProcorePage<TItem> {
  items: TItem[]
  /** Number of items across every page. */
  total?: number
  perPage?: number
  nextPage?: number
}

/**
 * A date or datetime range for a `created_at` or `updated_at` filter, in ISO 8601 with Procore's
 * `...` separator: `"2026-01-01...2026-01-31"` or `"2026-01-01T00:00:00Z...2026-01-31T00:00:00Z"`.
 */
export type ProcoreDateRange = `${string}...${string}`

/** A list sorted on a field, ascending; prefix it with `-` to sort descending. */
export type ProcoreSort<TField extends string> = TField | `-${TField}`

/**
 * What a sync action answers: the records it created or updated, and each record it could not
 * write, as it was sent, with the reasons by attribute. Procore answers HTTP 200 either way.
 */
export interface ProcoreSyncResult<TEntity, TInput> {
  entities: TEntity[]
  errors: ProcoreSyncFailure<TInput>[]
}

export type ProcoreSyncFailure<TInput> = TInput & {
  /** Reasons by attribute, such as `{ "id": ["Entity with this ID not found"] }`. */
  errors: Record<string, string[]>
}

/** An id and a name, the shape Procore uses for most references between records. */
export interface ProcoreReference {
  id?: number
  name?: string
}

/** The user who created a record. */
export interface ProcoreLoginInformation {
  id?: number
  name?: string
  /** The email address the user signs in with. */
  login?: string
}

/**
 * Values of a company's custom fields, keyed `custom_field_<definition id>`. The value's type
 * follows `data_type`.
 */
export type ProcoreCustomFields = Record<string, ProcoreCustomFieldValue>

export interface ProcoreCustomFieldValue {
  data_type?: string
  value?: string | number | boolean | ProcoreListOfValuesEntry | ProcoreListOfValuesEntry[] | null
}

export interface ProcoreListOfValuesEntry {
  id?: number
  label?: string
}
