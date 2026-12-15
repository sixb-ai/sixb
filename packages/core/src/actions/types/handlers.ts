import type { JsonValue } from "../../json"
import type { ObjectTypeWithPropertyTokens } from "../../ontology/tokens"
import type {
  ActionEditsContext,
  ActionEffectsContext,
  ActionSimulateContext,
  ActionValidationContext,
  ActionWritebackContext,
  GlobalActionEditsContext,
  GlobalActionEffectsContext,
  GlobalActionSimulateContext,
  GlobalActionValidationContext,
  GlobalActionWritebackContext,
} from "./context"

type MaybePromise<T> = T | Promise<T>
type VoidResult = ReturnType<() => void>
export type ActionNoResultHandlerResult = VoidResult | Promise<VoidResult>

export type ActionValidationFailure = { readonly error: string }

export type GlobalActionValidator<TParams extends Record<string, unknown>> = (
  ctx: GlobalActionValidationContext<TParams>
) => void | ActionValidationFailure | Promise<void> | Promise<ActionValidationFailure | undefined>

export type ActionValidator<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
> = (
  ctx: ActionValidationContext<TObjectType, TParams>
) => void | ActionValidationFailure | Promise<void> | Promise<ActionValidationFailure | undefined>

export type GlobalActionWritebackHandler<TParams extends Record<string, unknown>, TResult> = (
  ctx: GlobalActionWritebackContext<TParams>
) => MaybePromise<TResult>

export type ActionWritebackHandler<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TResult,
> = (ctx: ActionWritebackContext<TObjectType, TParams>) => MaybePromise<TResult>

/**
 * What `.simulate()` returns: the value the writeback hands the edits, or nothing for a writeback
 * that returns nothing.
 */
export type ActionSimulatedWriteback<TWriteback> = [TWriteback] extends [null]
  ? VoidResult | null
  : TWriteback

export type GlobalActionSimulateHandler<TParams extends Record<string, unknown>, TWriteback> = (
  ctx: GlobalActionSimulateContext<TParams>
) => MaybePromise<ActionSimulatedWriteback<TWriteback>>

export type ActionSimulateHandler<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TWriteback,
> = (
  ctx: ActionSimulateContext<TObjectType, TParams>
) => MaybePromise<ActionSimulatedWriteback<TWriteback>>

export type GlobalActionEditsHandler<
  TParams extends Record<string, unknown>,
  TWriteback,
  TResult extends ActionNoResultHandlerResult = ActionNoResultHandlerResult,
> = (ctx: GlobalActionEditsContext<TParams, TWriteback>) => TResult

export type ActionEditsHandler<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TWriteback,
  TResult extends ActionNoResultHandlerResult = ActionNoResultHandlerResult,
> = (ctx: ActionEditsContext<TObjectType, TParams, TWriteback>) => TResult

export type GlobalActionEffectsHandler<
  TParams extends Record<string, unknown>,
  TWriteback,
  TResult extends ActionNoResultHandlerResult = ActionNoResultHandlerResult,
> = (ctx: GlobalActionEffectsContext<TParams, TWriteback>) => TResult

export type ActionEffectsHandler<
  TObjectType extends ObjectTypeWithPropertyTokens,
  TParams extends Record<string, unknown>,
  TWriteback,
  TResult extends ActionNoResultHandlerResult = ActionNoResultHandlerResult,
> = (ctx: ActionEffectsContext<TObjectType, TParams, TWriteback>) => TResult

/**
 * What the edits get from a writeback: its reply, or `null` for one that returns nothing. A reply
 * typed `any`, such as an untyped `response.json()`, is still a reply: any JSON.
 */
export type ActionWritebackValue<TResult> = 0 extends 1 & Awaited<TResult>
  ? JsonValue
  : [Awaited<TResult>] extends [VoidResult]
    ? null
    : Awaited<TResult>
