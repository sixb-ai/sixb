import type { SamsaraId } from "./common"

/** The organization the token belongs to. */
export interface SamsaraOrganization {
  id: SamsaraId
  name: string
  carrierSettings?: {
    carrierName?: string
    /** US DOT number; 0 when none is set. */
    dotNumber?: number
    mainOfficeAddress?: string
  }
}
