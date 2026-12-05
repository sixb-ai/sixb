import { isActionDefinition } from "../actions"
import type { AgentSkillCatalog, AgentToolCatalog } from "../agents"
import type { ModelCatalog } from "../models"
import {
  assertValidLanguageModel,
  isLanguageModelTier,
  selectLanguageModel,
} from "../models/catalog"
import { isModelReasoning, modelReasoningSupportIssue } from "../models/language-model"
import type { SchemaOrRef, ValueType } from "../ontology"
import { validateSchemaOrRefValue } from "../ontology/refs"
import type { SandboxFactory } from "../sandboxes"
import {
  type SandboxEnvironment,
  sandboxCredentialIssue,
  staticSandboxRecipe,
} from "../sandboxes/configuration"
import { SandboxError } from "../sandboxes/errors"
import type { ScheduleDefinition } from "../schedules"
import type { SecurityDefinitionCatalog } from "../security"
import { assertWorkflowChildren, childNodeOutputFields, forEachPolicy } from "./children"
import { workflowConcurrency } from "./concurrency"
import { validateWorkflowCondition } from "./conditions"
import { WorkflowDefinitionError, WorkflowValidationError } from "./errors"
import type {
  AgentStepDefinition,
  InterventionDefinition,
  InterventionFieldConfig,
  InterventionResponseConfig,
  StepDefinition,
  WorkflowActionNodeDefinition,
  WorkflowAgentNodeDefinition,
  WorkflowChildNodeDefinition,
  WorkflowDefinition,
  WorkflowEndNodeDefinition,
  WorkflowForEachNodeDefinition,
  WorkflowInterventionNodeDefinition,
  WorkflowNodeDefinition,
  WorkflowSleepNodeDefinition,
  WorkflowStepNodeDefinition,
  WorkflowTriggerDefinition,
} from "./types"

export function assertNonEmpty(
  value: string,
  subject: "Step" | "Agent step" | "Workflow" | "Intervention",
  field: string
): void {
  if (!value.trim()) {
    throw new WorkflowDefinitionError(`${subject} ${field} must not be empty.`)
  }
}

export function isStepDefinition(value: unknown): value is StepDefinition {
  return (
    isRecord(value) &&
    value.kind === "step" &&
    typeof value.id === "string" &&
    isRecord(value.input) &&
    isRecord(value.output) &&
    typeof value.handler === "function"
  )
}

export function isAgentStepDefinition(value: unknown): value is AgentStepDefinition {
  return (
    isRecord(value) &&
    value.kind === "agentStep" &&
    typeof value.id === "string" &&
    (value.model === undefined ||
      isLanguageModelTier(value.model) ||
      isLanguageModel(value.model)) &&
    (value.reasoning === undefined || isModelReasoning(value.reasoning)) &&
    (value.maxSteps === undefined || Number.isSafeInteger(value.maxSteps)) &&
    typeof value.instructions === "string" &&
    isStringArray(value.groupIds) &&
    isStringArray(value.toolNames) &&
    isStringArray(value.skillNames) &&
    isRecord(value.input) &&
    isRecord(value.output) &&
    typeof value.prompt === "function"
  )
}

export function isInterventionDefinition(value: unknown): value is InterventionDefinition {
  return (
    isRecord(value) &&
    value.kind === "intervention" &&
    typeof value.id === "string" &&
    isRecord(value.input) &&
    isRecord(value.response) &&
    (value.defaults === undefined || typeof value.defaults === "function")
  )
}

export function isWorkflowDefinition(value: unknown): value is WorkflowDefinition {
  return (
    isRecord(value) &&
    value.kind === "workflow" &&
    typeof value.id === "string" &&
    isRecord(value.input) &&
    (value.output === undefined || isRecord(value.output)) &&
    Array.isArray(value.triggers) &&
    Array.isArray(value.nodes)
  )
}

