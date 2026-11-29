import { isDecimalValue } from "../ontology/decimal"
import type { SchemaOrRef } from "../ontology/refs"
import type { Schema, ValueType } from "../ontology/types"
import {
  allPredicates,
  anyPredicates,
  assertPredicateShape,
  createPropertyPredicateBuilder,
  evaluatePredicate,
  notPredicate,
  type Predicate,
  type PredicateValue,
  type PropertyPredicate,
  type RuntimePropertyPredicateBuilder,
} from "../predicates"
import { childNodeOutputFields } from "./children"
import { WorkflowDefinitionError } from "./errors"
import type { WorkflowNodeDefinition, WorkflowStepOutputs } from "./types"

/**
 * A condition is a predicate of the shared predicate module, written once when the workflow is
 * defined. Its fields are flat ids, `input.<field>` and `steps.<key>.<field>`, so `all` and `any`
 * combine fields of different steps and `evaluatePredicate` reads them as they are.
 */

type RuntimeConditionSubject = { readonly p: Record<string, RuntimePropertyPredicateBuilder> }

type RuntimeConditionContext = {
  readonly input: RuntimeConditionSubject
  readonly steps: Record<string, RuntimeConditionSubject>
  all(...predicates: Predicate[]): Predicate
  any(...predicates: Predicate[]): Predicate
  not(predicate: Predicate): Predicate
}

/**
 * Calls the function `.if()` or `.endIf()` was given, once, and keeps the predicate it returns.
 * Every comparison it builds must be part of that predicate: `a && b` returns `b` alone, so a
 * comparison left out says the function combined them with `&&` or `||` instead of `all` or `any`.
 */
