/**
 * Typed boundary for turning one resolved primitive run intent into durable state and transport.
 * Implementations own their primitive-specific validation, persistence, and queue publication.
 */
export interface RunDispatcher<TInput, TResult> {
  dispatch(input: TInput): Promise<TResult>
  /**
   * Admits each input as `dispatch` would, together where it can, and settles each one, in order.
   * It rejects only when it admitted none of them: the caller then dispatches each alone.
   */
  dispatchMany?(inputs: readonly TInput[]): Promise<readonly PromiseSettledResult<TResult>[]>
}
