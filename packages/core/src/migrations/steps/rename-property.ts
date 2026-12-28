import type { OntologyMigrationStep } from "../types"
import {
  hasProperty,
  holdsWrites,
  leavesValues,
  quoted,
  sameValueTarget,
  type StepKind,
  valueTargetGone,
  valueTargetRefused,
  withoutProperty,
  withProperty,
} from "./kind"

type RenameProperty = Extract<OntologyMigrationStep, { kind: "renameProperty" }>

export const renameProperty: StepKind<RenameProperty> = {
  phase: 0,

  describe: (step) => `renames '${step.from}' to '${step.to}'`,

  refused(step, type, typeName) {
    if (step.from === step.to) return `renames '${step.from}' to itself.`
    return valueTargetRefused(`renames '${step.from}' to`, step.to, type, typeName)
  },

  inert(step, type, typeName) {
    if (holdsWrites(type, step.from)) {
      return `renames '${step.from}', which ${typeName} declares again`
    }
    return valueTargetGone(`renames '${step.from}' to`, step.to, type, typeName)
  },

  appliesTo: (step, concrete, declaring) =>
    !holdsWrites(concrete, step.from) && sameValueTarget(concrete, declaring, step.to),

  subjects: (step) => [
    { role: "property", id: step.from },
    { role: "renamedTo", id: step.to },
  ],

  pending(step, stored) {
    const from = stored.properties[step.from]
    if (from === undefined || from.mode === "telemetry" || from.computed) return false
    return !hasProperty(stored, step.to)
  },

  apply(step, stored) {
    const { unknown: _unknown, ...moved } = stored.properties[step.from]!
    return withProperty(withoutProperty(stored, step.from), step.to, moved)
  },

  blocked(step, stored, typeName) {
    if (stored.properties[step.from]?.computed) {
      return `the stored '${step.from}' is computed: nobody wrote a value to move.`
    }
    if (!hasProperty(stored, step.from) || !hasProperty(stored, step.to)) return null
    return `the stored ${typeName} already has '${step.to}'.`
  },

  storedKey: (step, propertyId) => (propertyId === step.to ? step.from : undefined),

  suggest(change) {
    if (!leavesValues(change)) return null
    return { verb: "rename", call: `renameProperty(${quoted(change.propertyId)}, "<new id>")` }
  },

  storeStep: (step, context) => ({
    kind: "renameProperty",
    from: step.from,
    to: step.to,
    unique: context.uniqueMoves.has(step.from) ? "move" : "drop",
    ...(context.computed.has(step.from) ? { staged: true as const } : {}),
  }),
}