export function buildWorkflowCondition(input: {
  readonly workflowId: string
  readonly nodeId: string
  readonly call: ".if(...)" | ".endIf(...)"
  readonly condition: unknown
}): Predicate {
  const where = `[Sixb] Workflow "${input.workflowId}" ${input.call} on "${input.nodeId}"`
  const { condition } = input

  if (typeof condition !== "function") {
    throw new WorkflowDefinitionError(
      `${where} takes a function that returns a condition, such as ({ steps }) => steps.classify.p.kind.eq("invoice").`
    )
  }

  const createError = (message: string) => new WorkflowDefinitionError(message)
  const built = new Set<Predicate>()
  const fieldsOf = (prefix: string): RuntimeConditionSubject => ({
    p: lazyRecord((field) =>
      createPropertyPredicateBuilder(`${prefix}.${field}`, {
        subject: where,
        createError,
        wrap: (predicate) => {
          built.add(predicate)
          return predicate
        },
      })
    ),
  })
  const context: RuntimeConditionContext = {
    input: fieldsOf("input"),
    steps: lazyRecord((key) => fieldsOf(`steps.${key}`)),
    all: (...predicates) => allPredicates(predicates),
    any: (...predicates) => anyPredicates(predicates),
    not: (predicate) => notPredicate(predicate),
  }

  let predicate: unknown
  try {
    predicate = condition(context)
  } catch (error) {
    if (error instanceof WorkflowDefinitionError) throw error
    throw new WorkflowDefinitionError(
      `${where}: its condition threw. A condition only builds a predicate from input.p, steps.<key>.p, all, any and not; it runs once, when the workflow is defined.`,
      { cause: error }
    )
  }

  if (isThenable(predicate)) {
    throw new WorkflowDefinitionError(
      `${where}: its condition returned a promise. A condition is synchronous: it builds a predicate, it does not read data.`
    )
  }
  if (predicate === null || typeof predicate !== "object") {
    throw new WorkflowDefinitionError(
      `${where}: its condition must return a predicate built from input.p, steps.<key>.p, all, any or not.`
    )
  }

  assertPredicateShape(predicate, { subject: where, createError })

  const used = new Set(leaves(predicate))
  if ([...built].some((comparison) => !used.has(comparison))) {
    throw new WorkflowDefinitionError(
      `${where}: its condition builds a comparison it does not return. Combine comparisons with all(...) or any(...), not && or ||.`
    )
  }

  return predicate
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function leaves(predicate: Predicate): readonly Predicate[] {
  switch (predicate.kind) {
    case "all":
    case "any":
      return predicate.predicates.flatMap(leaves)
    case "not":
      return leaves(predicate.predicate)
    default:
      return [predicate]
  }
}

/** A record that makes each of its entries the first time it is read, as `p.<field>` reads. */
function lazyRecord<T>(create: (name: string) => T): Record<string, T> {
  return new Proxy<Record<string, T>>(
    {},
    {
      get(target, name) {
        if (typeof name !== "string") return undefined
        target[name] ??= create(name)
        return target[name]
      },
    }
  )
}

/**
 * Checks that each field a condition reads is declared, by the workflow input or by the output of
 * a node before it, and that each operator fits that field. A value type is checked once
 * `valueTypesById` is known, at startup.
 */
export function validateWorkflowCondition(input: {
  readonly workflowId: string
  readonly nodeId: string
  readonly condition: unknown
  readonly workflowInput: Readonly<Record<string, unknown>>
  readonly nodesBefore: readonly WorkflowNodeDefinition[]
  readonly valueTypesById?: ReadonlyMap<string, ValueType>
}): Predicate {
  const where = `[Sixb] Workflow "${input.workflowId}" condition on "${input.nodeId}"`
  const createError = (message: string) => new WorkflowDefinitionError(message)

  const condition = input.condition
  assertPredicateShape(condition, { subject: where, createError })

  walk(condition)
  return condition

  function walk(predicate: Predicate): void {
    if (predicate.kind === "all" || predicate.kind === "any") {
      if (predicate.predicates.length === 0) {
        throw createError(`${where}: ${predicate.kind}() needs at least one condition.`)
      }
      for (const child of predicate.predicates) walk(child)
      return
    }

    if (predicate.kind === "not") {
      walk(predicate.predicate)
      return
    }

    if (predicate.kind !== "property") {
      throw createError(
        `${where}: a condition compares fields of input and steps, with input.p.<field> or steps.<key>.p.<field>.`
      )
    }

    const schema = conditionFieldSchema(where, predicate.propertyId, input)
    assertOperatorFits(where, predicate, schema, input.valueTypesById)
  }
}

function conditionFieldSchema(
  where: string,
  fieldId: string,
  input: {
    readonly workflowInput: Readonly<Record<string, unknown>>
    readonly nodesBefore: readonly WorkflowNodeDefinition[]
  }
): SchemaOrRef {
  const fail = (message: string): never => {
    throw new WorkflowDefinitionError(`${where}: ${message}`)
  }

  if (fieldId.startsWith("input.")) {
    const field = fieldId.slice("input.".length)
    const schema = input.workflowInput[field]
    if (schema === undefined || !Object.hasOwn(input.workflowInput, field)) {
      fail(`the workflow input has no field "${field}". It declares ${list(input.workflowInput)}.`)
    }
    return schema as SchemaOrRef
  }

  const [scope, key, ...rest] = fieldId.split(".")
  const field = rest.join(".")
  if (scope !== "steps" || !key || !field) {
    fail(`"${fieldId}" is not a field of input or steps.`)
  }

  const node = input.nodesBefore.find((candidate) => candidate.key === key)
  if (!node) {
    const keys = input.nodesBefore.flatMap((candidate) =>
      nodeOutputShape(candidate) ? [candidate.key] : []
    )
    fail(
      `steps.${key} is not a node before it. ${keys.length ? `It can read ${keys.map((name) => `steps.${name}`).join(", ")}.` : "No node before it has an output."}`
    )
  }

  const shape = nodeOutputShape(node as WorkflowNodeDefinition)
  if (!shape)
    fail(`steps.${key} is a ${(node as WorkflowNodeDefinition).type} node, which has no output.`)

  const schema = (shape as Readonly<Record<string, unknown>>)[field]
  if (schema === undefined || !Object.hasOwn(shape as object, field)) {
    fail(`steps.${key} has no field "${field}". Its output declares ${list(shape as object)}.`)
  }
  return fieldSchema(schema)
}

/** What a node's run gives later nodes in `steps`: none for an action, a sleep or an end. */
function nodeOutputShape(node: WorkflowNodeDefinition): Readonly<Record<string, unknown>> | null {
  switch (node.type) {
    case "step":
      return node.step.output
    case "agent":
      return node.agentStep.output
    case "intervention":
      return node.intervention.response
    case "workflow":
    case "forEach":
      return childNodeOutputFields(node)
    case "action":
    case "sleep":
    case "end":
      return null
  }
}

/** An intervention response field may be `{ schema, required }`. */
function fieldSchema(field: unknown): SchemaOrRef {
  const isConfig = typeof field === "object" && field !== null && "schema" in field
  return (isConfig ? (field as { schema: SchemaOrRef }).schema : field) as SchemaOrRef
}

function list(shape: object): string {
  const fields = Object.keys(shape)
  return fields.length ? fields.map((field) => `"${field}"`).join(", ") : "no field"
}

/** What an operator can compare a field with. `undefined`: a value type not known yet. */
type FieldComparison =
  | {
      readonly equality: "string" | "number" | "integer" | "decimal" | "boolean" | "enum"
      readonly ordered: boolean
      readonly values?: readonly (string | number)[]
    }
  | { readonly equality: null; readonly ordered: false }

function fieldComparison(
  schema: SchemaOrRef,
  valueTypesById: ReadonlyMap<string, ValueType> | undefined
): FieldComparison | undefined {
  if (typeof schema === "string") {
    switch (schema) {
      case "string":
      case "uuid":
        return { equality: "string", ordered: false }
      case "integer":
        return { equality: "integer", ordered: true }
      case "double":
        return { equality: "number", ordered: true }
      case "decimal":
        return { equality: "decimal", ordered: true }
      case "boolean":
        return { equality: "boolean", ordered: false }
      // A date or a time is recorded as given, `2026-11-29` or a full ISO time, so no value
      // compares with it reliably: only whether it is there.
      default:
        return { equality: null, ordered: false }
    }
  }

  if (schema.type === "enum") {
    return { equality: "enum", ordered: schema.valueType === "integer", values: schema.values }
  }

  if (schema.type === "valueTypeRef") {
    const resolved: Schema | undefined =
      valueTypesById?.get(schema.valueTypeId)?.schema ?? schema._resolved
    return resolved === undefined ? undefined : fieldComparison(resolved, valueTypesById)
  }

  // A reference, a list, a map or an object: only whether it is there.
  return { equality: null, ordered: false }
}

const ORDERED_OPERATORS = new Set(["gt", "gte", "lt", "lte"])

function assertOperatorFits(
  where: string,
  predicate: PropertyPredicate,
  schema: SchemaOrRef,
  valueTypesById: ReadonlyMap<string, ValueType> | undefined
): void {
  if (predicate.op === "isPresent" || predicate.op === "isMissing") return

  const comparison = fieldComparison(schema, valueTypesById)
  if (comparison === undefined) return

  const field = predicate.propertyId
  const fail = (message: string): never => {
    throw new WorkflowDefinitionError(`${where}: ${field} ${message}`)
  }

  if (comparison.equality === null) {
    fail("can only be checked with isPresent() or isMissing().")
  }
  if (ORDERED_OPERATORS.has(predicate.op) && !comparison.ordered) {
    fail(`is not a number, so ${predicate.op}() cannot compare it. Use eq() or notEq().`)
  }
  if (predicate.value === null) {
    fail(`is never null in a workflow. Use isMissing() for a step that was skipped.`)
  }

  const value = predicate.value as Exclude<PredicateValue, null>
  if (!valueFits(comparison, value)) {
    fail(`cannot equal ${JSON.stringify(value)}: ${describeComparison(comparison)}.`)
  }
}

function valueFits(comparison: FieldComparison, value: string | number | boolean): boolean {
  switch (comparison.equality) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number"
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
    case "decimal":
      return typeof value === "string" && isDecimalValue(value)
    case "boolean":
      return typeof value === "boolean"
    case "enum":
      return comparison.values?.includes(value as string | number) === true
    case null:
      return false
  }
}

