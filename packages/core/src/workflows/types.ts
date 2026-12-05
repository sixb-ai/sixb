import type {
  ActionDefinition,
  GlobalActionDefinition,
  InferActionParams,
  ObjectActionDefinition,
} from "../actions"
import type { ActionsRuntime } from "../actions/execution"
import type { AgentRuntime } from "../agents/execution"
import type { AgentReasoning, AgentToolDefinition } from "../agents/types"
import type { Principal } from "../auth"
import type { BlobsRuntime } from "../blob-storage/execution"
import type { ConnectorRuntime } from "../connectors/execution"
import type { DatasetsRuntime } from "../datasets/execution"
import type { EventsRuntime } from "../events/execution"
import type { JsonValue } from "../json"
import type { Logger } from "../logging"
import type { LogsRuntime } from "../logging/execution"
import type { LanguageModelTier } from "../models/catalog"
import type { ModelsRuntime } from "../models/generation-types"
import type { LanguageModel } from "../models/language-model"
import type { ObjectsRuntime } from "../objects/execution"
import type { InferSchemaOrRef, ObjectRef, SchemaOrRef } from "../ontology"
import type { DecimalValue } from "../ontology/decimal"
import type { PipelinesRuntime } from "../pipelines/execution"
import type { Predicate, PredicateValue, PropertyPredicate } from "../predicates"
import type { ProjectionsRuntime } from "../projections/execution"
import type { RulesRuntime } from "../rules/execution"
import type { SandboxFactory } from "../sandboxes"
import type { ScheduleDefinition, ScheduleDefinitionForEvent } from "../schedules"
import type { SchedulesRuntime } from "../schedules/execution"
import type { GroupDefinition } from "../security"
import type { TrustedSharesRuntime } from "../shares/execution"
import type { SyncsRuntime } from "../syncs/execution"
import type { UsersRuntime } from "../users"
import type { WorkflowsRuntime } from "./execution"

type Simplify<T> = { [K in keyof T]: T[K] } & {}
type Append<TValues extends readonly unknown[], TValue> = [...TValues, TValue]
type SchemaOrRefInput<TShape extends Record<string, unknown>> = {
  readonly [K in keyof TShape]: TShape[K] extends SchemaOrRef ? TShape[K] : never
}
type InferSchemaOrRefRecord<TShape extends Record<string, unknown>> = Simplify<{
  -readonly [K in keyof TShape]: TShape[K] extends SchemaOrRef ? InferSchemaOrRef<TShape[K]> : never
}>
type WordSeparator = "-" | "_" | "." | " "
declare const stepInputValueType: unique symbol
declare const stepOutputValueType: unique symbol
declare const agentStepInputValueType: unique symbol
declare const agentStepOutputValueType: unique symbol
declare const interventionInputValueType: unique symbol
declare const interventionResponseValueType: unique symbol
declare const workflowOutputValueType: unique symbol

export type DerivedWorkflowNodeKey<TId extends string> = string extends TId
  ? string
  : TId extends `${infer Head}${WordSeparator}${infer Tail}`
    ? `${Uncapitalize<Head>}${Capitalize<DerivedWorkflowNodeKey<Tail>>}`
    : Uncapitalize<TId>

export interface StepRunContext<TInput extends Record<string, unknown>> {
  readonly input: TInput
  /** With `timeoutMs`, every call through it throws once the attempt passes its deadline. */
  readonly sixb: WorkflowRuntimeFacade
  readonly logger: Logger
  readonly runId: string
  /** This attempt of the step, from 1. A worker that stops mid-attempt does not count one. */
  readonly attempt: number
  /** Aborts when the attempt passes its `timeoutMs`, or when its worker stops. */
  readonly signal: AbortSignal
  /**
   * `<runId>:<nodeKey>:attempt:<attempt>`: the same when a stopped worker's attempt runs again, new
   * for each retry, and never the id of a record the engine derives for the run. As the run id of
   * what the step requests, each attempt asks once: a retry asks again instead of getting the
   * failed run back.
   */
  readonly attemptKey: string
}

/** How a step tries again after an error. */
export interface WorkflowStepRetryPolicy {
  /** Attempts in all, the first one included. Defaults to 3; `1` turns retries off. */
  readonly attempts?: number
  /** The wait before the second attempt. Defaults to 2,000. Each next wait is 4 times longer. */
  readonly backoffMs?: number
  /** The longest wait between two attempts. Defaults to 300,000 (5 minutes). */
  readonly maxBackoffMs?: number
}

export interface DefineWorkflowStepOptions {
  readonly retry?: WorkflowStepRetryPolicy
  /** How long each attempt may run. No limit by default. */
  readonly timeoutMs?: number
}

/**
 * Structural view of the public `Sixb` SDK used to close the recursive workflow-definition type.
 * It is a type-level cycle break, not a separate runtime or compatibility surface.
 */
export interface WorkflowRuntimeFacade {
  readonly models: ModelsRuntime
  readonly objects: ObjectsRuntime
  readonly actions: ActionsRuntime
  readonly agent: AgentRuntime
  readonly datasets: DatasetsRuntime
  readonly workflows: WorkflowsRuntime
  readonly syncs: SyncsRuntime
  readonly pipelines: PipelinesRuntime
  readonly projections: ProjectionsRuntime
  readonly rules: RulesRuntime
  readonly events: EventsRuntime
  readonly logs: LogsRuntime
  readonly schedules: SchedulesRuntime
  readonly users: UsersRuntime
  readonly connector: ConnectorRuntime
  readonly blobs: BlobsRuntime
  /** Revoke a shared link the workflow is done with. Issuing links stays with people. */
  readonly shares: TrustedSharesRuntime
}

export type StepHandler<
  TInput extends Record<string, unknown>,
  TOutput extends Record<string, unknown>,
> = {
  bivarianceHack(ctx: StepRunContext<TInput>): TOutput | Promise<TOutput>
}["bivarianceHack"]

