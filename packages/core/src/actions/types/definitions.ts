import type { ReadonlyJsonValue } from "../../json"
import type { ObjectTypeWithPropertyTokens } from "../../ontology/tokens"
import type {
  ActionEditsHandler,
  ActionEffectsHandler,
  ActionNoResultHandlerResult,
  ActionSimulateHandler,
  ActionValidator,
  ActionWritebackHandler,
  ActionWritebackValue,
  GlobalActionEditsHandler,
  GlobalActionEffectsHandler,
  GlobalActionSimulateHandler,
  GlobalActionValidator,
  GlobalActionWritebackHandler,
} from "./handlers"
import type { ActionParamsConfig, InferActionParams } from "./params"

// Validate fields structurally so JSON-shaped interfaces do not need an index signature.
// Builders infer the original result first, then check it without widening via NoInfer.
type WritebackJsonValue<T> = T extends ReadonlyJsonValue
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends object
      ? { [K in keyof T]: WritebackJsonValue<T[K]> }
      : never

type WritebackResult<T> = T extends ReturnType<() => void> ? T : WritebackJsonValue<T>

declare const actionWritebackValueType: unique symbol

export interface BaseActionDefinition<
  TId extends string = string,
  TParams extends ActionParamsConfig = ActionParamsConfig,
  TWriteback = unknown,
> {
  readonly kind: "action"
  readonly id: TId
  readonly params: TParams
  readonly description?: string
  /**
   * Type only, never set: what the writeback hands the edits. `null` for a writeback that returns
   * nothing, `undefined` for an action without one. Read it with `ActionWritebackOf`.
   */
  readonly [actionWritebackValueType]?: TWriteback
}

/**
 * What an action's writeback hands its edits, and what a simulation of it must return: `null` for a
 * writeback that returns nothing, `undefined` for an action without a writeback.
 */
export type ActionWritebackOf<TAction> =
  TAction extends BaseActionDefinition<string, ActionParamsConfig, infer TWriteback>
    ? TWriteback
    : never

/**
 * What a request may decide for an action's writeback on a branch: the reply to use, typed as the
 * writeback's, or the failure to fail with. A writeback that returns nothing has no reply to
 * decide, only a failure; an action without a writeback has nothing to decide: `never`.
 */
export type ActionSimulationOf<TAction> = [ActionWritebackOf<TAction>] extends [undefined]
  ? never
  : [ActionWritebackOf<TAction>] extends [null]
    ? SimulatedWritebackFailure | false
    :
        | { readonly writeback: ActionWritebackOf<TAction>; readonly fail?: never }
        | SimulatedWritebackFailure
        | false

type SimulatedWritebackFailure = { readonly fail: string; readonly writeback?: never }

export interface GlobalActionPhaseDefinitions<TWriteback = unknown> {
  readonly validate: readonly GlobalActionValidator<Record<string, unknown>>[]
  readonly writeback?: GlobalActionWritebackHandler<Record<string, unknown>, TWriteback>
  readonly simulate?: GlobalActionSimulateHandler<Record<string, unknown>, TWriteback>
  readonly edits?: GlobalActionEditsHandler<Record<string, unknown>, TWriteback>
  readonly effects?: GlobalActionEffectsHandler<Record<string, unknown>, TWriteback>
}

export interface ObjectActionPhaseDefinitions<TWriteback = unknown> {
  readonly validate: readonly ActionValidator<
    ObjectTypeWithPropertyTokens,
    Record<string, unknown>
  >[]
  readonly writeback?: ActionWritebackHandler<
    ObjectTypeWithPropertyTokens,
    Record<string, unknown>,
    TWriteback
  >
  readonly simulate?: ActionSimulateHandler<
    ObjectTypeWithPropertyTokens,
    Record<string, unknown>,
    TWriteback
  >
  readonly edits?: ActionEditsHandler<
    ObjectTypeWithPropertyTokens,
    Record<string, unknown>,
    TWriteback
  >
  readonly effects?: ActionEffectsHandler<
    ObjectTypeWithPropertyTokens,
    Record<string, unknown>,
    TWriteback
  >
}

export interface GlobalActionDefinition<
  TId extends string = string,
  TParams extends ActionParamsConfig = ActionParamsConfig,
  TWriteback = unknown,
