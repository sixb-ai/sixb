import type { ActionDefinition } from "../actions"
import { isActionDefinition } from "../actions"
import { AGENT_REASONING_LEVELS, isAgentToolDefinition } from "../agents"
import { formatLanguageModelTiers, isLanguageModelTier } from "../models/catalog"
import { isModelReasoning } from "../models/language-model"
import type { SchemaOrRef } from "../ontology"
import type { Predicate } from "../predicates"
import type { SandboxFactory } from "../sandboxes"
import type { ScheduleDefinition, ScheduleDefinitionForEvent } from "../schedules"
import { isScheduleDefinition } from "../schedules"
import { isGroupDefinition } from "../security"
import { forEachPolicy } from "./children"
import { workflowConcurrency } from "./concurrency"
import { buildWorkflowCondition, validateWorkflowCondition } from "./conditions"
import { WorkflowDefinitionError } from "./errors"
import type {
  AgentStepBuilder,
  AgentStepDefinition,
  DefineAgentStepConfig,
  DefineWorkflowStepOptions,
  InterventionBuilder,
  InterventionDefaultsRuntimeHandler,
  InterventionDefinition,
  InterventionFieldConfig,
  StepBuilder,
  StepDefinition,
  StepHandler,
  WorkflowBuilder,
  WorkflowChainDefinition,
  WorkflowConcurrencyDefinition,
  WorkflowDefinition,
  WorkflowEndNodeDefinition,
  WorkflowForEachNodeDefinition,
  WorkflowNodeDefinition,
  WorkflowScheduleMapper,
  WorkflowSleepNodeDefinition,
  WorkflowStepRetryPolicy,
  WorkflowTriggerDefinition,
} from "./types"
import {
  assertAgentStepSandbox,
  assertNonEmpty,
  isAgentStepDefinition,
  isInterventionDefinition,
  isStepDefinition,
  isWorkflowDefinition,
} from "./validation"

type InterventionOptions = {
  description?: string
}

type RuntimeWorkflowInput = Record<string, SchemaOrRef>
type RuntimeWorkflowValueInput = Record<string, unknown>
type RuntimeWorkflowMapper = (...args: never[]) => unknown
type RuntimeWorkflowScheduleMapper = WorkflowScheduleMapper<unknown, RuntimeWorkflowValueInput>
type RuntimeWorkflowThenDefinition =
  | StepDefinition
  | InterventionDefinition
  | ActionDefinition
  | AgentStepDefinition
  | WorkflowDefinition
type RuntimeWorkflowThen = (
  nodeDefinition: RuntimeWorkflowThenDefinition,
  mapper?: RuntimeWorkflowMapper
) => WorkflowChainDefinition
type RuntimeWorkflowSleep = (wake: unknown, ...extraArgs: unknown[]) => WorkflowChainDefinition
type RuntimeWorkflowDraftBuilder = {
  output(output: unknown): RuntimeWorkflowDraftBuilder
  when(schedule: ScheduleDefinition): RuntimeWorkflowDraftBuilder
  when(
    schedule: ScheduleDefinitionForEvent,
    mapper: RuntimeWorkflowScheduleMapper
  ): RuntimeWorkflowDraftBuilder
  concurrency(config: unknown): RuntimeWorkflowDraftBuilder
  readonly then: RuntimeWorkflowThen
  readonly sleep: RuntimeWorkflowSleep
  readonly if: (...args: unknown[]) => unknown
  readonly endIf: (...args: unknown[]) => WorkflowChainDefinition
  readonly forEach: (...args: unknown[]) => WorkflowChainDefinition
}

/** Steps try 100 times at most: past that, a step is waiting on something, not retrying. */
const MAX_STEP_ATTEMPTS = 100

/** The longest timer the runtime keeps: a longer one fires at once. About 24.8 days. */
const MAX_TIMEOUT_MS = 2_147_483_647

/** The longest wait a run can be parked for, which keeps its wake time a valid date: 100 years. */
const MAX_WAIT_MS = 100 * 365 * 24 * 60 * 60_000

