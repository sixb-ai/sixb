/** Stable safety and output bounds shared by local and sandbox modes. */
export const CLI_LIMITS = {
  list: { default: 20, maximum: 1_000 },
  search: { default: 20, maximum: 50 },
  /** Mirrors the server's vector query text bound so oversized text fails before any request. */
  vectorSearchText: { maximum: 8_000 },
  telemetryHistory: { default: 100, maximum: 1_000 },
  linkPage: { default: 100, maximum: 1_000 },
  /** The server lists at most 200 members per page. */
  users: { default: 20, maximum: 200 },
  /** A page of a conversation's messages, as `sixb threads messages` prints them. */
  history: { default: 20, maximum: 100 },
  /** The server answers 10 conversations by default, 25 at most. */
  historySearch: { default: 10, maximum: 25 },
  /** The server's dataset bounds: 100 versions and 1,000 rows per page. */
  datasetVersions: { default: 20, maximum: 100 },
  datasetRows: { default: 100, maximum: 1_000 },
  inspect: {
    depth: { default: 2, maximum: 3 },
    objects: { default: 20, maximum: 100 },
    links: { default: 50, maximum: 500 },
    maximumPages: 10,
  },
} as const

export const DEFAULT_LIST_ORDER = "desc" as const
export const DEFAULT_OBJECT_ORDER_BY = "updatedAt" as const
export const DEFAULT_TELEMETRY_ORDER = "desc" as const
