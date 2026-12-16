import { randomUUID } from "node:crypto"
import type { MaterializationSession } from "../materializations"
import type { OntologyVectorIndexingStorage, VectorIndexingWork } from "../vector-indexing"

export class InMemoryVectorIndexingStorage implements OntologyVectorIndexingStorage {
  constructor(
    private readonly state: Map<
      string,
      VectorIndexingWork & { projectId: string; dispatchAt: string }
    >,
    private readonly assertSession: (session: MaterializationSession, projectId: string) => void,
    private readonly run: <T>(fn: () => T) => Promise<T>
  ) {}

  async schedule(input: Parameters<OntologyVectorIndexingStorage["schedule"]>[0]) {
    this.assertSession(input.session, input.projectId)
    if (input.deleted.length) {
      const deleted = new Set(
        input.deleted.map((ref) => JSON.stringify([ref.objectTypeId, ref.primaryId]))
      )
      for (const [key, work] of this.state) {
        if (
          work.projectId === input.projectId &&
          deleted.has(JSON.stringify([work.ref.objectTypeId, work.ref.primaryId]))
        )
          this.state.delete(key)
      }
    }
    for (const request of input.requests) {
      const key = JSON.stringify([
        input.projectId,
        request.ref.objectTypeId,
        request.ref.primaryId,
        request.profile,
      ])
      this.state.set(
        key,
        structuredClone({
          ...request,
          projectId: input.projectId,
          status: "pending",
          availableAt: input.availableAt,
          dispatchAt: input.availableAt,
        })
      )
    }
  }

  async complete(input: Parameters<OntologyVectorIndexingStorage["complete"]>[0]) {
    this.assertSession(input.session, input.projectId)
    for (const entry of input.entries) {
      const key = JSON.stringify([
        input.projectId,
        entry.ref.objectTypeId,
        entry.ref.primaryId,
        entry.profile,
      ])
      const work = this.state.get(key)
      if (
        work?.configuration === entry.configuration &&
        work.sourceFingerprint === entry.sourceFingerprint
      ) {
        this.state.delete(key)
      }
    }
  }

  async dispatched(input: Parameters<OntologyVectorIndexingStorage["dispatched"]>[0]) {
    await this.run(() => {
      for (const [key, work] of this.state)
        if (work.projectId === input.projectId && input.ids.includes(work.id))
          this.state.set(key, { ...work, dispatchAt: input.nextDispatchAt })
    })
  }
  async get(input: Parameters<OntologyVectorIndexingStorage["get"]>[0]) {
    return this.run(() =>
      structuredClone(
        [...this.state.values()].find(
          (work) => work.projectId === input.projectId && work.id === input.id
        ) ?? null
      )
    )
  }

  async getBatch(input: Parameters<OntologyVectorIndexingStorage["getBatch"]>[0]) {
    return this.run(() =>
      structuredClone(
        [...this.state.values()]
          .filter((work) => work.projectId === input.projectId && work.batchId === input.batchId)
          .sort((a, b) => a.id.localeCompare(b.id))
      )
    )
  }

  async getBatchMember(input: Parameters<OntologyVectorIndexingStorage["getBatchMember"]>[0]) {
    return this.run(() => {
      const work = this.state.get(
        JSON.stringify([
          input.projectId,
          input.ref.objectTypeId,
          input.ref.primaryId,
          input.profile,
        ])
      )
      return work?.batchId === input.batchId ? structuredClone(work) : null
    })
  }

  async updateBatch(input: Parameters<OntologyVectorIndexingStorage["updateBatch"]>[0]) {
    return this.run(() => {
      const updates = new Map(input.updates.map((update) => [update.id, update]))
      const matches = [...this.state.entries()].filter(
        ([, work]) =>
          work.projectId === input.projectId && updates.get(work.id)?.expectedStatus === work.status
      )
      if (input.requireAll && matches.length !== input.updates.length) return false
      for (const [key, work] of matches) {
        const update = updates.get(work.id)!
        this.state.set(
          key,
          structuredClone({
            ...work,
            status: update.status,
            availableAt: update.availableAt,
            values: update.values ?? work.values,
            error: update.error,
          })
        )
      }
      return true
    })
  }

  async listDue(input: Parameters<OntologyVectorIndexingStorage["listDue"]>[0]) {
    return this.run(() =>
      [...this.state.values()]
        .filter(
          (work) =>
            work.projectId === input.projectId &&
            work.status !== "failed" &&
            work.dispatchAt <= input.now
        )
        .sort((a, b) => a.dispatchAt.localeCompare(b.dispatchAt) || a.id.localeCompare(b.id))
        .slice(0, input.limit)
        .map(({ values: _values, ...work }) => structuredClone(work))
    )
  }

  async update(input: Parameters<OntologyVectorIndexingStorage["update"]>[0]) {
    return this.run(() => {
      for (const [key, work] of this.state) {
        if (
          work.projectId !== input.projectId ||
          work.id !== input.id ||
          work.status !== input.expectedStatus
        )
          continue
        this.state.set(
          key,
          structuredClone({
            ...work,
            status: input.status,
            availableAt: input.availableAt,
            values: input.values ?? work.values,
            error: input.error,
          })
        )
        return true
      }
      return false
    })
  }

  async retryFailed(input: Parameters<OntologyVectorIndexingStorage["retryFailed"]>[0]) {
    return this.run(() => {
      const groups = new Map<string, string>()
      let retried = 0
      for (const [key, work] of this.state) {
        if (
          work.projectId !== input.projectId ||
          work.status !== "failed" ||
          work.ref.objectTypeId !== input.objectTypeId ||
          (input.code !== undefined && work.error?.code !== input.code)
        )
          continue

        const { batchId, error: _error, values: _values, ...request } = work
        if (batchId !== undefined && !groups.has(batchId)) groups.set(batchId, randomUUID())
        this.state.set(
          key,
          structuredClone({
            ...request,
            id: randomUUID(),
            ...(batchId === undefined ? {} : { batchId: groups.get(batchId)! }),
            status: "pending" as const,
            availableAt: input.now,
            dispatchAt: input.now,
          })
        )
        retried++
      }
      return retried
    })
  }

  async remove(input: Parameters<OntologyVectorIndexingStorage["remove"]>[0]) {
    await this.run(() => {
      for (const [key, work] of this.state)
        if (work.projectId === input.projectId && work.id === input.id) this.state.delete(key)
    })
  }
}