function describeComparison(comparison: FieldComparison): string {
  switch (comparison.equality) {
    case "enum":
      return `it is one of ${comparison.values?.map((value) => JSON.stringify(value)).join(", ")}`
    case "decimal":
      return 'it is a decimal, compared with a string such as "12.50"'
    case "integer":
      return "it is a whole number"
    default:
      return `it is a ${comparison.equality}`
  }
}

/**
 * Whether a run's condition holds, read from the workflow input and the outputs as the run records
 * them (their snapshots), so a run evaluates the same values live and once recovered. A field of a
 * step that was skipped is missing: `eq` is false, `notEq` and `isMissing` true.
 */
export function evaluateWorkflowCondition(
  condition: Predicate,
  state: {
    readonly workflowInput: Readonly<Record<string, unknown>>
    readonly steps: WorkflowStepOutputs
  }
): boolean {
  const properties: Record<string, unknown> = {}
  for (const fieldId of conditionFieldIds(condition)) {
    properties[fieldId] = readConditionField(fieldId, state)
  }

  return evaluatePredicate(condition, { properties })
}

function readConditionField(
  fieldId: string,
  state: {
    readonly workflowInput: Readonly<Record<string, unknown>>
    readonly steps: WorkflowStepOutputs
  }
): unknown {
  if (fieldId.startsWith("input.")) return state.workflowInput[fieldId.slice("input.".length)]

  const [, key = "", ...field] = fieldId.split(".")
  return state.steps[key]?.[field.join(".")]
}

function conditionFieldIds(predicate: Predicate): readonly string[] {
  switch (predicate.kind) {
    case "all":
    case "any":
      return predicate.predicates.flatMap(conditionFieldIds)
    case "not":
      return conditionFieldIds(predicate.predicate)
    case "property":
      return [predicate.propertyId]
    default:
      return []
  }
}

/**
 * A node's condition as the workflow's shape records it: the predicate itself, which is plain
 * data. One owner for every place that serializes a workflow, its API and Review included.
 */
export function workflowConditionShape(node: WorkflowNodeDefinition): Predicate | undefined {
  return node.condition
}
