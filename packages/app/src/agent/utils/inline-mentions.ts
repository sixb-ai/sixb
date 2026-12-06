import { type AgentContextEntryInput, agentContextIdentity } from "@sixb/core/agents/context"

/**
 * An object the reader picked with `@`, written where they picked it: `@` and its label, in the
 * text the model reads, so "ask @Dana Reyes about @WO-1042" keeps who and what in the sentence.
 * The text is the record: an object picked this way is one whose token the text still holds, so
 * nothing tracks positions as the text changes, and a draft or a sent message shows the same.
 */
export interface InlineMention {
  readonly start: number
  readonly end: number
  /** The context entry it stands for, by `agentContextIdentity`. */
  readonly identity: string
}

export type InlineSegment =
  | { readonly text: string; readonly mention?: undefined }
  | { readonly text: string; readonly mention: InlineMention }

/** How an object picked with `@` is written in the text. */
export function mentionToken(label: string): string {
  return `@${label}`
}

/**
 * The tokens in the text, in order, each the first free one of an explicit object's label. A
 * token starts a word and ends one: "@Dana Reyes's" holds Dana Reyes, "@Dana Reyesy" does not.
 */
export function inlineMentions(
  text: string,
  entries: readonly AgentContextEntryInput[]
): readonly InlineMention[] {
  const mentions: InlineMention[] = []
  for (const entry of entries) {
    const { context } = entry
    if (entry.origin !== "explicit" || context.kind !== "object" || !context.label) continue

    const token = mentionToken(context.label)
    for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
      const end = at + token.length
      const startsWord = at === 0 || /\s/.test(text[at - 1] ?? "")
      const endsWord = end === text.length || !/[\p{L}\p{N}]/u.test(text[end] ?? "")
      const free = mentions.every((taken) => end <= taken.start || at >= taken.end)
      if (startsWord && endsWord && free) {
        mentions.push({ start: at, end, identity: agentContextIdentity(context) })
        break
      }
    }
  }
  return mentions.sort((a, b) => a.start - b.start)
}

/** The text cut at its tokens, to draw each as a mention. */
export function inlineSegments(
  text: string,
  mentions: readonly InlineMention[]
): readonly InlineSegment[] {
  const segments: InlineSegment[] = []
  let at = 0
  for (const mention of mentions) {
    if (mention.start > at) segments.push({ text: text.slice(at, mention.start) })
    segments.push({ text: text.slice(mention.start, mention.end), mention })
    at = mention.end
  }
  if (at < text.length) segments.push({ text: text.slice(at) })
  return segments
}

/** The entries that are not written in the text: the ones to show as chips. */
export function entriesBesideText(
  entries: readonly AgentContextEntryInput[],
  mentions: readonly InlineMention[]
): readonly AgentContextEntryInput[] {
  if (mentions.length === 0) return entries
  const inline = new Set(mentions.map((mention) => mention.identity))
  return entries.filter((entry) => !inline.has(agentContextIdentity(entry.context)))
}

/**
 * The entries once the text changed: an object whose token the edit broke or removed leaves with
 * it, so deleting `@Dana Reyes` takes Dana out of the message.
 */
export function entriesAfterEdit(
  entries: readonly AgentContextEntryInput[],
  before: string,
  after: string
): readonly AgentContextEntryInput[] {
  const was = inlineMentions(before, entries)
  if (was.length === 0) return entries
  const still = new Set(inlineMentions(after, entries).map((mention) => mention.identity))
  const gone = new Set(
    was.map((mention) => mention.identity).filter((identity) => !still.has(identity))
  )
  if (gone.size === 0) return entries
  return entries.filter((entry) => !gone.has(agentContextIdentity(entry.context)))
}

/** The token a key at the caret would cut into: Backspace takes the one it ends or is inside. */
export function mentionAtCaret(
  mentions: readonly InlineMention[],
  caret: number,
  key: "Backspace" | "Delete"
): InlineMention | null {
  return (
    mentions.find((mention) =>
      key === "Backspace"
        ? caret > mention.start && caret <= mention.end
        : caret >= mention.start && caret < mention.end
    ) ?? null
  )
}