export interface StepDefinition<
  TId extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput extends Record<string, unknown> = Record<string, unknown>,
  TInputValue extends Record<string, unknown> = Record<string, unknown>,
  TOutputValue extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly kind: "step"
  readonly id: TId
  readonly input: TInput
  readonly output: TOutput
  readonly handler: StepHandler<Record<string, unknown>, Record<string, unknown>>
  readonly retry?: WorkflowStepRetryPolicy
  readonly timeoutMs?: number
  readonly [stepInputValueType]?: TInputValue
  readonly [stepOutputValueType]?: TOutputValue
}

export interface StepRunBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
  TOutput extends Record<string, unknown>,
> {
  run(
    handler: StepHandler<InferSchemaOrRefRecord<TInput>, InferSchemaOrRefRecord<TOutput>>
  ): StepDefinition<
    TId,
    TInput,
    TOutput,
    InferSchemaOrRefRecord<TInput>,
    InferSchemaOrRefRecord<TOutput>
  >
}

export interface StepOutputBuilder<TId extends string, TInput extends Record<string, unknown>> {
  output<const TOutput extends Record<string, unknown>>(
    output: TOutput & SchemaOrRefInput<TOutput>
  ): StepRunBuilder<TId, TInput, TOutput>
}

export interface StepBuilder<TId extends string> {
  input<const TInput extends Record<string, unknown>>(
    input: TInput & SchemaOrRefInput<TInput>
  ): StepOutputBuilder<TId, TInput>
}

export interface AgentStepPromptContext<TInput extends Record<string, unknown>> {
  readonly input: TInput
}

export type AgentStepPrompt<TInput extends Record<string, unknown>> = (
  ctx: AgentStepPromptContext<TInput>
) => string | Promise<string>

/** Runtime configuration owned directly by a workflow Agent step. */
export interface DefineAgentStepConfig {
  /** A model runs as given; a tier runs that tier's model from `models.language`. */
  readonly model?: LanguageModel | LanguageModelTier
  readonly reasoning?: AgentReasoning
  /** At most this many model calls before its answer. Defaults to 500. */
  readonly maxSteps?: number
  readonly instructions: string
  readonly groups?: readonly GroupDefinition[]
  /** Project tools this workflow task may call. Defaults to none. */
  readonly tools?: readonly AgentToolDefinition[]
  /** Names of the project Agent Skills (`skills/<name>/`) this workflow task may use. Defaults to none. */
  readonly skills?: readonly string[]
  /**
   * The step's own sandbox: each run gets a fresh one from this factory's static recipe (source,
   * setup, env, network and auth), destroyed when the run ends. Without it, each run gets an empty
   * sandbox from the project's `sandboxes` that reaches only the Sixb API. Factories with `params`
   * or `resolve` are not supported.
   */
  readonly sandbox?: SandboxFactory
}

export interface AgentStepDefinition<
  TId extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TOutput extends Record<string, unknown> = Record<string, unknown>,
  TInputValue extends Record<string, unknown> = Record<string, unknown>,
  TOutputValue extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly kind: "agentStep"
  readonly id: TId
  readonly model?: LanguageModel | LanguageModelTier
  readonly reasoning?: AgentReasoning
  readonly maxSteps?: number
  readonly instructions: string
  readonly groupIds: readonly string[]
  readonly toolNames: readonly string[]
  readonly skillNames: readonly string[]
  readonly sandbox?: SandboxFactory
  readonly input: TInput
  readonly output: TOutput
  readonly prompt: AgentStepPrompt<Record<string, unknown>>
  readonly [agentStepInputValueType]?: TInputValue
  readonly [agentStepOutputValueType]?: TOutputValue
}

export interface AgentStepPromptBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
  TOutput extends Record<string, unknown>,
> {
  prompt(
    prompt: AgentStepPrompt<InferSchemaOrRefRecord<TInput>>
  ): AgentStepDefinition<
    TId,
    TInput,
    TOutput,
    InferSchemaOrRefRecord<TInput>,
    InferSchemaOrRefRecord<TOutput>
  >
}

export interface AgentStepOutputBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
> {
  output<const TOutput extends Record<string, unknown>>(
    output: TOutput & SchemaOrRefInput<TOutput>
  ): AgentStepPromptBuilder<TId, TInput, TOutput>
}

export interface AgentStepBuilder<TId extends string> {
  input<const TInput extends Record<string, unknown>>(
    input: TInput & SchemaOrRefInput<TInput>
  ): AgentStepOutputBuilder<TId, TInput>
}

export type InferAgentStepInput<TStep extends AgentStepDefinition> = TStep extends {
  readonly [agentStepInputValueType]?: infer TInputValue
}
  ? NonNullable<TInputValue>
  : never

export type InferAgentStepOutput<TStep extends AgentStepDefinition> = TStep extends {
  readonly [agentStepOutputValueType]?: infer TOutputValue
}
  ? NonNullable<TOutputValue>
  : never

export type WorkflowScheduleMapper<
  TEvent = unknown,
  TInput extends Record<string, unknown> = Record<string, unknown>,
> = (context: { readonly event: TEvent }) => TInput

export type WorkflowScheduleTriggerDefinition<
  TMapper extends ((...args: never[]) => unknown) | undefined =
    | ((...args: never[]) => unknown)
    | undefined,
> = {
  readonly type: "schedule"
  readonly scheduleId: string
  readonly mapper?: TMapper
}

export type WorkflowTriggerDefinition = WorkflowScheduleTriggerDefinition

/** What `.concurrency()` reads a run's key from: its input, as the run stores it. */
export type WorkflowConcurrencyKey<TInput extends Record<string, unknown>> = (context: {
  readonly input: TInput
}) => string

/** How many runs of a workflow may be in progress at once, per key. */
export interface WorkflowConcurrencyConfig<
  TInput extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * Computed once, when the run is requested, and stored with it. Without it, the limit is
   * workflow-wide.
   */
  readonly key?: WorkflowConcurrencyKey<TInput>
  /** Runs in progress per key, waiting ones included. Defaults to 1. */
  readonly limit?: number
  /**
   * A request for a key that already has a run waiting to start returns that run instead of
   * queueing another. Off by default: turn it on when the key describes the whole input.
   */
  readonly join?: boolean
}

