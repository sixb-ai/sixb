/**
 * Every long-running production role, and what its startup has to know about itself.
 *
 * Total over the role union on purpose: a new role does not compile until it answers both
 * questions here.
 */
const PRODUCTION_ROLES = {
  serve: { onEventPlane: true, usesStorageSchema: true, singleProcess: true },
  web: { onEventPlane: true, usesStorageSchema: true, singleProcess: false },
  orchestrator: { onEventPlane: true, usesStorageSchema: true, singleProcess: false },
  worker: { onEventPlane: true, usesStorageSchema: true, singleProcess: false },
  branches: { onEventPlane: true, usesStorageSchema: true, singleProcess: false },
} as const satisfies Record<string, ProductionRoleFacts>

interface ProductionRoleFacts {
  /** Whether the role publishes to or claims from the event plane. */
  readonly onEventPlane: boolean

  /** Whether the role should bring the storage schema up to date at startup. */
  readonly usesStorageSchema: boolean

  /** Whether this role co-hosts web, orchestrator, and workers in one process (`sixb serve`). */
  readonly singleProcess: boolean
}

export type ProductionRole = keyof typeof PRODUCTION_ROLES

/**
 * The roles that migrate storage at startup, derived from the map rather than restated: a role
 * declared `usesStorageSchema: false` cannot be passed to `migrateStorageForRole` at all.
 */
export type StorageSchemaRole = {
  [Role in ProductionRole]: (typeof PRODUCTION_ROLES)[Role]["usesStorageSchema"] extends true
    ? Role
    : never
}[ProductionRole]

export function productionRoleFacts(role: ProductionRole): ProductionRoleFacts {
  return PRODUCTION_ROLES[role]
}