> extends BaseActionDefinition<TId, TParams, TWriteback> {
  readonly binding: { readonly kind: "global" }
  readonly phases: GlobalActionPhaseDefinitions
}

export interface ObjectActionDefinition<
  TId extends string = string,
  TObjectType extends ObjectTypeWithPropertyTokens = ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig = ActionParamsConfig,
  TWriteback = unknown,
> extends BaseActionDefinition<TId, TParams, TWriteback> {
  readonly binding: { readonly kind: "object"; readonly objectType: TObjectType }
  readonly phases: ObjectActionPhaseDefinitions
}

export type ActionDefinition<
  TId extends string = string,
  TObjectType extends ObjectTypeWithPropertyTokens = ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig = ActionParamsConfig,
  TWriteback = unknown,
> =
  | GlobalActionDefinition<TId, TParams, TWriteback>
  | ObjectActionDefinition<TId, TObjectType, TParams, TWriteback>

/**
 * What `.edits()` takes after a writeback that returns a value, until `.simulate()` gives a branch
 * that reply: the handler as usual, so it and the rest of the chain stay typed, and this message,
 * which no handler satisfies, as the one error.
 */
type DeclareSimulateFirst<THandler> = THandler & {
  readonly "Declare .simulate() before .edits(): on a branch it answers in place of this writeback": true
}

/**
 * After `.writeback()`. A writeback that returns nothing needs nothing more: a branch answers in
 * its place with no reply. One that returns a value its edits read declares `.simulate()` first.
 */
type GlobalActionAfterWriteback<
  TId extends string,
  TParams extends ActionParamsConfig,
  TWriteback,
> = [TWriteback] extends [null]
  ? GlobalActionAfterWritebackBuilder<TId, TParams, TWriteback>
  : GlobalActionWritebackReplyBuilder<TId, TParams, TWriteback>

type ObjectActionAfterWriteback<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
  TWriteback,
> = [TWriteback] extends [null]
  ? ObjectActionAfterWritebackBuilder<TId, TObjectType, TParams, TWriteback>
  : ObjectActionWritebackReplyBuilder<TId, TObjectType, TParams, TWriteback>

/** After a writeback that returns a value: `.simulate()`, then `.edits()`. */
export interface GlobalActionWritebackReplyBuilder<
  TId extends string,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends GlobalActionDefinition<TId, TParams, TWriteback> {
  simulate(
    handler: GlobalActionSimulateHandler<InferActionParams<TParams>, TWriteback>
  ): GlobalActionAfterSimulateBuilder<TId, TParams, TWriteback>
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: DeclareSimulateFirst<
      GlobalActionEditsHandler<InferActionParams<TParams>, TWriteback, TResult>
    >
  ): GlobalActionAfterEditsBuilder<TId, TParams, TWriteback>
}

/** After a writeback that returns a value: `.simulate()`, then `.edits()`. */
export interface ObjectActionWritebackReplyBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends ObjectActionDefinition<TId, TObjectType, TParams, TWriteback> {
  simulate(
    handler: ActionSimulateHandler<TObjectType, InferActionParams<TParams>, TWriteback>
  ): ObjectActionAfterSimulateBuilder<TId, TObjectType, TParams, TWriteback>
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: DeclareSimulateFirst<
      ActionEditsHandler<TObjectType, InferActionParams<TParams>, TWriteback, TResult>
    >
  ): ObjectActionAfterEditsBuilder<TId, TObjectType, TParams, TWriteback>
}

/** After a writeback that returns nothing: `.simulate()` is optional, then `.edits()`. */
export interface GlobalActionAfterWritebackBuilder<
  TId extends string,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends GlobalActionAfterSimulateBuilder<TId, TParams, TWriteback> {
  simulate(
    handler: GlobalActionSimulateHandler<InferActionParams<TParams>, TWriteback>
  ): GlobalActionAfterSimulateBuilder<TId, TParams, TWriteback>
}

export interface GlobalActionAfterSimulateBuilder<
  TId extends string,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends GlobalActionDefinition<TId, TParams, TWriteback> {
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: GlobalActionEditsHandler<InferActionParams<TParams>, TWriteback, TResult>
  ): GlobalActionAfterEditsBuilder<TId, TParams, TWriteback>
}

