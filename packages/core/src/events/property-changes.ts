/** The semantic change applied to one property. */
export type PropertyChangeOperation = "created" | "updated" | "cleared"

/**
 * Which properties an object or link event changed, and how: a creation names each property it
 * sets, a deletion each property the object or link held.
 */
export type PropertyChanges = Readonly<Record<string, PropertyChangeOperation>>

/** A member event's change to one profile field, with its values. */
export type PropertyChange<TValue = unknown> =
  | { readonly operation: "created"; readonly after: TValue }
  | { readonly operation: "updated"; readonly before: TValue; readonly after: TValue }
  | { readonly operation: "cleared"; readonly before: TValue; readonly after: null }

export type PropertyChangeMap<TValue = unknown> = Record<string, PropertyChange<TValue>>
