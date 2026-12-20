/**
 * Whether a provider reaches beyond the process that created it.
 *
 * Required on {@link Broker}, with no default, and declared by a storage that holds its rows in this
 * process. Production roles refuse to start against `"process"` storage, and tell what a
 * `"process"` broker leaves out: they can only know what the provider declares.
 */
export type ProviderScope =
  /** Holds its state in this process: in-memory, or a per-process file handle. */
  | "process"
  /** Reaches a service every process can reach: Redis, NATS, Postgres. */
  | "shared"