export interface WorkflowConcurrencyDefinition {
  readonly key?: WorkflowConcurrencyKey<Record<string, unknown>>
  readonly limit: number
  readonly join: boolean
}

/**
 * Origin of a workflow run request.
 *
 * Emitted with `workflow.run.queued` for downstream consumers. The immutable execution record is
 * the authoritative durable provenance; this event detail is descriptive only.
 */
export type WorkflowRunSource =
  | { readonly type: "manual" }
  | {
      readonly type: "webhook"
      readonly connectorId: string
      readonly webhookId: string
      readonly deliveryId?: string
    }
  | {
      readonly type: "schedule"
      readonly scheduleId: string
      readonly eventId: string
      readonly principal: Principal
    }

export type InferStepInput<TStep extends StepDefinition> = TStep extends {
  readonly [stepInputValueType]?: infer TInputValue
}
  ? NonNullable<TInputValue>
  : never
export type InferStepOutput<TStep extends StepDefinition> = TStep extends {
  readonly [stepOutputValueType]?: infer TOutputValue
}
  ? NonNullable<TOutputValue>
  : never

/** Each node's output by key: `undefined` for a node that runs on a condition and was skipped. */
export type WorkflowStepOutputs = Record<string, Record<string, unknown> | undefined>
export type WorkflowIOSnapshot = Readonly<Record<string, JsonValue>>
export type InferWorkflowContract<TShape extends Record<string, unknown>> =
  InferSchemaOrRefRecord<TShape>

export interface WorkflowMapperContext<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
> {
  readonly input: TInput
  readonly steps: TSteps
}

export type WorkflowStepMapper<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
  TStepInput extends Record<string, unknown>,
> = (ctx: WorkflowMapperContext<TInput, TSteps>) => TStepInput

export interface InterventionFieldConfig<
  TSchema extends SchemaOrRef = SchemaOrRef,
  TRequired extends boolean = boolean,
> {
  readonly schema: TSchema
  readonly required?: TRequired
  readonly description?: string
}

export type InterventionResponseField = SchemaOrRef | InterventionFieldConfig
export type InterventionResponseConfig = Record<string, InterventionResponseField>
type InterventionResponseInput<TShape extends Record<string, unknown>> = {
  readonly [K in keyof TShape]: TShape[K] extends InterventionResponseField ? TShape[K] : never
}

type InterventionResponseSchema<TField extends InterventionResponseField> =
  TField extends InterventionFieldConfig<infer TSchema, boolean> ? TSchema : TField

type RequiredInterventionResponseKeys<TResponse extends InterventionResponseConfig> = {
  [K in keyof TResponse]-?: TResponse[K] extends InterventionFieldConfig<
    SchemaOrRef,
    infer TRequired
  >
    ? TRequired extends false
      ? never
      : K
    : K
}[keyof TResponse]

type OptionalInterventionResponseKeys<TResponse extends InterventionResponseConfig> = Exclude<
  keyof TResponse,
  RequiredInterventionResponseKeys<TResponse>
>

type InferInterventionResponseRecord<TResponse extends InterventionResponseConfig> = Simplify<
  {
    [K in RequiredInterventionResponseKeys<TResponse>]: InferSchemaOrRef<
      InterventionResponseSchema<TResponse[K]>
    >
  } & {
    [K in OptionalInterventionResponseKeys<TResponse>]?: InferSchemaOrRef<
      InterventionResponseSchema<TResponse[K]>
    >
  }
>

export type InterventionDefaultsHandler<
  TInput extends Record<string, unknown>,
  TResponse extends InterventionResponseConfig,
> = (ctx: {
  readonly input: InferWorkflowContract<TInput>
  readonly workflowInput: Readonly<Record<string, unknown>>
  readonly steps: Readonly<WorkflowStepOutputs>
}) =>
  | Partial<InferInterventionResponseRecord<TResponse>>
  | Promise<Partial<InferInterventionResponseRecord<TResponse>>>

export type InterventionDefaultsRuntimeHandler = (ctx: {
  readonly input: Readonly<Record<string, unknown>>
  readonly workflowInput: Readonly<Record<string, unknown>>
  readonly steps: Readonly<WorkflowStepOutputs>
}) => Partial<Record<string, unknown>> | Promise<Partial<Record<string, unknown>>>

export interface InterventionDefinition<
  TId extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TResponse extends InterventionResponseConfig = InterventionResponseConfig,
  TInputValue extends Record<string, unknown> = Record<string, unknown>,
  TResponseValue extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly kind: "intervention"
  readonly id: TId
  readonly description?: string
  readonly input: TInput
  readonly response: TResponse
  readonly defaults?: InterventionDefaultsRuntimeHandler
  readonly [interventionInputValueType]?: TInputValue
  readonly [interventionResponseValueType]?: TResponseValue
}

type InterventionDefaultsBuilderMethod<
  TId extends string,
  TInput extends Record<string, unknown>,
  TResponse extends InterventionResponseConfig,
  TInputValue extends Record<string, unknown>,
  TResponseValue extends Record<string, unknown>,
> = InterventionDefaultsRuntimeHandler &
  ((
    handler: InterventionDefaultsHandler<TInput, TResponse>
  ) => InterventionDefinition<TId, TInput, TResponse, TInputValue, TResponseValue>)

export type InterventionResponseBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
  TResponse extends InterventionResponseConfig,
  TInputValue extends Record<string, unknown>,
  TResponseValue extends Record<string, unknown>,
> = Omit<
  InterventionDefinition<TId, TInput, TResponse, TInputValue, TResponseValue>,
  "defaults"
> & {
  readonly defaults: InterventionDefaultsBuilderMethod<
    TId,
    TInput,
    TResponse,
    TInputValue,
    TResponseValue
  >
}

export interface InterventionResponseDraftBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
> {
  response<const TResponse extends InterventionResponseConfig>(
    response: TResponse & InterventionResponseInput<TResponse>
  ): InterventionResponseBuilder<
    TId,
    TInput,
    TResponse,
    InferWorkflowContract<TInput>,
    InferInterventionResponseRecord<TResponse>
  >
}

