/** Accepted by every client method. Connector shutdown cancels requests as well. */
export interface CanvaRequestOptions {
  signal?: AbortSignal
}

/** One page of a list. Pass `continuation` back to read the next page; absent on the last one. */
export interface CanvaPage<TItem> {
  items: TItem[]
  continuation?: string
}

/** A user as Canva identifies them to this app: the ids differ from one app to another. */
export interface CanvaTeamUserSummary {
  user_id: string
  team_id: string
}

export interface CanvaTeamUser {
  user_id?: string
  team_id?: string
  display_name?: string
}

export interface CanvaUser {
  id: string
  display_name?: string
}

export interface CanvaThumbnail {
  width: number
  height: number
  /** Signed URL that expires after 15 minutes. Read it with `client.download()`. */
  url: string
}

export type CanvaOwnership = "any" | "owned" | "shared"

export type CanvaSortBy =
  | "relevance"
  | "modified_descending"
  | "modified_ascending"
  | "title_descending"
  | "title_ascending"

/** Shown to users on a plan without the feature. Trials are a Canva preview feature. */
export interface CanvaTrialInformation {
  uses_remaining: number
  upgrade_url: string
}

/** A file whose length is known up front. Use `Bun.file(path)` to send a large file from disk. */
export type CanvaFileBody = Blob | ArrayBuffer | Uint8Array

export type CanvaJobStatus = "in_progress" | "success" | "failed"

/** What every asynchronous Canva job reports while it runs. */
export interface CanvaJob {
  id: string
  status: CanvaJobStatus
}

export interface CanvaJobFailure<TCode extends string = string> {
  code: TCode
  message: string
}

export interface CanvaWaitOptions extends CanvaRequestOptions {
  /** How long to poll before giving up. Defaults to 10 minutes. */
  timeoutMs?: number
}

/**
 * An asynchronous Canva operation: `create` starts the job, `get` reads it once, and `wait` polls
 * until Canva finishes it.
 */
export interface CanvaJobResource<TInput, TJob extends CanvaJob, TCompleted extends TJob> {
  create(input: TInput, options?: CanvaRequestOptions): Promise<TJob>
  get(jobId: string, options?: CanvaRequestOptions): Promise<TJob>
  /**
   * Polls with the backoff Canva recommends until the job succeeds, and returns it with its result.
   * Throws `CanvaJobError` when Canva fails the job or when `timeoutMs` passes; the job id on the
   * error lets you read the job again with `get`.
   */
  wait(job: TJob, options?: CanvaWaitOptions): Promise<TCompleted>
}
