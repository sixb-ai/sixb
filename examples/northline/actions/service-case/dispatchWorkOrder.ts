import { type ActionTargetObject, defineAction, param, ref } from "@sixb/core"
import { fieldServiceConnector } from "../../connectors/field-service"
import { findRow } from "../../lib/sources/client-utils"
import type { VisitRow, WorkOrderRow } from "../../lib/sources/contracts"
import type { DispatchWorkOrderInput } from "../../lib/sources/field-service-client"
import { Equipment } from "../../ontology/equipment/equipment"
import { ServiceVisit } from "../../ontology/field-service/service-visit"
import { Technician } from "../../ontology/field-service/technician"
import { WorkOrder } from "../../ontology/field-service/work-order"
import { ServiceCase } from "../../ontology/service-case"

export const dispatchWorkOrder = defineAction("dispatch-work-order", {
  description: "Create and assign field work after dispatcher review.",
})
  .on(ServiceCase)
  .params({
    equipment: param(ref(Equipment)),
    technician: param(ref(Technician)),
    scheduledStart: param("timestamp"),
    scheduledEnd: param("timestamp"),
  })
  .validate(({ params, target }) => {
    if (target.properties.status !== "triage") {
      return {
        error: `Cannot dispatch ${target.properties.number}: the case is '${target.properties.status}'.`,
      }
    }
    if (params.scheduledEnd <= params.scheduledStart) {
      return { error: "Cannot dispatch work: the service window is invalid." }
    }
  })
  .writeback(async ({ params, run, sixb, target }) => {
    const fieldService = await sixb.connector(fieldServiceConnector)
    const technician = await findRow(
      (input) => fieldService.listTechnicians(input),
      (item) => item.technician_id === params.technician.primaryId
    )
    if (!technician) {
      throw new Error(`[Northline] Technician '${params.technician.primaryId}' was not found.`)
    }
    if (technician.availability !== "available") {
      throw new Error(
        `[Northline] Cannot dispatch ${target.properties.number}: ${technician.full_name} is not available.`
      )
    }

    return fieldService.dispatchWorkOrder(
      dispatchRequest(target, params),
      run.idempotencyKey ?? run.id
    )
  })
  .simulate(async ({ params, read, simulated, target }) => {
    const technician = await read.objects(Technician).get(params.technician.primaryId)
    if (!technician) {
      throw new Error(`[Northline] Technician '${params.technician.primaryId}' was not found.`)
    }
    if (technician.properties.availability !== "available") {
      throw new Error(
        `[Northline] Cannot dispatch ${target.properties.number}: ${technician.properties.name} is not available.`
      )
    }

    const request = dispatchRequest(target, params)
    const suffix = request.caseNumber.replace(/^SC-/, "")
    const now = new Date().toISOString()

    const workOrder: WorkOrderRow = {
      work_order_id: simulated.id("wo"),
      work_order_number: `WO-${suffix}`,
      service_case_id: request.serviceCaseId,
      equipment_id: request.equipmentId,
      technician_id: request.technicianId,
      title: request.title,
      priority: request.priority,
      status: "dispatched",
      scope: request.scope,
      scheduled_start: request.scheduledStart,
      scheduled_end: request.scheduledEnd,
      dispatched_at: now,
      updated_at: now,
    }

    const visit: VisitRow = {
      visit_id: simulated.id("visit"),
      visit_number: `V-${suffix}-1`,
      work_order_id: workOrder.work_order_id,
      technician_id: request.technicianId,
      status: "scheduled",
      scheduled_start: request.scheduledStart,
      updated_at: now,
    }

    return { workOrder, visit }
  })
  .edits(({ objects, params, run, subject, writeback }) => {
    const workOrder = objects(WorkOrder).create({
      id: writeback.workOrder.work_order_id,
      number: writeback.workOrder.work_order_number,
      title: writeback.workOrder.title,
      priority: writeback.workOrder.priority,
      status: writeback.workOrder.status,
      scope: writeback.workOrder.scope,
      scheduledStart: writeback.workOrder.scheduled_start,
      scheduledEnd: writeback.workOrder.scheduled_end,
      dispatchedAt: writeback.workOrder.dispatched_at,
      sourceUpdatedAt: writeback.workOrder.updated_at,
    })
    workOrder.link(WorkOrder.l.serviceCase, objects(ServiceCase).byId(subject.primaryId))
    workOrder.link(WorkOrder.l.equipment, objects(Equipment).byId(params.equipment.primaryId))
    workOrder.link(WorkOrder.l.assignee, objects(Technician).byId(params.technician.primaryId))

    const visit = objects(ServiceVisit).create({
      id: writeback.visit.visit_id,
      number: writeback.visit.visit_number,
      status: writeback.visit.status,
      scheduledStart: writeback.visit.scheduled_start,
      sourceUpdatedAt: writeback.visit.updated_at,
    })
    visit.link(ServiceVisit.l.workOrder, workOrder)
    visit.link(ServiceVisit.l.technician, objects(Technician).byId(params.technician.primaryId))

    objects(ServiceCase).byId(subject.primaryId).update({
      status: "dispatching",
      ownerName: "Elena Park",
      nextAction: "Track technician arrival",
      currentVisitId: writeback.visit.visit_id,
    })
    objects(Technician).byId(params.technician.primaryId).update({
      availability: "assigned",
      sourceUpdatedAt: run.startedAt,
    })
  })

/** The work the field-service system is asked to create, for real or on a branch. */
function dispatchRequest(
  serviceCase: ActionTargetObject<typeof ServiceCase>,
  params: {
    readonly equipment: { readonly primaryId: string }
    readonly technician: { readonly primaryId: string }
    readonly scheduledStart: Date
    readonly scheduledEnd: Date
  }
): DispatchWorkOrderInput {
  const { number, severity, title } = serviceCase.properties

  return {
    serviceCaseId: serviceCase.primaryId,
    caseNumber: number,
    equipmentId: params.equipment.primaryId,
    technicianId: params.technician.primaryId,
    title,
    priority: severity === "critical" ? "emergency" : "urgent",
    scope: `Diagnose and restore ${title}`,
    scheduledStart: params.scheduledStart.toISOString(),
    scheduledEnd: params.scheduledEnd.toISOString(),
  }
}