/** `valueTypesById` lets conditions on value types be checked too, as startup does. */
export function validateWorkflowDefinition(
  value: unknown,
  options: { readonly valueTypesById?: ReadonlyMap<string, ValueType> } = {}
): asserts value is WorkflowDefinition {
  if (!isWorkflowDefinition(value)) {
    throw new WorkflowDefinitionError("Invalid workflow definition.")
  }

  assertNonEmpty(value.id, "Workflow", "id")

  if (value.nodes.length === 0) {
    throw new WorkflowDefinitionError(`Workflow "${value.id}" must contain at least one node.`)
  }

  if (value.concurrency !== undefined) workflowConcurrency(value.id, value.concurrency)

  const nodeIds = new Set<string>()
  const nodeKeys = new Set<string>()

  for (const [index, node] of value.nodes.entries()) {
    validateWorkflowNodeDefinition(value.id, node)

    if (node.type === "end" && node.mapper !== undefined && value.output === undefined) {
      throw new WorkflowDefinitionError(
        `Workflow "${value.id}" end "${node.id}" returns an output the workflow does not declare. Add .output({...}) before the first node.`
      )
    }

    if (node.condition !== undefined) {
      validateWorkflowCondition({
        workflowId: value.id,
        nodeId: node.id,
        condition: node.condition,
        workflowInput: value.input,
        nodesBefore: value.nodes.slice(0, index),
        ...(options.valueTypesById ? { valueTypesById: options.valueTypesById } : {}),
      })
    }

    if (nodeIds.has(node.id)) {
      throw new WorkflowDefinitionError(
        `Duplicate workflow node id "${node.id}" in workflow "${value.id}".`
      )
    }
    nodeIds.add(node.id)

    if (nodeKeys.has(node.key)) {
      throw new WorkflowDefinitionError(
        `Duplicate workflow node key "${node.key}" in workflow "${value.id}".`
      )
    }
    nodeKeys.add(node.key)
  }

  if (value.output !== undefined) assertDeclaredOutputReachable(value, value.output)
}

/** What a run's current output can be at some point: the node that returned it, and its fields. */
interface PossibleOutput {
  /** The node whose output it is; absent for the workflow's input. */
  readonly nodeId?: string
  readonly fields: Readonly<Record<string, unknown>>
}

/**
 * A run ends with its current output at the end of the chain and at each `.endIf()` without a
 * mapper. That output is the one of the last node that ran: after a node on a condition, either
 * its own or the one before it. Each of them must carry every field `.output()` declares; their
 * values are checked when the run ends.
 */
function assertDeclaredOutputReachable(
  workflow: WorkflowDefinition,
  output: Readonly<Record<string, unknown>>
): void {
  let possible: readonly PossibleOutput[] = [{ fields: workflow.input }]

  for (const node of workflow.nodes) {
    if (node.type === "end") {
      if (node.mapper === undefined) assertOutputFields(workflow, output, possible, `"${node.id}"`)
      continue
    }

    const fields = guaranteedOutputFields(node)
    if (fields === null) continue

    const produced = { nodeId: node.id, fields }
    possible = node.condition === undefined ? [produced] : [...possible, produced]
  }

  assertOutputFields(workflow, output, possible, "the end of the workflow")
}

/** The fields a node's output always has: an intervention's optional answers are not. */
function guaranteedOutputFields(
  node: WorkflowNodeDefinition
): Readonly<Record<string, unknown>> | null {
  switch (node.type) {
    case "step":
      return node.step.output
    case "agent":
      return node.agentStep.output
    case "intervention":
      return Object.fromEntries(
        Object.entries(node.intervention.response).filter(([, field]) =>
          isInterventionResponseFieldRequired(field)
        )
      )
    case "workflow":
    case "forEach":
      return childNodeOutputFields(node)
    case "action":
    case "sleep":
    case "end":
      return null
  }
}

function assertOutputFields(
  workflow: WorkflowDefinition,
  output: Readonly<Record<string, unknown>>,
  possible: readonly PossibleOutput[],
  endingAt: string
): void {
  for (const candidate of possible) {
    const missing = Object.keys(output).find((field) => !Object.hasOwn(candidate.fields, field))
    if (missing === undefined) continue

    const source =
      candidate.nodeId === undefined ? "its input" : `the output of "${candidate.nodeId}"`
    throw new WorkflowDefinitionError(
      `[Sixb] Workflow "${workflow.id}" declares output field "${missing}", but a run that ends at ${endingAt} returns ${source}, which has no "${missing}". Return it from that node, or end earlier with .endIf(condition, output).`
    )
  }
}

