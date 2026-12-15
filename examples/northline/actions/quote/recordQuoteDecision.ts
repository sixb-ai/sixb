import { defineAction, param, ref } from "@sixb/core"
import { stringEnum } from "@sixb/core/ontology"
import { businessSystemConnector } from "../../connectors/business-system"
import { Quote } from "../../ontology/customers/quote"
import { ServiceCase } from "../../ontology/service-case"

export const recordQuoteDecision = defineAction("record-quote-decision", {
  description: "Record a customer quote decision and return approved work to dispatch.",
})
  .on(Quote)
  .params({
    serviceCase: param(ref(ServiceCase)),
    decision: param(stringEnum(["approved", "declined"])),
  })
  .validate(({ target }) => {
    if (target.properties.status !== "sent" && target.properties.status !== "internal_review") {
      return {
        error: `Cannot decide ${target.properties.number}: the quote is '${target.properties.status}'.`,
      }
    }
  })
  .writeback(async ({ params, run, sixb, target }) => {
    const business = await sixb.connector(businessSystemConnector)
    return business.recordQuoteDecision(
      target.primaryId,
      params.decision,
      run.idempotencyKey ?? run.id
    )
  })
  .simulate(async ({ params, read, target }) => {
    const quote = await read
      .objects(Quote)
      .query()
      .where((item) => item.p.id.eq(target.primaryId))
      .expand(Quote.l.customer)
      .expand(Quote.l.facility)
      .expand(Quote.l.originatingVisit)
      .first()

    const customerId = quote?.links.customer?.primaryId
    const facilityId = quote?.links.facility?.primaryId
    if (!customerId || !facilityId) {
      throw new Error(
        `[Northline] Cannot simulate the decision on ${target.properties.number}: ` +
          "the quote has no customer or facility."
      )
    }

    const originatingVisitId = quote.links.originatingVisit?.primaryId
    const now = new Date().toISOString()
    const { properties } = target

    return {
      quote_id: target.primaryId,
      quote_number: properties.number,
      customer_id: customerId,
      facility_id: facilityId,
      service_case_id: params.serviceCase.primaryId,
      ...(originatingVisitId ? { originating_visit_id: originatingVisitId } : {}),
      scope: properties.scope,
      reason: properties.reason,
      amount: properties.amount,
      currency: properties.currency,
      status: params.decision,
      // A stored date can read as text: \`new Date()\` takes either.
      valid_until: new Date(properties.validUntil).toISOString().slice(0, 10),
      decision_at: now,
      updated_at: now,
    }
  })
  .edits(({ objects, params, subject, writeback }) => {
    objects(Quote).byId(subject.primaryId).update({
      status: writeback.status,
      decisionAt: writeback.decision_at,
      sourceUpdatedAt: writeback.updated_at,
    })
    objects(ServiceCase)
      .byId(params.serviceCase.primaryId)
      .update(
        params.decision === "approved"
          ? { status: "dispatching", nextAction: "Schedule approved repair" }
          : {
              status: "resolved",
              nextAction: "Document customer decision and close",
              resolutionSummary: "Customer declined the proposed repair.",
            }
      )
  })
