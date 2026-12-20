import type { OntologyObjectRef } from "@sixb/core/internal/materialization"
import {
  cardinalityViolation,
  duplicateMaterializationWork,
  type prepareMaterializationWork,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  MaterializationCardinalityOccupantWorkRecord,
  MaterializationEventWorkRecord,
  MaterializationPlanWorkItem,
  MaterializationPlanWorkRecord,
  MaterializationVectorChange,
  OntologyMaterializationEventDraft,
} from "@sixb/core/storage"

type PlanKind = MaterializationPlanWorkItem["kind"]

/** The staged work a commit applies: its own, or the durable plan of this replacement version. */
export type PgStagedWork = PgSessionWork | { readonly planVersionId: string }

/**
 * The work an edit or a telemetry append stages, kept in memory until it applies. Each statement
 * that writes it carries the items it reads as one JSON parameter, so a commit creates no table,
 * and a kind it has no item of costs nothing. A replacement's work is in its durable plan instead.
 */
export class PgSessionWork {
  private readonly recordKeys = new Set<string>()
  private readonly uniqueKeys = new Set<string>()
  private readonly plans = new Map<PlanKind, MaterializationPlanWorkRecord[]>()
  private readonly eventRecords: MaterializationEventWorkRecord[] = []
  private readonly cardinalityRecords: MaterializationCardinalityOccupantWorkRecord[] = []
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
      else if (record.kind === "cardinality") this.cardinalityRecords.push(record)
      else if (record.kind === "classification" && record.entityKind === "point") this.points += 1
    }
  }

  /** Telemetry points the append classified, changed or not. */
  get classifiedPoints(): number {
    return this.points
  }

  /** Who may occupy each cardinality-one scope the commit changes. */
  get cardinality(): readonly MaterializationCardinalityOccupantWorkRecord[] {
    return this.cardinalityRecords
  }

  isEmpty(): boolean {
    return this.plans.size === 0
  }

  has(kind: PlanKind): boolean {
    return this.plans.has(kind)
  }

  /** The staged items of one kind, in the order a plan's lane index keeps them. */
  items<K extends PlanKind>(kind: K): Extract<MaterializationPlanWorkItem, { kind: K }>[] {
    return [...(this.plans.get(kind) ?? [])]
      .sort(compareRecords)
      .map((record) => record.item as Extract<MaterializationPlanWorkItem, { kind: K }>)
  }

  values(kind: PlanKind): unknown[] {
    return this.items(kind).map((item) => item.value)
  }

  /** Every staged item, reduced to its kind and the ref of the entity it writes. */
  refs(): unknown[] {
    return [...this.plans.values()].flatMap((records) =>
      records.map(({ item }) => {
        switch (item.kind) {
          case "object-upsert":
          case "link-upsert":
            return { kind: item.kind, value: { row: { ref: item.value.row.ref } } }
          case "point-upsert":
            return {
              kind: item.kind,
              value: { point: { series: { object: item.value.point.series.object } } },
            }
          default:
            return {
              kind: item.kind,
              value: "ref" in item.value ? { ref: item.value.ref } : {},
            }
        }
      })
    )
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

  /** Rejects a cardinality-one scope that two staged occupants claim, effective view first. */
  assertCardinality(): void {
    const claimed = new Set<string>()
    const violations: MaterializationCardinalityOccupantWorkRecord[] = []
    for (const record of this.cardinalityRecords) {
      if (!record.occupied) continue

      const scope = `${record.view}:${record.scopeSortKey}`
      if (claimed.has(scope)) violations.push(record)
      claimed.add(scope)
    }

    const [violation] = violations.sort(
      (left, right) =>
        (left.view === "effective" ? 0 : 1) - (right.view === "effective" ? 0 : 1) ||
        compareKeys(left.scopeSortKey, right.scopeSortKey)
    )
    if (!violation) return

    const { source, linkId } = violation.ref
    throw cardinalityViolation(violation.view, source.objectTypeId, linkId)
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

/** Work keys are ASCII by construction, so this is the byte order a plan's columns sort by. */
function compareRecords(
  left: { readonly sortKey: string; readonly recordKey: string },
  right: { readonly sortKey: string; readonly recordKey: string }
): number {
  return compareKeys(left.sortKey, right.sortKey) || compareKeys(left.recordKey, right.recordKey)
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
