/**
 * A place a provider connects to, as it declares on its own `endpoints` (`Storage`, `LakeStorage`,
 * `BlobStorage`, `Broker`, `Queues`).
 *
 * A branch runs with production's keys, so its sandbox lets through only the project's own
 * services: what its providers declare, and what the deployment adds (`SIXB_BRANCH_ALLOW`). That
 * keeps code nobody reviewed from making live side effects, such as a payment or an email, with
 * those keys.
 */
export interface BranchEndpoint {
  /** What it is, as the sandbox's network policy names it, such as `"PostgreSQL"`. */
  readonly name: string
  /**
   * Where it is: an `https://` URL, whose origin is reached, such as an S3 endpoint; or a service
   * reached over TCP, as `host:port`, such as `db.example.com:5432`. A URL of another scheme, such
   * as `redis://`, is refused: name its host and port instead.
   */
  readonly url: string
}