export interface InterventionBuilder<TId extends string> {
  input<const TInput extends Record<string, unknown>>(
    input: TInput & SchemaOrRefInput<TInput>
  ): InterventionResponseDraftBuilder<TId, TInput>
}

export type InferInterventionInput<TIntervention extends InterventionDefinition> =
  TIntervention extends {
    readonly [interventionInputValueType]?: infer TInputValue
  }
    ? NonNullable<TInputValue>
    : never

export type InferInterventionResponse<TIntervention extends InterventionDefinition> =
  TIntervention extends {
    readonly [interventionResponseValueType]?: infer TResponseValue
  }
    ? NonNullable<TResponseValue>
    : never

export type WorkflowActionDefinition = ActionDefinition

export type WorkflowActionMapperResult<TAction extends WorkflowActionDefinition> =
  TAction extends ObjectActionDefinition
    ? {
        readonly subject: ObjectRef<TAction["binding"]["objectType"]["id"]>
        readonly params: InferActionParams<TAction["params"]>
      }
    : TAction extends GlobalActionDefinition
      ? {
          readonly subject?: never
          readonly params: InferActionParams<TAction["params"]>
        }
      : never

export type WorkflowActionMapper<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
  TAction extends WorkflowActionDefinition,
> = (ctx: WorkflowMapperContext<TInput, TSteps>) => WorkflowActionMapperResult<TAction>

type DirectObjectActionInput<TAction extends ObjectActionDefinition> =
  "subject" extends keyof InferActionParams<TAction["params"]>
    ? never
    : Simplify<
        {
          readonly subject: ObjectRef<TAction["binding"]["objectType"]["id"]>
        } & InferActionParams<TAction["params"]>
      >

type DirectActionDataflowGuard<
  TCurrent extends Record<string, unknown>,
  TAction extends WorkflowActionDefinition,
> = TAction extends GlobalActionDefinition
  ? TCurrent extends InferActionParams<TAction["params"]>
    ? unknown
    : never
  : TAction extends ObjectActionDefinition
    ? TCurrent extends DirectObjectActionInput<TAction>
      ? unknown
      : never
    : never

type EmptyWorkflowInputGuard<TInput extends Record<string, unknown>> = keyof TInput extends never
  ? unknown
  : never

export interface WorkflowStepNodeDefinition<
  TStep extends StepDefinition = StepDefinition,
  TMapper = unknown,