export function validateWorkflowsAtStartup(options: {
  workflows: readonly WorkflowDefinition[]
  registeredSchedules: ReadonlyMap<string, ScheduleDefinition>
  registeredActionIds: ReadonlySet<string>
  valueTypesById?: ReadonlyMap<string, ValueType>
  models?: ModelCatalog
  tools: AgentToolCatalog
  skills: AgentSkillCatalog
}): readonly WorkflowDefinition[] {
  for (const workflow of options.workflows) {
    validateWorkflowDefinition(
      workflow,
      options.valueTypesById ? { valueTypesById: options.valueTypesById } : {}
    )

    for (const trigger of workflow.triggers) {
      validateWorkflowTriggerAtStartup(
        workflow.id,
        trigger,
        options.registeredSchedules,
        Object.keys(workflow.input)
      )
    }

    for (const node of workflow.nodes) {
      if (node.type === "action" && !options.registeredActionIds.has(node.action.id)) {
        throw new WorkflowDefinitionError(
          `Workflow "${workflow.id}" references unknown action "${node.action.id}". Add it to 'actions' in createSixb() or export it from 'actions/'.`
        )
      }
      if (node.type === "agent") {
        validateWorkflowAgentStepRuntimeReferences(workflow.id, node.agentStep, options)
      }
    }
  }

  assertWorkflowChildren(options.workflows)

  return options.workflows
}

/** Validate workflow task memberships once the security catalog has been composed. */
export function validateWorkflowAgentStepGroupReferences(
  workflows: readonly WorkflowDefinition[],
  security: SecurityDefinitionCatalog
): void {
  for (const workflow of workflows) {
    for (const node of workflow.nodes) {
      if (node.type !== "agent") continue
      for (const groupId of node.agentStep.groupIds) {
        if (!security.getGroupById(groupId)) {
          throw new WorkflowDefinitionError(
            `Workflow "${workflow.id}" agent step "${node.id}" references unknown group "${groupId}". Add it to 'security/groups/' or pass it to createSixb({ groups }).`
          )
        }
      }
    }
  }
}

function validateWorkflowAgentStepRuntimeReferences(
  workflowId: string,
  step: AgentStepDefinition,
  options: {
    readonly models?: ModelCatalog
    readonly tools: AgentToolCatalog
    readonly skills: AgentSkillCatalog
  }
): void {
  if (step.model === undefined && options.models?.language === undefined) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" agent step "${step.id}" needs a model. Configure 'models.language' or pass 'model' to defineAgentStep().`
    )
  }
  if (typeof step.model === "string" && options.models?.language === undefined) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" agent step "${step.id}" needs a model for tier "${step.model}". Configure 'models.language' or pass a model to defineAgentStep().`
    )
  }
  // The step's own model runs as given, so it passes the checks a catalog model passes.
  if (step.model !== undefined && typeof step.model !== "string") {
    assertValidLanguageModel(
      step.model,
      (detail) =>
        new WorkflowDefinitionError(
          `Workflow "${workflowId}" agent step "${step.id}" has an invalid language model: ${detail}.`
        )
    )
  }
  // Same rule as a catalog default: checked against the capabilities the model declares, so an
  // effort or token budget outside them fails at startup rather than on the step's first run.
  const model = selectLanguageModel(options.models?.language, step.model)
  if (step.reasoning !== undefined && model !== undefined) {
    const issue = modelReasoningSupportIssue(
      model.definition.capabilities.reasoning,
      step.reasoning
    )
    if (issue !== undefined) {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" agent step "${step.id}" cannot use its reasoning with language model "${model.providerId}/${model.modelId}": ${issue}.`
      )
    }
  }
  for (const toolName of step.toolNames) {
    if (options.tools.getByName(toolName) === null) {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" agent step "${step.id}" uses unknown project tool "${toolName}". Add it to 'tools' in createSixb().`
      )
    }
  }
  for (const skillName of step.skillNames) {
    if (options.skills.getByName(skillName) === null) {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" agent step "${step.id}" uses unknown Agent Skill "${skillName}". Add it as 'skills/${skillName}/SKILL.md'.`
      )
    }
  }
}

