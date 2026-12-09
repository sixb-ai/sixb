import { defineWorkflow, defineWorkflowStep, ref } from "@sixb/core"
import { AccessRequest } from "../ontology/access-request"

const recordAccessReview = defineWorkflowStep("record-access-review")
  .input({ accessRequest: ref(AccessRequest) })
  .output({ accessRequest: ref(AccessRequest), reviewed: "boolean" })
  .run(async ({ input }) => ({ accessRequest: input.accessRequest, reviewed: true }))

export const runAccessReview = defineWorkflow("run-access-review")
  .input({ accessRequest: ref(AccessRequest) })
  .then(recordAccessReview)