/**
 * See the action-param helper for why widened booleans are rejected. Optional
 * response fields must be an explicit literal decision so inference stays honest.
 */
type StrictBoolean<T extends boolean> = boolean extends T ? never : T

type InterventionFieldResult<TSchema extends SchemaOrRef, TRequired extends boolean> = {
  readonly schema: TSchema
  readonly required: TRequired
  readonly description?: string
}

export function interventionField<const TSchema extends SchemaOrRef>(
  schema: TSchema
): InterventionFieldResult<TSchema, true>
export function interventionField<
  const TSchema extends SchemaOrRef,
  const TRequired extends boolean = true,
>(
  schema: TSchema,
  options: {
    required?: StrictBoolean<TRequired>
    description?: string
  }
): InterventionFieldResult<TSchema, TRequired>
export function interventionField(
  schema: SchemaOrRef,
  options?: { required?: boolean; description?: string }
): InterventionFieldConfig {
  return {
    schema,
    required: options?.required ?? true,
    ...(options?.description !== undefined ? { description: options.description } : {}),
  }
}

export function defineWorkflowStep<const TId extends string>(
  id: TId,
  options?: DefineWorkflowStepOptions
): StepBuilder<TId> {
  assertNonEmpty(id, "Step", "id")
  const policy = stepPolicyFromOptions(id, options)

  return {
    input(input: RuntimeWorkflowInput): unknown {
      return {
        output(output: RuntimeWorkflowInput): unknown {
          return {
            run(handler: StepHandler<Record<string, unknown>, Record<string, unknown>>): unknown {
              return {
                kind: "step",
                id,
                input,
                output,
                handler,
                ...policy,
              }
            },
          }
        },
      }
    },
  } as unknown as StepBuilder<TId>
}

export function defineAgentStep<const TId extends string>(
  id: TId,
  config: DefineAgentStepConfig
): AgentStepBuilder<TId> {
  assertNonEmpty(id, "Agent step", "id")
  if (!isRecord(config)) {
    throw new WorkflowDefinitionError(`Agent step "${id}" config must be an object.`)
  }
  if (typeof config.instructions !== "string" || !config.instructions.trim()) {
    throw new WorkflowDefinitionError(`Agent step "${id}" instructions must not be empty.`)
  }
  if (typeof config.model === "string" && !isLanguageModelTier(config.model)) {
    throw new WorkflowDefinitionError(
      `Agent step "${id}" has unknown model tier "${config.model}". Use ${formatLanguageModelTiers()}, or pass a model.`
    )
  }
  if (config.reasoning !== undefined && !isModelReasoning(config.reasoning)) {
    throw new WorkflowDefinitionError(
      `Agent step "${id}" reasoning must be one of: ${AGENT_REASONING_LEVELS.join(", ")}, or a nonnegative budgetTokens object.`
    )
  }
  if (
    config.maxSteps !== undefined &&
    (!Number.isSafeInteger(config.maxSteps) || config.maxSteps <= 0)
  ) {
    throw new WorkflowDefinitionError(`Agent step "${id}" maxSteps must be a positive integer.`)
  }
  const { model, reasoning, maxSteps, instructions } = config
  const groupIds = groupIdsFromAgentStepConfig(id, config)
  const toolNames = toolNamesFromAgentStepConfig(id, config)
  const skillNames = skillNamesFromAgentStepConfig(id, config)
  const sandbox = sandboxFromAgentStepConfig(id, config)

  return {
    input(input: RuntimeWorkflowInput): unknown {
      return {
        output(output: RuntimeWorkflowInput): unknown {
          return {
            prompt(prompt: unknown): unknown {
              if (typeof prompt !== "function") {
                throw new WorkflowDefinitionError(`Agent step "${id}" prompt must be a function.`)
              }
              return {
                kind: "agentStep",
                id,
                ...(model === undefined ? {} : { model }),
                ...(reasoning === undefined ? {} : { reasoning }),
                ...(maxSteps === undefined ? {} : { maxSteps }),
                instructions,
                groupIds,
                toolNames,
                skillNames,
                ...(sandbox === undefined ? {} : { sandbox }),
                input,
                output,
                prompt,
              }
            },
          }
        },
      }
    },
  } as unknown as AgentStepBuilder<TId>
}

