type Settled<T extends readonly unknown[]> = { -readonly [K in keyof T]: Awaited<T[K]> }

/**
 * Waits for every read or write one transaction sends at once, then throws the first failure. A
 * transaction that rolled back while one of them was still on its way would take it for the next
 * transaction's. First in time: those after it only say that the transaction already failed.
 */
export async function together<const T extends readonly unknown[]>(work: T): Promise<Settled<T>> {
  let failure: { readonly error: unknown } | null = null
  const results = await Promise.all(
    work.map(async (item) => {
      try {
        return await item
      } catch (error) {
        failure ??= { error }
        return undefined
      }
    })
  )

  if (failure) throw (failure as { readonly error: unknown }).error
  return results as Settled<T>
}