export function validateWorkflowInput(params: {
  readonly workflow: WorkflowDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.workflow.input,
    value: params.value,
    path: `Workflow "${params.workflow.id}" input`,
    valueTypesById: params.valueTypesById,
  })
}

/** A run's output, for a workflow that declares `.output()`: checked when the run ends. */
export function validateWorkflowOutput(params: {
  readonly workflowId: string
  readonly output: Readonly<Record<string, SchemaOrRef>>
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.output,
    value: params.value,
    path: `Workflow "${params.workflowId}" output`,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowStepInput(params: {
  readonly workflowId: string
  readonly step: StepDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.step.input,
    value: params.value,
    path: `Workflow "${params.workflowId}" step "${params.step.id}" input`,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowStepOutput(params: {
  readonly workflowId: string
  readonly step: StepDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.step.output,
    value: params.value,
    path: `Workflow "${params.workflowId}" step "${params.step.id}" output`,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowInterventionInput(params: {
  readonly workflowId: string
  readonly intervention: InterventionDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.intervention.input,
    value: params.value,
    path: `Workflow "${params.workflowId}" intervention "${params.intervention.id}" input`,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowInterventionResponse(params: {
  readonly workflowId: string
  readonly intervention: InterventionDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowInterventionResponseRecord({
    response: params.intervention.response,
    value: params.value,
    path: `Workflow "${params.workflowId}" intervention "${params.intervention.id}" response`,
    partial: false,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowInterventionDefaultResponse(params: {
  readonly workflowId: string
  readonly intervention: InterventionDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowInterventionResponseRecord({
    response: params.intervention.response,
    value: params.value,
    path: `Workflow "${params.workflowId}" intervention "${params.intervention.id}" defaultResponse`,
    partial: true,
    valueTypesById: params.valueTypesById,
  })
}

function validateWorkflowTriggerAtStartup(
  workflowId: string,
  trigger: WorkflowTriggerDefinition,
  registeredSchedules: ReadonlyMap<string, ScheduleDefinition>,
  inputFields: readonly string[]
): void {
  if (!isRecord(trigger) || trigger.type !== "schedule") {
    throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains an unsupported trigger.`)
  }
  validateScheduleWorkflowTrigger(workflowId, trigger, registeredSchedules, inputFields)
}

function validateScheduleWorkflowTrigger(
  workflowId: string,
  trigger: Extract<WorkflowTriggerDefinition, { readonly type: "schedule" }>,
  registeredSchedules: ReadonlyMap<string, ScheduleDefinition>,
  inputFields: readonly string[]
): void {
  if (typeof trigger.scheduleId !== "string" || !trigger.scheduleId.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains a schedule trigger with an empty schedule id.`
    )
  }

  const schedule = registeredSchedules.get(trigger.scheduleId)
  if (!schedule) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" references unknown schedule "${trigger.scheduleId}". Add it to 'schedules' in createSixb() or export it from 'schedules/'.`
    )
  }

  if (trigger.mapper !== undefined && typeof trigger.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" schedule "${trigger.scheduleId}" mapper must be a function.`
    )
  }

  if (trigger.mapper !== undefined && schedule.trigger.type !== "event") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" cron schedule "${trigger.scheduleId}" does not accept a mapper.`
    )
  }

  if (trigger.mapper === undefined && inputFields.length > 0) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" schedule "${trigger.scheduleId}" requires a mapper because workflow input is not empty: ${inputFields.join(", ")}.`
    )
  }
}

function validateWorkflowNodeDefinition(workflowId: string, node: WorkflowNodeDefinition): void {
  if (!isRecord(node)) {
    throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains an invalid node.`)
  }

  if (node.type === "step") {
    validateStepNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "agent") {
    validateAgentNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "intervention") {
    validateInterventionNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "action") {
    validateActionNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "sleep") {
    validateSleepNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "end") {
    validateEndNodeDefinition(workflowId, node)
    return
  }

  if (node.type === "workflow" || node.type === "forEach") {
    validateChildNodeDefinition(workflowId, node)
    return
  }

  throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains an unsupported node type.`)
}

function validateChildNodeDefinition(
  workflowId: string,
  node: WorkflowChildNodeDefinition | WorkflowForEachNodeDefinition
): void {
  if (!isWorkflowDefinition(node.workflow) || node.workflow.id !== node.id) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" node "${node.id}" must run the workflow it is named after.`
    )
  }

  if (node.type === "workflow") {
    if (node.mapper !== undefined && typeof node.mapper !== "function") {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" node "${node.id}" mapper must be a function.`
      )
    }
    return
  }

  if (typeof node.items !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" .forEach(${node.id}, items) takes a function that returns the items.`
    )
  }
  const { concurrency, results, allowFailures } = node
  forEachPolicy({ workflowId, childId: node.id, options: { concurrency, results, allowFailures } })
}

function validateEndNodeDefinition(workflowId: string, node: WorkflowEndNodeDefinition): void {
  if (typeof node.id !== "string" || !node.id.trim() || typeof node.key !== "string") {
    throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains an end without an id.`)
  }
  if (!isRecord(node.condition)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" end "${node.id}" needs the condition it ends the run on.`
    )
  }
  if (node.mapper !== undefined && typeof node.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" end "${node.id}" output must be a function.`
    )
  }
}