function stepPolicyFromOptions(
  stepId: string,
  options: DefineWorkflowStepOptions | undefined
): Pick<StepDefinition, "retry" | "timeoutMs"> {
  if (options === undefined) return {}

  const given: unknown = options
  if (!isRecord(given)) {
    throw new WorkflowDefinitionError(`Step "${stepId}" options must be an object.`)
  }

  const { retry, timeoutMs } = given
  if (timeoutMs !== undefined) {
    assertPositiveMs(`Step "${stepId}" timeoutMs`, timeoutMs, MAX_TIMEOUT_MS)
  }

  return {
    ...(retry === undefined ? {} : { retry: stepRetryFromOptions(stepId, retry) }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

function stepRetryFromOptions(stepId: string, retry: unknown): WorkflowStepRetryPolicy {
  if (!isRecord(retry)) {
    throw new WorkflowDefinitionError(
      `Step "${stepId}" retry must be an object, such as { attempts: 5 }.`
    )
  }

  const { attempts, backoffMs, maxBackoffMs } = retry
  if (
    attempts !== undefined &&
    (typeof attempts !== "number" ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > MAX_STEP_ATTEMPTS)
  ) {
    throw new WorkflowDefinitionError(
      `Step "${stepId}" retry.attempts must be an integer from 1 to ${MAX_STEP_ATTEMPTS}. Use 1 to turn retries off.`
    )
  }
  if (backoffMs !== undefined) {
    assertPositiveMs(`Step "${stepId}" retry.backoffMs`, backoffMs, MAX_WAIT_MS)
  }
  if (maxBackoffMs !== undefined) {
    assertPositiveMs(`Step "${stepId}" retry.maxBackoffMs`, maxBackoffMs, MAX_WAIT_MS)
  }
  if (backoffMs !== undefined && maxBackoffMs !== undefined && maxBackoffMs < backoffMs) {
    throw new WorkflowDefinitionError(
      `Step "${stepId}" retry.maxBackoffMs must not be shorter than retry.backoffMs.`
    )
  }

  return Object.freeze({
    ...(attempts === undefined ? {} : { attempts }),
    ...(backoffMs === undefined ? {} : { backoffMs }),
    ...(maxBackoffMs === undefined ? {} : { maxBackoffMs }),
  })
}

function assertPositiveMs(label: string, value: unknown, max: number): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new WorkflowDefinitionError(`${label} must be a positive whole number of milliseconds.`)
  }
  if (value > max) {
    throw new WorkflowDefinitionError(`${label} must be at most ${max.toLocaleString("en-US")} ms.`)
  }
}

function groupIdsFromAgentStepConfig(
  stepId: string,
  config: DefineAgentStepConfig
): readonly string[] {
  if (config.groups !== undefined && !Array.isArray(config.groups)) {
    throw new WorkflowDefinitionError(
      `Agent step "${stepId}" groups must be an array of group definitions.`
    )
  }
  const groupIds = Array.from(config.groups ?? [], (group) => {
    if (!isGroupDefinition(group)) {
      throw new WorkflowDefinitionError(
        `Agent step "${stepId}" groups must contain only group definitions.`
      )
    }
    return group.id
  })
  assertUniqueAgentStepValues(stepId, "group", groupIds)
  return Object.freeze(groupIds)
}

function toolNamesFromAgentStepConfig(
  stepId: string,
  config: DefineAgentStepConfig
): readonly string[] {
  if (config.tools !== undefined && !Array.isArray(config.tools)) {
    throw new WorkflowDefinitionError(
      `Agent step "${stepId}" tools must be an array of agent tool definitions.`
    )
  }
  const toolNames = Array.from(config.tools ?? [], (tool) => {
    if (!isAgentToolDefinition(tool)) {
      throw new WorkflowDefinitionError(
        `Agent step "${stepId}" tools must contain only agent tool definitions.`
      )
    }
    return tool.name
  })
  assertUniqueAgentStepValues(stepId, "tool", toolNames)
  return Object.freeze(toolNames)
}

function skillNamesFromAgentStepConfig(
  stepId: string,
  config: DefineAgentStepConfig
): readonly string[] {
  if (config.skills !== undefined && !Array.isArray(config.skills)) {
    throw new WorkflowDefinitionError(
      `Agent step "${stepId}" skills must be an array of Agent Skill names.`
    )
  }
  const skillNames = Array.from(config.skills ?? [], (name) => {
    if (typeof name !== "string" || !name.trim()) {
      throw new WorkflowDefinitionError(
        `Agent step "${stepId}" skills must contain only non-empty Agent Skill names.`
      )
    }
    return name
  })
  assertUniqueAgentStepValues(stepId, "skill", skillNames)
  return Object.freeze(skillNames)
}

function sandboxFromAgentStepConfig(
  stepId: string,
  config: DefineAgentStepConfig
): SandboxFactory | undefined {
  if (config.sandbox === undefined) return undefined

  assertAgentStepSandbox(config.sandbox, `Agent step "${stepId}"`)
  return config.sandbox
}

function assertUniqueAgentStepValues(
  stepId: string,
  kind: "group" | "tool" | "skill",
  values: readonly string[]
): void {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) {
      throw new WorkflowDefinitionError(
        `Agent step "${stepId}" ${kind}s contains duplicate ${kind} '${value}'.`
      )
    }
    seen.add(value)
  }
}

