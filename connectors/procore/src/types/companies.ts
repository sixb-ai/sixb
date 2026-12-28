import type { ProcorePageOptions } from "./common"

/** A company visible to the connected user or the service account. */
export interface ProcoreCompany {
  id: number
  name?: string
  is_active?: boolean
  logo_url?: string
  /** Whether the company has the Procore Construction Network business experience. */
  pcn_business_experience?: boolean | null
  /** Whether the connected user is an active employee of this company: true for one at most. */
  my_company?: boolean | null
}

export interface ProcoreListCompaniesOptions extends ProcorePageOptions {
  /** Includes the free companies Procore leaves out by default. */
  include_free_companies?: boolean
  /**
   * Sent as the `Procore-Company-Id` header. A connected user needs none; Procore requires it from
   * a service account, which names a company where the app is installed.
   */
  companyId?: number
}
