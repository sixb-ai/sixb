import type { ObjectReader } from "@sixb/core"
import { ServiceVisit } from "../ontology/field-service/service-visit"
import type { FieldNoteRow, VisitRow } from "./sources/contracts"
import type { AddFieldNoteInput } from "./sources/field-service-client"

/**
 * Rows the source systems would return to a write, built on a branch where the writes never leave
 * the project. Each one mirrors what its client in `lib/sources/` records for the same input.
 */

/** The note the field-service system records, as `addFieldNote` and `recordDiagnosis` return it. */
export function simulatedFieldNote(noteId: string, input: AddFieldNoteInput): FieldNoteRow {
  const now = new Date().toISOString()

  return {
    note_id: noteId,
    visit_id: input.visitId,
    equipment_id: input.equipmentId,
    technician_id: input.technicianId,
    note_type: input.noteType,
    body: input.body,
    recorded_at: now,
    updated_at: now,
  }
}

/** A visit as the field-service system holds it, with `changes` applied by the simulated write. */
export async function simulatedVisit(
  read: ObjectReader,
  visitId: string,
  workOrderId: string,
  changes: Partial<VisitRow>
): Promise<VisitRow> {
  const visit = await read
    .objects(ServiceVisit)
    .query()
    .where((item) => item.p.id.eq(visitId))
    .expand(ServiceVisit.l.technician)
    .first()

  const technicianId = visit?.links.technician?.primaryId
  if (!visit || !technicianId) {
    throw new Error(`[Northline] Cannot simulate visit '${visitId}': it has no technician.`)
  }

  const { properties } = visit

  // A reply is JSON: a field the visit doesn't have yet is left out, as the system leaves it out.
  return {
    visit_id: visitId,
    visit_number: properties.number,
    work_order_id: workOrderId,
    technician_id: technicianId,
    status: properties.status,
    scheduled_start: isoTimestamp(properties.scheduledStart),
    ...(properties.startedAt ? { started_at: isoTimestamp(properties.startedAt) } : {}),
    ...(properties.completedAt ? { completed_at: isoTimestamp(properties.completedAt) } : {}),
    ...(properties.workPerformed ? { work_performed: properties.workPerformed } : {}),
    ...(properties.diagnosisDisposition
      ? { diagnosis_disposition: properties.diagnosisDisposition }
      : {}),
    ...(properties.completionDisposition
      ? { completion_disposition: properties.completionDisposition }
      : {}),
    updated_at: new Date().toISOString(),
    ...changes,
  }
}

function isoTimestamp(value: string | Date): string {
  return new Date(value).toISOString()
}
