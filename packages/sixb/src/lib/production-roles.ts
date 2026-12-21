import type { ProcessRole } from "@sixb/core/internal/machine"

/**
 * Every long-running production role. Each one reaches the event plane, so it refuses providers
 * that live in one process, and brings the storage schema up to date at startup unless told not to.
 * Core holds the list, which sizes each role's database connections (`SIXB_ROLE`).
 */
export type ProductionRole = ProcessRole