function validateSleepNodeDefinition(workflowId: string, node: WorkflowSleepNodeDefinition): void {
  if (typeof node.id !== "string" || !node.id.trim() || typeof node.key !== "string") {
    throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains a sleep without an id.`)
  }

  const byDuration =
    typeof node.durationMs === "number" &&
    Number.isSafeInteger(node.durationMs) &&
    node.durationMs > 0
  const byTime = typeof node.until === "function"
  if (byDuration === byTime) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" sleep "${node.id}" needs either a duration in milliseconds or a function returning { until }.`
    )
  }
}

function validateAgentNodeDefinition(workflowId: string, node: WorkflowAgentNodeDefinition): void {
  if (typeof node.id !== "string" || !node.id.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an agent step with an empty id.`
    )
  }
  if (typeof node.key !== "string" || !node.key.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains agent step "${node.id}" with an empty derived key.`
    )
  }
  if (!isAgentStepDefinition(node.agentStep)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an invalid agent node "${node.id}".`
    )
  }
  if (node.id !== node.agentStep.id) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" agent node id "${node.id}" does not match agent step definition id "${node.agentStep.id}".`
    )
  }
  if (!node.agentStep.instructions.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" agent step "${node.id}" instructions must not be empty.`
    )
  }
  assertUniqueNonEmptyAgentStepValues(workflowId, node.id, "group", node.agentStep.groupIds)
  assertUniqueNonEmptyAgentStepValues(workflowId, node.id, "tool", node.agentStep.toolNames)
  assertUniqueNonEmptyAgentStepValues(workflowId, node.id, "skill", node.agentStep.skillNames)

  // A hand-built node skips defineAgentStep, so its sandbox is checked again here.
  if (node.agentStep.sandbox !== undefined) {
    assertAgentStepSandbox(
      node.agentStep.sandbox,
      `Workflow "${workflowId}" agent step "${node.id}"`
    )
  }

  if (node.mapper !== undefined && typeof node.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" agent node "${node.id}" mapper must be a function.`
    )
  }
}

/**
 * Reject a value that cannot be an Agent step's sandbox; `step` names it in the error. A step has
 * no thread to bind params to, so only a static recipe applies. Its network must let the agent
 * reach the Sixb API. Its source access must pass the rule a project factory passes at startup.
 */