/** After a writeback that returns nothing: `.simulate()` is optional, then `.edits()`. */
export interface ObjectActionAfterWritebackBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends ObjectActionAfterSimulateBuilder<TId, TObjectType, TParams, TWriteback> {
  simulate(
    handler: ActionSimulateHandler<TObjectType, InferActionParams<TParams>, TWriteback>
  ): ObjectActionAfterSimulateBuilder<TId, TObjectType, TParams, TWriteback>
}

export interface ObjectActionAfterSimulateBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends ObjectActionDefinition<TId, TObjectType, TParams, TWriteback> {
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: ActionEditsHandler<TObjectType, InferActionParams<TParams>, TWriteback, TResult>
  ): ObjectActionAfterEditsBuilder<TId, TObjectType, TParams, TWriteback>
}

export interface GlobalActionAfterEditsBuilder<
  TId extends string,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends GlobalActionDefinition<TId, TParams, TWriteback> {
  effects<const TResult extends ActionNoResultHandlerResult>(
    handler: GlobalActionEffectsHandler<InferActionParams<TParams>, TWriteback, TResult>
  ): GlobalActionDefinition<TId, TParams, TWriteback>
}

export interface ObjectActionAfterEditsBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
  TWriteback,
> extends ObjectActionDefinition<TId, TObjectType, TParams, TWriteback> {
  effects<const TResult extends ActionNoResultHandlerResult>(
    handler: ActionEffectsHandler<TObjectType, InferActionParams<TParams>, TWriteback, TResult>
  ): ObjectActionDefinition<TId, TObjectType, TParams, TWriteback>
}

export interface GlobalActionPhaseBuilder<TId extends string, TParams extends ActionParamsConfig> {
  validate(
    validator: GlobalActionValidator<InferActionParams<TParams>>
  ): GlobalActionPhaseBuilder<TId, TParams>
  writeback<const TResult>(
    handler: GlobalActionWritebackHandler<InferActionParams<TParams>, TResult> &
      GlobalActionWritebackHandler<
        InferActionParams<TParams>,
        WritebackResult<NoInfer<Awaited<TResult>>>
      >
  ): GlobalActionAfterWriteback<TId, TParams, ActionWritebackValue<TResult>>
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: GlobalActionEditsHandler<InferActionParams<TParams>, undefined, TResult>
  ): GlobalActionAfterEditsBuilder<TId, TParams, undefined>
}

export interface ObjectActionPhaseBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends ActionParamsConfig,
> {
  validate(
    validator: ActionValidator<TObjectType, InferActionParams<TParams>>
  ): ObjectActionPhaseBuilder<TId, TObjectType, TParams>
  writeback<const TResult>(
    handler: ActionWritebackHandler<TObjectType, InferActionParams<TParams>, TResult> &
      ActionWritebackHandler<
        TObjectType,
        InferActionParams<TParams>,
        WritebackResult<NoInfer<Awaited<TResult>>>
      >
  ): ObjectActionAfterWriteback<TId, TObjectType, TParams, ActionWritebackValue<TResult>>
  edits<const TResult extends ActionNoResultHandlerResult>(
    handler: ActionEditsHandler<TObjectType, InferActionParams<TParams>, undefined, TResult>
  ): ObjectActionAfterEditsBuilder<TId, TObjectType, TParams, undefined>
}

export interface GlobalActionParamsBuilder<TId extends string> {
  params<const TParams extends ActionParamsConfig>(
    params: TParams
  ): GlobalActionPhaseBuilder<TId, TParams>
}

export interface ObjectActionParamsBuilder<
  TId extends string,
  TObjectType extends ObjectTypeWithPropertyTokens,
> {
  params<const TParams extends ActionParamsConfig>(
    params: TParams
  ): ObjectActionPhaseBuilder<TId, TObjectType, TParams>
}

export interface ActionBuilder<TId extends string> extends GlobalActionParamsBuilder<TId> {
  on<const TObjectType extends ObjectTypeWithPropertyTokens>(
    objectType: TObjectType
  ): ObjectActionParamsBuilder<TId, TObjectType>
}
