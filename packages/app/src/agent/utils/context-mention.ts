export interface AgentContextMention {
  readonly start: number
  readonly end: number
  /** What follows the `@`, as typed: a name of a few words, such as "Dana Reyes". */
  readonly query: string
}

/** A name runs to a few words; more than that is the sentence going on after a lone `@`. */
const MAX_MENTION_WORDS = 4
const MAX_MENTION_LENGTH = 60

/**
 * Return the `@query` being typed before the caret, if any. The `@` starts a word, and the query
 * may span a few words, so a person is found by their whole name. Two spaces, a new line or another
 * `@` end it.
 */
export function findAgentContextMention(value: string, caret: number): AgentContextMention | null {
  const beforeCaret = value.slice(0, caret)
  const start = beforeCaret.lastIndexOf("@")
  if (start === -1) return null
  if (start > 0 && !/\s/.test(beforeCaret[start - 1] ?? "")) return null

  const query = beforeCaret.slice(start + 1)
  if (query.length > MAX_MENTION_LENGTH || /^\s|\n|\s\s/.test(query)) return null
  if (query.trim().split(/\s+/).length > MAX_MENTION_WORDS) return null
  return { start, end: caret, query }
}

/** Whether the query has gone past its first word, as the rest of a sentence may. */
export function mentionSpansWords(mention: AgentContextMention): boolean {
  return /\s/.test(mention.query.trim())
}

export function removeAgentContextMention(
  value: string,
  mention: AgentContextMention
): { readonly value: string; readonly caret: number } {
  return {
    value: `${value.slice(0, mention.start)}${value.slice(mention.end)}`,
    caret: mention.start,
  }
}
