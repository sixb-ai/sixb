import {
  DurableFileUploadSessions,
  type FileUploadSessionPersistence,
  type FileUploadSessionPersistenceBackend,
} from "./provider"
import type {
  CountRunUploadInput,
  CreateFileUploadSessionInput,
  FileUploadSession,
  ListAbandonedFileUploadSessionsInput,
} from "./types"
import { isAbandonedFileUploadSession, shouldDeleteFileUploadSession } from "./utils"

/** What a run stored, and when it last did. */
interface RunCount {
  readonly sizeBytes: number
  readonly updatedAt: Date
}

export interface InMemoryFileUploadSessionsSnapshot {
  readonly sessions: ReadonlyMap<string, FileUploadSession>
  readonly runCounts: ReadonlyMap<string, RunCount>
}

/**
 * In-memory {@link FileUploadSessionStore}: the shared durable state machine over a Map.
 *
 * Sessions live only in this process's memory: they do not survive a restart and are not
 * shared across instances, so staged uploads need a single instance. `@sixb/pg` and
 * `@sixb/sqlite` provide durable stores. Reapable sessions are also reaped on `create`.
 */
export class InMemoryFileUploadSessions extends DurableFileUploadSessions {
  private readonly sessionsById: Map<string, FileUploadSession>
  private readonly runCounts: Map<string, RunCount>

  constructor() {
    const sessionsById = new Map<string, FileUploadSession>()
    const runCounts = new Map<string, RunCount>()
    super(new InMemoryFileUploadSessionBackend(sessionsById, runCounts))
    this.sessionsById = sessionsById
    this.runCounts = runCounts
  }

  override async create(input: CreateFileUploadSessionInput): Promise<FileUploadSession> {
    await this.cleanupExpired()
    return super.create(input)
  }

  snapshot(): InMemoryFileUploadSessionsSnapshot {
    return structuredClone({ sessions: this.sessionsById, runCounts: this.runCounts })
  }

  restore(snapshot: InMemoryFileUploadSessionsSnapshot): void {
    this.sessionsById.clear()
    for (const [id, session] of snapshot.sessions) {
      this.sessionsById.set(id, structuredClone(session))
    }
    this.runCounts.clear()
    for (const [id, count] of snapshot.runCounts) this.runCounts.set(id, structuredClone(count))
  }
}

class InMemoryFileUploadSessionBackend implements FileUploadSessionPersistenceBackend {
  private readonly persistence: FileUploadSessionPersistence
  // Every await yields; chaining transactions keeps read-modify-write atomic.
  private tail: Promise<unknown> = Promise.resolve()

  constructor(sessionsById: Map<string, FileUploadSession>, runCounts: Map<string, RunCount>) {
    this.persistence = new InMemoryFileUploadSessionPersistence(sessionsById, runCounts)
  }

  read<T>(run: (persistence: FileUploadSessionPersistence) => Promise<T>): Promise<T> {
    return run(this.persistence)
  }

  transaction<T>(run: (persistence: FileUploadSessionPersistence) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => run(this.persistence))
    this.tail = result.catch(() => undefined)
    return result
  }
}

class InMemoryFileUploadSessionPersistence implements FileUploadSessionPersistence {
  constructor(
    private readonly sessionsById: Map<string, FileUploadSession>,
    private readonly runCounts: Map<string, RunCount>
  ) {}

  async now(): Promise<Date> {
    return new Date()
  }

  async insert(session: FileUploadSession): Promise<boolean> {
    if (this.sessionsById.has(session.id)) return false
    this.sessionsById.set(session.id, session)
    return true
  }

  async get(uploadId: string): Promise<FileUploadSession | null> {
    return this.sessionsById.get(uploadId) ?? null
  }

  async update(session: FileUploadSession): Promise<void> {
    this.sessionsById.set(session.id, session)
  }

  async listAbandoned(
    input: ListAbandonedFileUploadSessionsInput
  ): Promise<readonly FileUploadSession[]> {
    return [...this.sessionsById.values()]
      .filter(
        (session) =>
          session.projectId === input.projectId &&
          isAbandonedFileUploadSession(session, input.now.getTime())
      )
      .sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime())
      .slice(0, input.limit)
  }

  async countRunUpload(input: CountRunUploadInput, now: Date): Promise<boolean> {
    const key = JSON.stringify([input.projectId, input.runId])
    const sizeBytes = (this.runCounts.get(key)?.sizeBytes ?? 0) + input.sizeBytes
    if (sizeBytes > input.maxBytes) return false

    this.runCounts.set(key, { sizeBytes, updatedAt: now })
    return true
  }

  async deleteRunCounts(until: Date): Promise<void> {
    for (const [key, count] of this.runCounts) {
      if (count.updatedAt.getTime() <= until.getTime()) this.runCounts.delete(key)
    }
  }

  async deleteReapable(now: Date): Promise<number> {
    let deleted = 0
    for (const [id, session] of this.sessionsById) {
      if (shouldDeleteFileUploadSession(session, now.getTime())) {
        this.sessionsById.delete(id)
        deleted += 1
      }
    }
    return deleted
  }
}
