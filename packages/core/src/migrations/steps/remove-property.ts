import type { OntologyMigrationStep } from "../types"
import { holdsWrites, leavesValues, quoted, type StepKind, withoutProperty } from "./kind"

type RemoveProperty = Extract<OntologyMigrationStep, { kind: "removeProperty" }>

export const removeProperty: StepKind<RemoveProperty> = {
  phase: 2,

  describe: (step) => `removes '${step.propertyId}'`,

  refused: () => null,

  inert(step, type, typeName) {
    if (!holdsWrites(type, step.propertyId)) return null
    return `removes '${step.propertyId}', which ${typeName} declares again`
  },

  appliesTo: (step, concrete) => !holdsWrites(concrete, step.propertyId),

  subjects: (step) => [{ role: "property", id: step.propertyId }],

  // A series is never rewritten in V1: removing telemetry stays refused. A computed property's
  // values go with its formula, without a migration.
  pending(step, stored) {
    const property = stored.properties[step.propertyId]
    return property !== undefined && property.mode !== "telemetry" && !property.computed
  },

  apply: (step, stored) => withoutProperty(stored, step.propertyId),

  blocked: () => null,

  suggest(change) {
    if (!leavesValues(change)) return null
    return { verb: "remove", call: `removeProperty(${quoted(change.propertyId)})` }
  },

  storeStep: (step) => ({ kind: "removeProperty", propertyId: step.propertyId }),
}