export function defineIntervention<const TId extends string>(
  id: TId,
  options?: InterventionOptions
): InterventionBuilder<TId> {
  assertNonEmpty(id, "Intervention", "id")

  return {
    input(input: RuntimeWorkflowInput): unknown {
      return {
        response(response: Record<string, unknown>): unknown {
          return createInterventionDefinition({
            id,
            input,
            response,
            description: options?.description,
          })
        },
      }
    },
  } as unknown as InterventionBuilder<TId>
}

export function defineWorkflow<const TId extends string>(id: TId): WorkflowBuilder<TId> {
  assertNonEmpty(id, "Workflow", "id")

  return {
    input(input: RuntimeWorkflowInput): unknown {
      return createWorkflowDraftBuilder({ id, input, triggers: [] })
    },
  } as unknown as WorkflowBuilder<TId>
}

/** What a draft holds before its first node: its triggers, concurrency and declared output. */
interface RuntimeWorkflowDraft {
  readonly id: string
  readonly input: RuntimeWorkflowInput
  readonly triggers: readonly WorkflowTriggerDefinition[]
  readonly concurrency?: WorkflowConcurrencyDefinition
  readonly output?: RuntimeWorkflowInput
}

/**
 * A draft holds the triggers; `.then()` turns it into a chain. Every call returns a new value and
 * leaves the one it was called on as it was, so a chain shared by two workflows stays the same.
 */
