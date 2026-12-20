import type { OntologyObjectRef } from "@sixb/core/internal/materialization"
import {
  duplicateMaterializationWork,
  type prepareMaterializationWork,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  MaterializationEventWorkRecord,
  MaterializationPlanWorkItem,
  MaterializationPlanWorkRecord,
  MaterializationVectorChange,
  OntologyMaterializationEventDraft,
} from "@sixb/core/storage"

type PlanKind = MaterializationPlanWorkItem["kind"]

/**
 * The work a commit stages, kept in memory until it applies. Each statement that writes it carries
 * the items it reads as one JSON parameter, so a commit creates no table, and a kind it has no item
 * of costs nothing.
 */
export class PgSessionWork {
  private readonly recordKeys = new Set<string>()
  private readonly uniqueKeys = new Set<string>()
  private readonly plans = new Map<PlanKind, MaterializationPlanWorkRecord[]>()
  private readonly eventRecords: MaterializationEventWorkRecord[] = []
  private points = 0

  /** Adds a chunk whole, or throws when it repeats a key an earlier one staged. */
  add(records: ReturnType<typeof prepareMaterializationWork>): void {
    for (const { record, uniqueKey } of records) {
      if (this.recordKeys.has(record.recordKey) || this.uniqueKeys.has(uniqueKey)) {
        throw duplicateMaterializationWork()
      }
    }

    for (const { record, uniqueKey } of records) {
      this.recordKeys.add(record.recordKey)
      this.uniqueKeys.add(uniqueKey)

      if (record.kind === "plan") this.addPlan(record)
      else if (record.kind === "event") this.eventRecords.push(record)
      else if (record.kind === "classification" && record.entityKind === "point") this.points += 1
    }
  }

  /** Telemetry points the append classified, changed or not. */
  get classifiedPoints(): number {
    return this.points
  }

  /** Whether the commit staged an item of one of these kinds. */
  has(...kinds: readonly PlanKind[]): boolean {
    return kinds.some((kind) => this.plans.has(kind))
  }

  /** The staged items of one kind, in their canonical order. */
  items<K extends PlanKind>(kind: K): Extract<MaterializationPlanWorkItem, { kind: K }>[] {
    return [...(this.plans.get(kind) ?? [])]
      .sort(compareRecords)
      .map((record) => record.item as Extract<MaterializationPlanWorkItem, { kind: K }>)
  }

  values(kind: PlanKind): unknown[] {
    return this.items(kind).map((item) => item.value)
  }

  hasEvents(): boolean {
    return this.eventRecords.length > 0
  }

  /** Event drafts in the outbox's canonical order. */
  events(): OntologyMaterializationEventDraft[] {
    return [...this.eventRecords]
      .sort(
        (left, right) => left.eventKindRank - right.eventKindRank || compareRecords(left, right)
      )
      .map((record) => record.draft)
  }

  objectWritesByType(): ReadonlyMap<string, number> {
    const writes = new Map<string, number>()
    for (const change of [...this.items("object-upsert"), ...this.items("object-delete")]) {
      const { objectTypeId } = vectorChangeRef(change)
      writes.set(objectTypeId, (writes.get(objectTypeId) ?? 0) + 1)
    }
    return writes
  }

  private addPlan(record: MaterializationPlanWorkRecord): void {
    const staged = this.plans.get(record.item.kind)
    if (staged) staged.push(record)
    else this.plans.set(record.item.kind, [record])
  }
}

/** The object a staged upsert or delete changes. */
export function vectorChangeRef(change: MaterializationVectorChange): OntologyObjectRef {
  return change.kind === "object-upsert" ? change.value.row.ref : change.value.ref
}

/** Work keys are ASCII by construction, so this is their byte order. */
function compareRecords(
  left: { readonly sortKey: string; readonly recordKey: string },
  right: { readonly sortKey: string; readonly recordKey: string }
): number {
  return compareKeys(left.sortKey, right.sortKey) || compareKeys(left.recordKey, right.recordKey)
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