export function assertAgentStepSandbox(
  value: unknown,
  step: string
): asserts value is SandboxFactory {
  const fail = (issue: string, cause?: unknown): never => {
    throw new WorkflowDefinitionError(
      `${step} sandbox ${issue}`,
      cause === undefined ? undefined : { cause }
    )
  }

  if (!isRecord(value) || typeof value.create !== "function") {
    return fail("must be a sandbox factory with a create function.")
  }

  const { configuration } = value
  if (configuration === undefined) return
  if (!isRecord(configuration)) return fail("configuration must be a sandbox recipe object.")
  if (configuration.params !== undefined || configuration.resolve !== undefined) {
    return fail("must use a static recipe: params and resolve are not supported in workflow steps.")
  }

  let recipe: SandboxEnvironment
  try {
    recipe = staticSandboxRecipe(configuration)
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error
    // Recipe validation names the invalid field, never its value.
    return fail(`recipe is invalid: ${error.message.replace(/^\[Sixb\] /, "")}`, error)
  }

  // Sixb adds its API to every other policy when the step runs, so only none cannot reach it.
  if (recipe.network?.mode === "none") {
    return fail(
      'network mode "none" cannot run an agent: the agent needs the Sixb API. Use { mode: "restricted", allow: [...] } with the origins the project needs; Sixb adds its own.'
    )
  }

  const { auth } = configuration
  if (auth !== undefined && !(isRecord(auth) && typeof auth.authorize === "function")) {
    return fail("auth requires an authorize function.")
  }

  const credentialIssue = sandboxCredentialIssue({
    supportsRequestCredentials: value.supportsRequestCredentials === true,
    auth,
    source: recipe.source,
  })
  if (credentialIssue) fail(`is invalid: ${credentialIssue}`)
}

function assertUniqueNonEmptyAgentStepValues(
  workflowId: string,
  stepId: string,
  kind: "group" | "tool" | "skill",
  values: readonly string[]
): void {
  const seen = new Set<string>()
  for (const value of values) {
    if (!value.trim()) {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" agent step "${stepId}" has an empty ${kind} id.`
      )
    }
    if (seen.has(value)) {
      throw new WorkflowDefinitionError(
        `Workflow "${workflowId}" agent step "${stepId}" has duplicate ${kind} '${value}'.`
      )
    }
    seen.add(value)
  }
}

function isLanguageModel(value: unknown): boolean {
  return (typeof value === "object" || typeof value === "function") && value !== null
}

function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") return false
  }
  return true
}

export function validateWorkflowAgentStepInput(params: {
  readonly workflowId: string
  readonly agentStep: AgentStepDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.agentStep.input,
    value: params.value,
    path: `Workflow "${params.workflowId}" agent step "${params.agentStep.id}" input`,
    valueTypesById: params.valueTypesById,
  })
}

export function validateWorkflowAgentStepOutput(params: {
  readonly workflowId: string
  readonly agentStep: AgentStepDefinition
  readonly value: unknown
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return validateWorkflowContractRecord({
    shape: params.agentStep.output,
    value: params.value,
    path: `Workflow "${params.workflowId}" agent step "${params.agentStep.id}" output`,
    valueTypesById: params.valueTypesById,
  })
}

function validateStepNodeDefinition(workflowId: string, node: WorkflowStepNodeDefinition): void {
  if (typeof node.id !== "string" || !node.id.trim()) {
    throw new WorkflowDefinitionError(`Workflow "${workflowId}" contains a step with an empty id.`)
  }

  if (typeof node.key !== "string" || !node.key.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains step "${node.id}" with an empty derived key.`
    )
  }

  if (!isStepDefinition(node.step)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an invalid step node "${node.id}".`
    )
  }

  if (node.id !== node.step.id) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" step node id "${node.id}" does not match step definition id "${node.step.id}".`
    )
  }

  if (node.mapper !== undefined && typeof node.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" step node "${node.id}" mapper must be a function.`
    )
  }
}

function validateInterventionNodeDefinition(
  workflowId: string,
  node: WorkflowInterventionNodeDefinition
): void {
  if (typeof node.id !== "string" || !node.id.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an intervention with an empty id.`
    )
  }

  if (typeof node.key !== "string" || !node.key.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains intervention "${node.id}" with an empty derived key.`
    )
  }

  if (!isInterventionDefinition(node.intervention)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an invalid intervention node "${node.id}".`
    )
  }

  if (node.id !== node.intervention.id) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" intervention node id "${node.id}" does not match intervention definition id "${node.intervention.id}".`
    )
  }

  if (node.mapper !== undefined && typeof node.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" intervention node "${node.id}" mapper must be a function.`
    )
  }
}