function createWorkflowDraftBuilder(draft: RuntimeWorkflowDraft): RuntimeWorkflowDraftBuilder {
  const { id } = draft
  const chain: RuntimeWorkflowChain = { ...draft, nodes: [] }

  function when(schedule: ScheduleDefinition): RuntimeWorkflowDraftBuilder
  function when(
    schedule: ScheduleDefinitionForEvent,
    mapper: RuntimeWorkflowScheduleMapper
  ): RuntimeWorkflowDraftBuilder
  function when(
    schedule: unknown,
    mapper?: unknown,
    ...extraArgs: unknown[]
  ): RuntimeWorkflowDraftBuilder {
    if (extraArgs.length > 0) {
      throw new WorkflowDefinitionError(`Invalid workflow "${id}" .when(...) call.`)
    }

    if (!isScheduleDefinition(schedule)) {
      throw new WorkflowDefinitionError(`Workflow "${id}" .when(...) only accepts schedules.`)
    }

    if (mapper !== undefined && schedule.trigger.type !== "event") {
      throw new WorkflowDefinitionError(`Workflow "${id}" cron schedules do not accept a mapper.`)
    }
    if (mapper !== undefined && !isRuntimeWorkflowScheduleMapper(mapper)) {
      throw new WorkflowDefinitionError(`Invalid workflow "${id}" .when(...) schedule mapper.`)
    }

    const trigger: WorkflowTriggerDefinition = {
      type: "schedule",
      scheduleId: schedule.id,
      ...(mapper !== undefined ? { mapper } : {}),
    }

    return createWorkflowDraftBuilder({
      ...draft,
      triggers: Object.freeze([...draft.triggers, trigger]),
    })
  }

  return {
    when,
    concurrency(config: unknown, ...extraArgs: unknown[]) {
      if (draft.concurrency) {
        throw new WorkflowDefinitionError(
          `Workflow "${id}" sets .concurrency(...) twice. Keep one call.`
        )
      }
      if (extraArgs.length > 0) {
        throw new WorkflowDefinitionError(`Invalid workflow "${id}" .concurrency(...) call.`)
      }

      return createWorkflowDraftBuilder({ ...draft, concurrency: workflowConcurrency(id, config) })
    },
    output(shape: unknown, ...extraArgs: unknown[]) {
      if (extraArgs.length > 0 || !isRecord(shape)) {
        throw new WorkflowDefinitionError(
          `Workflow "${id}" .output(...) takes the fields a run returns, such as { kind: "string" }.`
        )
      }
      if (draft.output !== undefined) {
        throw new WorkflowDefinitionError(`Workflow "${id}" declares .output(...) twice.`)
      }

      return createWorkflowDraftBuilder({ ...draft, output: shape as RuntimeWorkflowInput })
    },
    // biome-ignore lint/suspicious/noThenProperty: Workflows intentionally expose a chainable .then(...) DSL.
    then: (nodeDefinition, mapper, ...extraArgs: unknown[]) =>
      appendWorkflowNode(chain, [nodeDefinition, mapper, ...extraArgs]),
    sleep: (wake, ...extraArgs) => appendSleepNode(chain, [wake, ...extraArgs]),
    if: (...args) => conditionalBuilder(chain, args),
    endIf: (...args) => appendEndNode(chain, args),
    forEach: (...args) => appendForEachNode(chain, args),
  }
}

interface RuntimeWorkflowChain {
  readonly id: string
  readonly input: RuntimeWorkflowInput
  readonly output?: RuntimeWorkflowInput
  readonly triggers: readonly WorkflowTriggerDefinition[]
  readonly concurrency?: WorkflowConcurrencyDefinition
  readonly nodes: readonly WorkflowNodeDefinition[]
}

function appendWorkflowNode(
  chain: RuntimeWorkflowChain,
  args: readonly unknown[],
  condition?: unknown
): WorkflowChainDefinition {
  const [nodeDefinition, mapper, ...extraArgs] = args
  const { id, nodes } = chain

  if (extraArgs.length > 0) {
    throw new WorkflowDefinitionError(`Invalid workflow "${id}" .then(...) call.`)
  }
  if (mapper !== undefined && !isRuntimeWorkflowMapper(mapper)) {
    throw new WorkflowDefinitionError(`Invalid workflow "${id}" .then(...) call.`)
  }

  const node = withCondition(chain, createNode(id, nodes, nodeDefinition, mapper), condition)

  return createWorkflowDefinition({ ...chain, nodes: Object.freeze([...nodes, node]) })
}

function appendSleepNode(
  chain: RuntimeWorkflowChain,
  args: readonly unknown[],
  condition?: unknown
): WorkflowChainDefinition {
  const [wake, ...extraArgs] = args
  const { id: workflowId, nodes } = chain

  if (extraArgs.length > 0) {
    throw new WorkflowDefinitionError(`Invalid workflow "${workflowId}" .sleep(...) call.`)
  }

  const node = withCondition(chain, createSleepNode(workflowId, nodes, wake), condition)

  return createWorkflowDefinition({ ...chain, nodes: Object.freeze([...nodes, node]) })
}

/**
 * `.if(condition)`: the node `.then()` or `.sleep()` adds next carries the condition, built and
 * checked then, against the nodes before it, so its errors name that node.
 */