> {
  readonly type: "step"
  readonly id: TStep["id"]
  readonly key: DerivedWorkflowNodeKey<TStep["id"]>
  readonly step: TStep
  readonly mapper?: TMapper
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

export interface WorkflowActionNodeDefinition<
  TAction extends WorkflowActionDefinition = WorkflowActionDefinition,
  TMapper = unknown,
> {
  readonly type: "action"
  readonly id: TAction["id"]
  readonly key: DerivedWorkflowNodeKey<TAction["id"]>
  readonly action: TAction
  readonly mapper?: TMapper
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

export interface WorkflowInterventionNodeDefinition<
  TIntervention extends InterventionDefinition = InterventionDefinition,
  TMapper = unknown,
> {
  readonly type: "intervention"
  readonly id: TIntervention["id"]
  readonly key: DerivedWorkflowNodeKey<TIntervention["id"]>
  readonly intervention: TIntervention
  readonly mapper?: TMapper
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

export interface WorkflowAgentNodeDefinition<
  TAgentStep extends AgentStepDefinition = AgentStepDefinition,
  TMapper = unknown,
> {
  readonly type: "agent"
  readonly id: TAgentStep["id"]
  readonly key: DerivedWorkflowNodeKey<TAgentStep["id"]>
  readonly agentStep: TAgentStep
  readonly mapper?: TMapper
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

/** What `.sleep()` computes the run's wake time from, once, when the run reaches it. */
export type WorkflowSleepUntil<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
> = (ctx: WorkflowMapperContext<TInput, TSteps>) => { readonly until: Date | string }

export interface WorkflowSleepNodeDefinition<TUntil = unknown> {
  readonly type: "sleep"
  readonly id: string
  readonly key: string
  /** How long the run sleeps, for `.sleep(ms)`. */
  readonly durationMs?: number
  /** When the run wakes, for `.sleep(({ steps }) => ({ until }))`. */
  readonly until?: TUntil
  /** Sleeps only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

/**
 * `.endIf(condition, output?)`: ends the run `succeeded` when the condition holds, with the
 * mapper's output for a workflow that declares `.output()`. Otherwise it is skipped, and the run
 * goes on.
 */
export interface WorkflowEndNodeDefinition<TMapper = unknown> {
  readonly type: "end"
  readonly id: string
  readonly key: string
  readonly condition: Predicate
  readonly mapper?: TMapper
}

/**
 * `.then(childWorkflow)`: the run starts one run of another workflow and waits for it to end. Its
 * output is the child's declared output, or `{ runId }` for a child that declares none.
 */
export interface WorkflowChildNodeDefinition<
  TWorkflow extends WorkflowDefinition = WorkflowDefinition,
  TMapper = unknown,
> {
  readonly type: "workflow"
  readonly id: TWorkflow["id"]
  readonly key: DerivedWorkflowNodeKey<TWorkflow["id"]>
  readonly workflow: TWorkflow
  readonly mapper?: TMapper
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

/** How `.forEach()` runs its children. */
export interface WorkflowForEachOptions {
  /** Children in progress at once. Defaults to 10, at most 100. */
  readonly concurrency?: number
  /** Collect the children's outputs, in item order, `null` for a failed one. Off by default. */
  readonly results?: boolean
  /** End the node `succeeded` even when children failed. Off by default. */
  readonly allowFailures?: boolean
}

/** The items `.forEach()` starts one child for: each is the input of one child run. */
export type WorkflowForEachItems<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
  TItem extends Record<string, unknown>,
> = (ctx: WorkflowMapperContext<TInput, TSteps>) => readonly TItem[]

/**
 * `.forEach(childWorkflow, items, options)`: one child run per item, at most `concurrency` at once.
 * The items are computed once, and each is stored in its child, never in this node.
 */
export interface WorkflowForEachNodeDefinition<
  TWorkflow extends WorkflowDefinition = WorkflowDefinition,
  TItems = unknown,
> {
  readonly type: "forEach"
  readonly id: TWorkflow["id"]
  readonly key: DerivedWorkflowNodeKey<TWorkflow["id"]>
  readonly workflow: TWorkflow
  readonly items: TItems
  readonly concurrency: number
  readonly results: boolean
  readonly allowFailures: boolean
  /** Runs the node only when it holds; otherwise the node is skipped. */
  readonly condition?: Predicate
}

export type WorkflowNodeDefinition =
  | WorkflowStepNodeDefinition
  | WorkflowActionNodeDefinition
  | WorkflowInterventionNodeDefinition
  | WorkflowAgentNodeDefinition
  | WorkflowSleepNodeDefinition
  | WorkflowEndNodeDefinition
  | WorkflowChildNodeDefinition
  | WorkflowForEachNodeDefinition

/** `TSkipped` is `undefined` for a node that runs on a condition, which may have been skipped. */
type AddStepOutput<
  TSteps extends WorkflowStepOutputs,
  TStep extends StepDefinition,
  TSkipped extends undefined = never,
> = Simplify<
  TSteps & {
    [K in DerivedWorkflowNodeKey<TStep["id"]>]: InferStepOutput<TStep> | TSkipped
  }
>

type AddInterventionOutput<
  TSteps extends WorkflowStepOutputs,
  TIntervention extends InterventionDefinition,
  TSkipped extends undefined = never,
> = Simplify<
  TSteps & {
    [K in DerivedWorkflowNodeKey<TIntervention["id"]>]:
      | InferInterventionResponse<TIntervention>
      | TSkipped
  }
>

type AddAgentStepOutput<
  TSteps extends WorkflowStepOutputs,
  TAgentStep extends AgentStepDefinition,
  TSkipped extends undefined = never,
> = Simplify<
  TSteps & {
    [K in DerivedWorkflowNodeKey<TAgentStep["id"]>]: InferAgentStepOutput<TAgentStep> | TSkipped
  }
>

// The current output is a union after a node that runs on a condition: both must fit, so the guards
// compare it whole rather than member by member.
type DirectDataflowGuard<TCurrent extends Record<string, unknown>, TStep extends StepDefinition> = [
  TCurrent,
] extends [InferStepInput<TStep>]
  ? unknown
  : never

type DirectInterventionDataflowGuard<
  TCurrent extends Record<string, unknown>,
  TIntervention extends InterventionDefinition,
> = [TCurrent] extends [InferInterventionInput<TIntervention>] ? unknown : never

type DirectAgentStepDataflowGuard<
  TCurrent extends Record<string, unknown>,
  TAgentStep extends AgentStepDefinition,
> = [TCurrent] extends [InferAgentStepInput<TAgentStep>] ? unknown : never

type DirectWorkflowDataflowGuard<
  TCurrent extends Record<string, unknown>,
  TWorkflow extends WorkflowDefinition,
> = [TCurrent] extends [InferWorkflowInput<TWorkflow>] ? unknown : never

/**
 * What a workflow's run returns: its declared `.output()`, `undefined` without one, or `unknown` for
 * a workflow typed only as `WorkflowDefinition`, whose chain type is gone.
 */
export type InferWorkflowOutput<TWorkflow extends WorkflowDefinition> =
  typeof workflowOutputValueType extends keyof TWorkflow
    ? TWorkflow extends { readonly [workflowOutputValueType]?: { readonly value: infer TOutput } }
      ? TOutput
      : undefined
    : unknown

/**
 * What a `.then(childWorkflow)` node gives the next: the child's declared output, or its run id. A
 * child typed only as `WorkflowDefinition` may return either: its fields are unknown.
 */
export type WorkflowChildOutput<TWorkflow extends WorkflowDefinition> =
  unknown extends InferWorkflowOutput<TWorkflow>
    ? Record<string, unknown>
    : InferWorkflowOutput<TWorkflow> extends Record<string, unknown>
      ? InferWorkflowOutput<TWorkflow>
      : { runId: string }

/** What a `.forEach()` node gives the next: counts, and the outputs when `results` asks for them. */
export type WorkflowForEachOutput<
  TWorkflow extends WorkflowDefinition,
  TOptions extends WorkflowForEachOptions | undefined,
> = Simplify<
  { succeeded: number; failed: number } & (TOptions extends { readonly results: true }
    ? { results: (InferWorkflowOutput<TWorkflow> | null)[] }
    : unknown)
>

type AddNodeOutput<
  TSteps extends WorkflowStepOutputs,
  TId extends string,
  TOutput extends Record<string, unknown>,
  TSkipped extends undefined = never,
> = Simplify<TSteps & { [K in DerivedWorkflowNodeKey<TId>]: TOutput | TSkipped }>

export interface WorkflowDefinition<
  TId extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TNodes extends readonly WorkflowNodeDefinition[] = readonly WorkflowNodeDefinition[],
> {
  readonly kind: "workflow"
  readonly id: TId
  readonly input: TInput
  /** What a run returns, for a workflow that declares it with `.output()`. */
  readonly output?: Readonly<Record<string, SchemaOrRef>>
  readonly triggers: readonly WorkflowTriggerDefinition[]
  /** At most `limit` runs of this workflow per key in progress. Absent: no limit. */
  readonly concurrency?: WorkflowConcurrencyDefinition
  readonly nodes: TNodes
}

export type InferWorkflowInput<TWorkflow extends WorkflowDefinition> =
  TWorkflow extends WorkflowDefinition<string, infer TInput, readonly WorkflowNodeDefinition[]>
    ? InferSchemaOrRefRecord<TInput>
    : never

/**
 * Values an `eq` or `notEq` on this field compares with: those a predicate can hold. A date is
 * recorded as it was given, `2026-11-29` or a full ISO time, so it compares with none.
 */
type WorkflowConditionEqualityValue<TValue> = Date extends TValue
  ? never
  : Extract<TValue, PredicateValue>

/** Values a range operator on this field compares with: numbers, or exact decimals. */
type WorkflowConditionOrderedValue<TValue> = [TValue] extends [number]
  ? number
  : [TValue] extends [DecimalValue]
    ? DecimalValue
    : never

/**
 * The predicate operators on one field of the workflow input or of a step's output, typed from
 * the field's value: a date, a reference or a list only has `isPresent` and `isMissing`.
 */
export interface WorkflowConditionField<TValue> {
  eq(value: WorkflowConditionEqualityValue<TValue>): PropertyPredicate
  notEq(value: WorkflowConditionEqualityValue<TValue>): PropertyPredicate
  gt(value: WorkflowConditionOrderedValue<TValue>): PropertyPredicate
  gte(value: WorkflowConditionOrderedValue<TValue>): PropertyPredicate
  lt(value: WorkflowConditionOrderedValue<TValue>): PropertyPredicate
  lte(value: WorkflowConditionOrderedValue<TValue>): PropertyPredicate
  isPresent(): PropertyPredicate
  isMissing(): PropertyPredicate
}

export interface WorkflowConditionSubject<TRecord> {
  readonly p: { readonly [K in keyof TRecord]-?: WorkflowConditionField<NonNullable<TRecord[K]>> }
}

/**
 * What a condition is written with: the workflow `input`, the outputs of the nodes before it in
 * `steps`, and `all`, `any` and `not` to combine them. A field of a step that was skipped is
 * missing.
 */
export interface WorkflowConditionContext<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
> {
  readonly input: WorkflowConditionSubject<TInput>
  readonly steps: {
    readonly [K in keyof TSteps]-?: WorkflowConditionSubject<NonNullable<TSteps[K]>>
  }
  all(...predicates: readonly Predicate[]): Predicate
  any(...predicates: readonly Predicate[]): Predicate
  not(predicate: Predicate): Predicate
}

/** Called once, when the workflow is defined: the predicate it returns is what runs evaluate. */
export type WorkflowCondition<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
> = (context: WorkflowConditionContext<TInput, TSteps>) => Predicate

/** A declared output, or `undefined` for a workflow without `.output()`. */
type WorkflowOutputValue = Record<string, unknown> | undefined

/** Without a mapper, `.endIf()` ends with the current output, which must fit a declared one. */
type EndIfOutputGuard<
  TCurrent extends Record<string, unknown>,
  TOutput extends WorkflowOutputValue,
> = [TOutput] extends [undefined] ? unknown : [TCurrent] extends [TOutput] ? unknown : never

/** A mapper's output for `.endIf()`, which only a workflow that declares `.output()` takes. */
type EndIfMapper<
  TInput extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
  TOutput extends WorkflowOutputValue,
> = TOutput extends Record<string, unknown> ? WorkflowStepMapper<TInput, TSteps, TOutput> : never

export interface WorkflowChainDefinition<
  TId extends string = string,
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TNodes extends readonly WorkflowNodeDefinition[] = readonly WorkflowNodeDefinition[],
  TCurrent extends Record<string, unknown> = InferSchemaOrRefRecord<TInput>,
  TSteps extends WorkflowStepOutputs = WorkflowStepOutputs,
  TOutput extends WorkflowOutputValue = undefined,
> extends WorkflowDefinition<TId, TInput, TNodes> {
  /** What a run of this workflow returns, for a parent that runs it: types only. */
  readonly [workflowOutputValueType]?: { readonly value: TOutput }
  then<const TStep extends StepDefinition>(
    step: TStep & DirectDataflowGuard<TCurrent, TStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowStepNodeDefinition<TStep, undefined>>,
    InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep>,
    TOutput
  >
  then<const TStep extends StepDefinition>(
    step: TStep,
    mapper: WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowStepNodeDefinition<
        TStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
      >
    >,
    InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep & DirectAgentStepDataflowGuard<TCurrent, TAgentStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowAgentNodeDefinition<TAgentStep, undefined>>,
    InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferAgentStepInput<TAgentStep>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowAgentNodeDefinition<
        TAgentStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferAgentStepInput<TAgentStep>>
      >
    >,
    InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention & DirectInterventionDataflowGuard<TCurrent, TIntervention>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowInterventionNodeDefinition<TIntervention, undefined>>,
    InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferInterventionInput<TIntervention>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowInterventionNodeDefinition<
        TIntervention,
        WorkflowStepMapper<
          InferSchemaOrRefRecord<TInput>,
          TSteps,
          InferInterventionInput<TIntervention>
        >
      >
    >,
    InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention>,
    TOutput
  >
  /** Starts a run of `workflow` with the current output as its input, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow & DirectWorkflowDataflowGuard<TCurrent, TWorkflow>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowChildNodeDefinition<TWorkflow, undefined>>,
    WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>>,
    TOutput
  >
  /** Starts a run of `workflow` with the input `mapper` returns, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowChildNodeDefinition<
        TWorkflow,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >
    >,
    WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>>,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction & DirectActionDataflowGuard<TCurrent, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowActionNodeDefinition<TAction, undefined>>,
    TCurrent,
    TSteps,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction,
    mapper: WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowActionNodeDefinition<
        TAction,
        WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
      >
    >,
    TCurrent,
    TSteps,
    TOutput
  >
  /**
   * Starts one run of `workflow` per item `items` returns, at most `concurrency` at once, and waits
   * for all of them to end. The items are computed once, and each is stored in its child run.
   */
  forEach<
    const TWorkflow extends WorkflowDefinition,
    const TOptions extends WorkflowForEachOptions | undefined = undefined,
  >(
    workflow: TWorkflow,
    items: WorkflowForEachItems<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >,
    options?: TOptions
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowForEachNodeDefinition<
        TWorkflow,
        WorkflowForEachItems<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >
    >,
    WorkflowForEachOutput<TWorkflow, TOptions>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowForEachOutput<TWorkflow, TOptions>>,
    TOutput
  >
  /** Parks the run for `durationMs`, without holding a worker, then passes the output on. */
  sleep(
    durationMs: number
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowSleepNodeDefinition<undefined>>,
    TCurrent,
    TSteps,
    TOutput
  >
  /** Parks the run until the time `until` returns, computed once, then passes the output on. */
  sleep(
    until: WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowSleepNodeDefinition<WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>>
    >,
    TCurrent,
    TSteps,
    TOutput
  >
  /**
   * Runs the next node only when `condition` holds; otherwise the node is skipped and the run goes
   * on. Its output in `steps` may then be `undefined`, and the node after it gets the output of the
   * last node that ran.
   */
  if(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps>
  ): WorkflowConditionalBuilder<TId, TInput, TNodes, TCurrent, TSteps, TOutput>
  /**
   * Ends the run `succeeded` when `condition` holds, with the current output; otherwise the run
   * goes on. A workflow that declares `.output()` passes a mapper unless that output fits.
   */
  endIf(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps> &
      EndIfOutputGuard<TCurrent, TOutput>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowEndNodeDefinition<undefined>>,
    TCurrent,
    TSteps,
    TOutput
  >
  /** Ends the run `succeeded` when `condition` holds, with the declared output `output` returns. */
  endIf(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps>,
    output: EndIfMapper<InferSchemaOrRefRecord<TInput>, TSteps, TOutput>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowEndNodeDefinition<EndIfMapper<InferSchemaOrRefRecord<TInput>, TSteps, TOutput>>
    >,
    TCurrent,
    TSteps,
    TOutput
  >
}

/** `.if(condition)`, waiting for the one node that runs on it. */
export interface WorkflowConditionalBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
  TNodes extends readonly WorkflowNodeDefinition[],
  TCurrent extends Record<string, unknown>,
  TSteps extends WorkflowStepOutputs,
  TOutput extends WorkflowOutputValue,
> {
  then<const TStep extends StepDefinition>(
    step: TStep & DirectDataflowGuard<TCurrent, TStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowStepNodeDefinition<TStep, undefined>>,
    TCurrent | InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep, undefined>,
    TOutput
  >
  then<const TStep extends StepDefinition>(
    step: TStep,
    mapper: WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowStepNodeDefinition<
        TStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
      >
    >,
    TCurrent | InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep, undefined>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep & DirectAgentStepDataflowGuard<TCurrent, TAgentStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowAgentNodeDefinition<TAgentStep, undefined>>,
    TCurrent | InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep, undefined>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferAgentStepInput<TAgentStep>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowAgentNodeDefinition<
        TAgentStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferAgentStepInput<TAgentStep>>
      >
    >,
    TCurrent | InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep, undefined>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention & DirectInterventionDataflowGuard<TCurrent, TIntervention>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowInterventionNodeDefinition<TIntervention, undefined>>,
    TCurrent | InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention, undefined>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferInterventionInput<TIntervention>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowInterventionNodeDefinition<
        TIntervention,
        WorkflowStepMapper<
          InferSchemaOrRefRecord<TInput>,
          TSteps,
          InferInterventionInput<TIntervention>
        >
      >
    >,
    TCurrent | InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention, undefined>,
    TOutput
  >
  /** Starts a run of `workflow` with the current output as its input, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow & DirectWorkflowDataflowGuard<TCurrent, TWorkflow>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowChildNodeDefinition<TWorkflow, undefined>>,
    TCurrent | WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>, undefined>,
    TOutput
  >
  /** Starts a run of `workflow` with the input `mapper` returns, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowChildNodeDefinition<
        TWorkflow,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >
    >,
    TCurrent | WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>, undefined>,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction & DirectActionDataflowGuard<TCurrent, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowActionNodeDefinition<TAction, undefined>>,
    TCurrent,
    TSteps,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction,
    mapper: WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowActionNodeDefinition<
        TAction,
        WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
      >
    >,
    TCurrent,
    TSteps,
    TOutput
  >
  /** Starts one run of `workflow` per item, as `.forEach()` does, only when the condition holds. */
  forEach<
    const TWorkflow extends WorkflowDefinition,
    const TOptions extends WorkflowForEachOptions | undefined = undefined,
  >(
    workflow: TWorkflow,
    items: WorkflowForEachItems<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >,
    options?: TOptions
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowForEachNodeDefinition<
        TWorkflow,
        WorkflowForEachItems<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >
    >,
    TCurrent | WorkflowForEachOutput<TWorkflow, TOptions>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowForEachOutput<TWorkflow, TOptions>, undefined>,
    TOutput
  >
  sleep(
    durationMs: number
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<TNodes, WorkflowSleepNodeDefinition<undefined>>,
    TCurrent,
    TSteps,
    TOutput
  >
  sleep(
    until: WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    Append<
      TNodes,
      WorkflowSleepNodeDefinition<WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>>
    >,
    TCurrent,
    TSteps,
    TOutput
  >
}

export interface WorkflowDraftBuilder<
  TId extends string,
  TInput extends Record<string, unknown>,
  TCurrent extends Record<string, unknown> = InferSchemaOrRefRecord<TInput>,
  TSteps extends WorkflowStepOutputs = Record<never, never>,
  TOutput extends WorkflowOutputValue = undefined,
> {
  /**
   * Declares what a run returns: checked when the run ends, and recorded as its output. Without
   * it, a run returns the output of the last node that ran, an action excepted.
   */
  output<const TOutputShape extends Record<string, unknown>>(
    output: TOutputShape & SchemaOrRefInput<TOutputShape>
  ): WorkflowDraftBuilder<TId, TInput, TCurrent, TSteps, InferSchemaOrRefRecord<TOutputShape>>
  when(
    schedule: ScheduleDefinition & EmptyWorkflowInputGuard<TInput>
  ): WorkflowDraftBuilder<TId, TInput, TCurrent, TSteps, TOutput>
  when<const TEvent>(
    schedule: ScheduleDefinitionForEvent<TEvent>,
    mapper: WorkflowScheduleMapper<TEvent, InferSchemaOrRefRecord<TInput>>
  ): WorkflowDraftBuilder<TId, TInput, TCurrent, TSteps, TOutput>
  /** At most `limit` runs in progress per key: the others wait to start, oldest first. */
  concurrency(
    config: WorkflowConcurrencyConfig<InferSchemaOrRefRecord<TInput>>
  ): WorkflowDraftBuilder<TId, TInput, TCurrent, TSteps, TOutput>
  then<const TStep extends StepDefinition>(
    step: TStep & DirectDataflowGuard<TCurrent, TStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowStepNodeDefinition<TStep, undefined>],
    InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep>,
    TOutput
  >
  then<const TStep extends StepDefinition>(
    step: TStep,
    mapper: WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowStepNodeDefinition<
        TStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferStepInput<TStep>>
      >,
    ],
    InferStepOutput<TStep>,
    AddStepOutput<TSteps, TStep>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep & DirectAgentStepDataflowGuard<TCurrent, TAgentStep>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowAgentNodeDefinition<TAgentStep, undefined>],
    InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep>,
    TOutput
  >
  then<const TAgentStep extends AgentStepDefinition>(
    agentStep: TAgentStep,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferAgentStepInput<TAgentStep>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowAgentNodeDefinition<
        TAgentStep,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferAgentStepInput<TAgentStep>>
      >,
    ],
    InferAgentStepOutput<TAgentStep>,
    AddAgentStepOutput<TSteps, TAgentStep>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention & DirectInterventionDataflowGuard<TCurrent, TIntervention>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowInterventionNodeDefinition<TIntervention, undefined>],
    InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention>,
    TOutput
  >
  then<const TIntervention extends InterventionDefinition>(
    intervention: TIntervention,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferInterventionInput<TIntervention>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowInterventionNodeDefinition<
        TIntervention,
        WorkflowStepMapper<
          InferSchemaOrRefRecord<TInput>,
          TSteps,
          InferInterventionInput<TIntervention>
        >
      >,
    ],
    InferInterventionResponse<TIntervention>,
    AddInterventionOutput<TSteps, TIntervention>,
    TOutput
  >
  /** Starts a run of `workflow` with the current output as its input, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow & DirectWorkflowDataflowGuard<TCurrent, TWorkflow>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowChildNodeDefinition<TWorkflow, undefined>],
    WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>>,
    TOutput
  >
  /** Starts a run of `workflow` with the input `mapper` returns, and waits for it to end. */
  then<const TWorkflow extends WorkflowDefinition>(
    workflow: TWorkflow,
    mapper: WorkflowStepMapper<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowChildNodeDefinition<
        TWorkflow,
        WorkflowStepMapper<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >,
    ],
    WorkflowChildOutput<TWorkflow>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowChildOutput<TWorkflow>>,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction & DirectActionDataflowGuard<TCurrent, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowActionNodeDefinition<TAction, undefined>],
    TCurrent,
    TSteps,
    TOutput
  >
  then<const TAction extends WorkflowActionDefinition>(
    action: TAction,
    mapper: WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowActionNodeDefinition<
        TAction,
        WorkflowActionMapper<InferSchemaOrRefRecord<TInput>, TSteps, TAction>
      >,
    ],
    TCurrent,
    TSteps,
    TOutput
  >
  /**
   * Starts one run of `workflow` per item `items` returns, at most `concurrency` at once, and waits
   * for all of them to end. The items are computed once, and each is stored in its child run.
   */
  forEach<
    const TWorkflow extends WorkflowDefinition,
    const TOptions extends WorkflowForEachOptions | undefined = undefined,
  >(
    workflow: TWorkflow,
    items: WorkflowForEachItems<
      InferSchemaOrRefRecord<TInput>,
      TSteps,
      InferWorkflowInput<TWorkflow>
    >,
    options?: TOptions
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [
      WorkflowForEachNodeDefinition<
        TWorkflow,
        WorkflowForEachItems<InferSchemaOrRefRecord<TInput>, TSteps, InferWorkflowInput<TWorkflow>>
      >,
    ],
    WorkflowForEachOutput<TWorkflow, TOptions>,
    AddNodeOutput<TSteps, TWorkflow["id"], WorkflowForEachOutput<TWorkflow, TOptions>>,
    TOutput
  >
  sleep(
    durationMs: number
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowSleepNodeDefinition<undefined>],
    TCurrent,
    TSteps,
    TOutput
  >
  sleep(
    until: WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowSleepNodeDefinition<WorkflowSleepUntil<InferSchemaOrRefRecord<TInput>, TSteps>>],
    TCurrent,
    TSteps,
    TOutput
  >
  /** Runs the first node only when `condition` holds, read from the workflow input. */
  if(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps>
  ): WorkflowConditionalBuilder<TId, TInput, [], TCurrent, TSteps, TOutput>
  /** Ends the run `succeeded` at once when `condition` holds, read from the workflow input. */
  endIf(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps> &
      EndIfOutputGuard<TCurrent, TOutput>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowEndNodeDefinition<undefined>],
    TCurrent,
    TSteps,
    TOutput
  >
  endIf(
    condition: WorkflowCondition<InferSchemaOrRefRecord<TInput>, TSteps>,
    output: EndIfMapper<InferSchemaOrRefRecord<TInput>, TSteps, TOutput>
  ): WorkflowChainDefinition<
    TId,
    TInput,
    [WorkflowEndNodeDefinition<EndIfMapper<InferSchemaOrRefRecord<TInput>, TSteps, TOutput>>],
    TCurrent,
    TSteps,
    TOutput
  >
}

export interface WorkflowBuilder<TId extends string> {
  input<const TInput extends Record<string, unknown>>(
    input: TInput & SchemaOrRefInput<TInput>
  ): WorkflowDraftBuilder<TId, TInput>
}