function validateActionNodeDefinition(
  workflowId: string,
  node: WorkflowActionNodeDefinition
): void {
  if (typeof node.id !== "string" || !node.id.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an action with an empty id.`
    )
  }

  if (typeof node.key !== "string" || !node.key.trim()) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains action "${node.id}" with an empty derived key.`
    )
  }

  if (!isActionDefinition(node.action)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" contains an invalid action node "${node.id}".`
    )
  }

  if (node.id !== node.action.id) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" action node id "${node.id}" does not match action definition id "${node.action.id}".`
    )
  }

  if (node.mapper !== undefined && typeof node.mapper !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" action node "${node.id}" mapper must be a function.`
    )
  }
}

function validateWorkflowContractRecord(params: {
  readonly shape: Readonly<Record<string, unknown>>
  readonly value: unknown
  readonly path: string
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  if (!isRecord(params.value)) {
    throw new WorkflowValidationError(`[Sixb] ${params.path} must be an object`)
  }

  const fieldIds = new Set(Object.keys(params.shape))
  for (const fieldId of Object.keys(params.value)) {
    if (!fieldIds.has(fieldId)) {
      throw new WorkflowValidationError(`[Sixb] Unknown field '${params.path}.${fieldId}'`)
    }
  }

  for (const [fieldId, schema] of Object.entries(params.shape)) {
    const fieldValue = params.value[fieldId]
    if (fieldValue === undefined) {
      throw new WorkflowValidationError(`[Sixb] Missing required field '${params.path}.${fieldId}'`)
    }

    try {
      validateSchemaOrRefValue(
        schema as SchemaOrRef,
        fieldValue,
        `${params.path}.${fieldId}`,
        params.valueTypesById
      )
    } catch (error) {
      throw toWorkflowValidationError(error)
    }
  }

  return params.value
}

function validateWorkflowInterventionResponseRecord(params: {
  readonly response: InterventionResponseConfig
  readonly value: unknown
  readonly path: string
  readonly partial: boolean
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  if (!isRecord(params.value)) {
    throw new WorkflowValidationError(`[Sixb] ${params.path} must be an object`)
  }

  const fieldIds = new Set(Object.keys(params.response))
  for (const fieldId of Object.keys(params.value)) {
    if (!fieldIds.has(fieldId)) {
      throw new WorkflowValidationError(`[Sixb] Unknown field '${params.path}.${fieldId}'`)
    }
  }

  for (const [fieldId, field] of Object.entries(params.response)) {
    const fieldValue = params.value[fieldId]
    if (fieldValue === undefined) {
      if (!params.partial && isInterventionResponseFieldRequired(field)) {
        throw new WorkflowValidationError(
          `[Sixb] Missing required field '${params.path}.${fieldId}'`
        )
      }
      continue
    }

    try {
      validateSchemaOrRefValue(
        interventionResponseFieldSchema(field),
        fieldValue,
        `${params.path}.${fieldId}`,
        params.valueTypesById
      )
    } catch (error) {
      throw toWorkflowValidationError(error)
    }
  }

  return params.value
}

export function isInterventionFieldConfig(value: unknown): value is InterventionFieldConfig {
  return isRecord(value) && "schema" in value
}

export function interventionResponseFieldSchema(field: unknown): SchemaOrRef {
  return (isInterventionFieldConfig(field) ? field.schema : field) as SchemaOrRef
}

export function isInterventionResponseFieldRequired(field: unknown): boolean {
  return !isInterventionFieldConfig(field) || field.required !== false
}

function toWorkflowValidationError(error: unknown): WorkflowValidationError {
  if (error instanceof WorkflowValidationError) {
    return error
  }

  if (error instanceof Error) {
    return new WorkflowValidationError(error.message, { cause: error })
  }

  return new WorkflowValidationError(String(error), { cause: error })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
