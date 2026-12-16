/**
 * Every long-running production role. Each one reaches the event plane, so it refuses providers
 * that live in one process, and brings the storage schema up to date at startup unless told not to.
 */
export type ProductionRole = "web" | "orchestrator" | "worker" | "worker-group"
