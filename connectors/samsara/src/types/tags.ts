import type { SamsaraExternalIds, SamsaraId } from "./common"

/** A member of a tag. */
export interface SamsaraTagMember {
  id: SamsaraId
  name?: string
}

/** A tag and everything it groups. */
export interface SamsaraTag {
  id: SamsaraId
  name: string
  /** The parent tag in a tag hierarchy. */
  parentTagId?: SamsaraId
  parentTag?: SamsaraTagMember
  vehicles?: SamsaraTagMember[]
  drivers?: SamsaraTagMember[]
  addresses?: SamsaraTagMember[]
  /** Trailers and other powered or unpowered assets. */
  assets?: SamsaraTagMember[]
  machines?: SamsaraTagMember[]
  sensors?: SamsaraTagMember[]
  externalIds?: SamsaraExternalIds
}