function conditionalBuilder(chain: RuntimeWorkflowChain, args: readonly unknown[]) {
  const [condition, ...extraArgs] = args
  if (extraArgs.length > 0 || condition === undefined) {
    throw new WorkflowDefinitionError(`Invalid workflow "${chain.id}" .if(...) call.`)
  }

  return {
    // biome-ignore lint/suspicious/noThenProperty: Workflows intentionally expose a chainable .then(...) DSL.
    then: (...thenArgs: unknown[]) => appendWorkflowNode(chain, thenArgs, condition),
    sleep: (...sleepArgs: unknown[]) => appendSleepNode(chain, sleepArgs, condition),
    forEach: (...forEachArgs: unknown[]) => appendForEachNode(chain, forEachArgs, condition),
  }
}

/**
 * `.endIf(condition, output?)`: an end node, named by its place among the workflow's ends, `end`
 * then `end-2`, as sleeps are. The output mapper is for a workflow that declares `.output()`.
 */
function appendEndNode(
  chain: RuntimeWorkflowChain,
  args: readonly unknown[]
): WorkflowChainDefinition {
  const [condition, mapper, ...extraArgs] = args
  const { id: workflowId, nodes } = chain

  if (extraArgs.length > 0) {
    throw new WorkflowDefinitionError(`Invalid workflow "${workflowId}" .endIf(...) call.`)
  }
  if (mapper !== undefined && !isRuntimeWorkflowMapper(mapper)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" .endIf(condition, output) takes a function as its output.`
    )
  }
  if (mapper !== undefined && chain.output === undefined) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" .endIf(condition, output) returns an output the workflow does not declare. Add .output({...}) before the first node, or end with the current output: .endIf(condition).`
    )
  }

  const ordinal = nodes.filter((node) => node.type === "end").length + 1
  const id = ordinal === 1 ? "end" : `end-${ordinal}`
  const key = deriveWorkflowNodeKey(id)
  assertUniqueNode(workflowId, nodes, id, key)

  const predicate = conditionFor(chain, id, ".endIf(...)", condition)
  const node: WorkflowEndNodeDefinition = {
    type: "end",
    id,
    key,
    condition: predicate,
    ...(mapper !== undefined ? { mapper } : {}),
  }

  return createWorkflowDefinition({ ...chain, nodes: Object.freeze([...nodes, node]) })
}

function withCondition(
  chain: RuntimeWorkflowChain,
  node: WorkflowNodeDefinition,
  condition: unknown
): WorkflowNodeDefinition {
  if (condition === undefined) return node

  const predicate = conditionFor(chain, node.id, ".if(...)", condition)
  return { ...node, condition: predicate } as WorkflowNodeDefinition
}

/** The predicate a condition builds for `nodeId`, checked against the nodes before it. */
function conditionFor(
  chain: RuntimeWorkflowChain,
  nodeId: string,
  call: ".if(...)" | ".endIf(...)",
  condition: unknown
): Predicate {
  const { id: workflowId } = chain

  return validateWorkflowCondition({
    workflowId,
    nodeId,
    condition: buildWorkflowCondition({ workflowId, nodeId, call, condition }),
    workflowInput: chain.input,
    nodesBefore: chain.nodes,
  })
}

/**
 * A sleep is named by its place among the workflow's sleeps, `sleep` then `sleep-2`, so a step
 * added before it keeps its name.
 */
function createSleepNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  wake: unknown
): WorkflowSleepNodeDefinition {
  const ordinal = nodes.filter((node) => node.type === "sleep").length + 1
  const id = ordinal === 1 ? "sleep" : `sleep-${ordinal}`
  const key = deriveWorkflowNodeKey(id)
  assertUniqueNode(workflowId, nodes, id, key)

  if (typeof wake === "function") {
    return { type: "sleep", id, key, until: wake }
  }

  assertPositiveMs(`Workflow "${workflowId}" .sleep(durationMs)`, wake, MAX_WAIT_MS)
  return { type: "sleep", id, key, durationMs: wake }
}

function createNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  nodeDefinition: unknown,
  mapper: RuntimeWorkflowMapper | undefined
): WorkflowNodeDefinition {
  if (isStepDefinition(nodeDefinition)) {
    return createStepNode(workflowId, nodes, nodeDefinition, mapper)
  }
  if (isAgentStepDefinition(nodeDefinition)) {
    return createAgentNode(workflowId, nodes, nodeDefinition, mapper)
  }
  if (isInterventionDefinition(nodeDefinition)) {
    return createInterventionNode(workflowId, nodes, nodeDefinition, mapper)
  }
  if (isActionDefinition(nodeDefinition)) {
    return createActionNode(workflowId, nodes, nodeDefinition, mapper)
  }
  if (isWorkflowDefinition(nodeDefinition)) {
    const { id, key } = childNodeIdentity(workflowId, nodes, nodeDefinition)
    return {
      type: "workflow",
      id,
      key,
      workflow: nodeDefinition,
      ...(mapper !== undefined ? { mapper } : {}),
    }
  }

  throw new WorkflowDefinitionError(`Invalid workflow "${workflowId}" .then(...) call.`)
}

/**
 * `.forEach(childWorkflow, items, options)`: a node named after the child workflow, as
 * `.then(childWorkflow)` is, with its policy checked here, once.
 */
function appendForEachNode(
  chain: RuntimeWorkflowChain,
  args: readonly unknown[],
  condition?: unknown
): WorkflowChainDefinition {
  const [workflow, items, options, ...extraArgs] = args
  const { id: workflowId, nodes } = chain

  if (extraArgs.length > 0 || !isWorkflowDefinition(workflow)) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" .forEach(workflow, items, options) takes a workflow first.`
    )
  }
  if (typeof items !== "function") {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" .forEach(${workflow.id}, items) takes a function that returns the items, such as ({ steps }) => steps.listThreads.threads.`
    )
  }

  const { id, key } = childNodeIdentity(workflowId, nodes, workflow)
  const node = withCondition(
    chain,
    {
      type: "forEach",
      id,
      key,
      workflow,
      items,
      ...forEachPolicy({ workflowId, childId: workflow.id, options }),
    } satisfies WorkflowForEachNodeDefinition,
    condition
  )

  return createWorkflowDefinition({ ...chain, nodes: Object.freeze([...nodes, node]) })
}

/** A child node is named after the workflow it runs, as a step node is after its step. */
function childNodeIdentity(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  child: WorkflowDefinition
): { readonly id: string; readonly key: string } {
  const key = deriveWorkflowNodeKey(child.id)
  assertNodeKey(workflowId, child.id, key)
  assertUniqueNode(workflowId, nodes, child.id, key)

  return { id: child.id, key }
}

function createWorkflowDefinition(chain: RuntimeWorkflowChain): WorkflowChainDefinition {
  return {
    kind: "workflow",
    id: chain.id,
    input: chain.input,
    ...(chain.output === undefined ? {} : { output: chain.output }),
    triggers: chain.triggers,
    ...(chain.concurrency === undefined ? {} : { concurrency: chain.concurrency }),
    nodes: chain.nodes,
    // biome-ignore lint/suspicious/noThenProperty: Workflows intentionally expose a chainable .then(...) DSL.
    then: (...args: unknown[]) => appendWorkflowNode(chain, args),
    sleep: (...args: unknown[]) => appendSleepNode(chain, args),
    if: (...args: unknown[]) => conditionalBuilder(chain, args),
    endIf: (...args: unknown[]) => appendEndNode(chain, args),
    forEach: (...args: unknown[]) => appendForEachNode(chain, args),
  } as unknown as WorkflowChainDefinition
}

function createStepNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  step: StepDefinition,
  mapper: RuntimeWorkflowMapper | undefined
): WorkflowNodeDefinition {
  const key = deriveWorkflowNodeKey(step.id)
  assertNodeKey(workflowId, step.id, key)
  assertUniqueNode(workflowId, nodes, step.id, key)

  return {
    type: "step",
    id: step.id,
    key,
    step,
    ...(mapper !== undefined ? { mapper } : {}),
  }
}

function createAgentNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  agentStep: AgentStepDefinition,
  mapper: RuntimeWorkflowMapper | undefined
): WorkflowNodeDefinition {
  const key = deriveWorkflowNodeKey(agentStep.id)
  assertNodeKey(workflowId, agentStep.id, key)
  assertUniqueNode(workflowId, nodes, agentStep.id, key)

  return {
    type: "agent",
    id: agentStep.id,
    key,
    agentStep,
    ...(mapper !== undefined ? { mapper } : {}),
  }
}

function createInterventionDefinition(input: {
  readonly id: string
  readonly input: RuntimeWorkflowInput
  readonly response: Record<string, unknown>
  readonly description?: string
}): unknown {
  const base = {
    kind: "intervention" as const,
    id: input.id,
    input: input.input,
    response: input.response,
    ...(input.description !== undefined ? { description: input.description } : {}),
  }

  const defaults = (handlerOrContext: unknown) => {
    if (typeof handlerOrContext === "function") {
      return {
        ...base,
        defaults: handlerOrContext as InterventionDefaultsRuntimeHandler,
      }
    }

    // A no-defaults intervention is still usable as a definition immediately after
    // `.response(...)`. Treating the builder method as an empty default handler keeps
    // future executor code simple if it calls `definition.defaults?.(ctx) ?? {}`.
    return {}
  }

  Object.defineProperty(base, "defaults", {
    value: defaults,
    enumerable: false,
  })

  return base
}

function createActionNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  action: ActionDefinition,
  mapper: RuntimeWorkflowMapper | undefined
): WorkflowNodeDefinition {
  const key = deriveWorkflowNodeKey(action.id)
  assertNodeKey(workflowId, action.id, key)
  assertUniqueNode(workflowId, nodes, action.id, key)

  return {
    type: "action",
    id: action.id,
    key,
    action,
    ...(mapper !== undefined ? { mapper } : {}),
  }
}

function createInterventionNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  intervention: InterventionDefinition,
  mapper: RuntimeWorkflowMapper | undefined
): WorkflowNodeDefinition {
  const key = deriveWorkflowNodeKey(intervention.id)
  assertNodeKey(workflowId, intervention.id, key)
  assertUniqueNode(workflowId, nodes, intervention.id, key)

  return {
    type: "intervention",
    id: intervention.id,
    key,
    intervention,
    ...(mapper !== undefined ? { mapper } : {}),
  } as WorkflowNodeDefinition
}

function assertNodeKey(workflowId: string, nodeId: string, key: string): void {
  if (key.length === 0) {
    throw new WorkflowDefinitionError(
      `Workflow "${workflowId}" node id "${nodeId}" must contain at least one letter or number.`
    )
  }
}

function assertUniqueNode(
  workflowId: string,
  nodes: readonly WorkflowNodeDefinition[],
  nodeId: string,
  key: string
): void {
  const duplicateId = nodes.find((node) => node.id === nodeId)
  if (duplicateId) {
    throw new WorkflowDefinitionError(
      `Duplicate workflow node id "${nodeId}" in workflow "${workflowId}".`
    )
  }

  const duplicateKey = nodes.find((node) => node.key === key)
  if (duplicateKey) {
    throw new WorkflowDefinitionError(
      `Duplicate workflow node key "${key}" in workflow "${workflowId}". Node ids "${duplicateKey.id}" and "${nodeId}" derive the same key.`
    )
  }
}

function deriveWorkflowNodeKey(id: string): string {
  const segments = id
    .trim()
    .split(/[^A-Za-z0-9]+/)
    .filter((segment) => segment.length > 0)

  return segments
    .map((segment, index) => {
      const normalized = uncapitalize(segment)
      return index === 0 ? normalized : capitalize(normalized)
    })
    .join("")
}

function uncapitalize(value: string): string {
  return value.length === 0 ? value : `${value[0].toLowerCase()}${value.slice(1)}`
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0].toUpperCase()}${value.slice(1)}`
}

function isRuntimeWorkflowMapper(value: unknown): value is RuntimeWorkflowMapper {
  return typeof value === "function"
}

function isRuntimeWorkflowScheduleMapper(value: unknown): value is RuntimeWorkflowScheduleMapper {
  return typeof value === "function"
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
