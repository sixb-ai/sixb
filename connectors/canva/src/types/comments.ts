import type { CanvaRequestOptions, CanvaTeamUser, CanvaUser } from "./common"

export interface CanvaCommentContent {
  /** Mentions appear as `[user_id:team_id]`. */
  plaintext: string
  markdown?: string
}

export interface CanvaUserMention {
  /** `user_id:team_id`, the key of the mention as well. */
  tag: string
  user: CanvaTeamUser
}

export type CanvaSuggestionFormat =
  | "font_family"
  | "font_size"
  | "font_weight"
  | "font_style"
  | "color"
  | "background_color"
  | "decoration"
  | "strikethrough"
  | "link"
  | "letter_spacing"
  | "line_height"
  | "direction"
  | "text_align"
  | "list_marker"
  | "list_level"
  | "margin_inline_start"
  | "text_indent"
  | "font_size_modifier"
  | "vertical_align"

export type CanvaSuggestedEdit =
  | { type: "add"; text: string }
  | { type: "delete"; text: string }
  | { type: "format"; format: CanvaSuggestionFormat }

export type CanvaThreadType =
  | {
      type: "comment"
      content: CanvaCommentContent
      mentions: Record<string, CanvaUserMention>
      assignee?: CanvaUser
      /** Present once someone resolved the thread. */
      resolver?: CanvaUser
    }
  | {
      type: "suggestion"
      suggested_edits: CanvaSuggestedEdit[]
      status: "open" | "accepted" | "rejected"
    }

/** A comment or suggestion thread. It belongs to the design as a whole, not to a page. */
export interface CanvaThread {
  id: string
  design_id: string
  thread_type: CanvaThreadType
  /** Absent when the author's account no longer exists. */
  author?: CanvaUser
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
}

export interface CanvaReply {
  id: string
  design_id: string
  thread_id: string
  /** Absent when the author's account no longer exists. */
  author?: CanvaUser
  content: CanvaCommentContent
  mentions: Record<string, CanvaUserMention>
  /** Unix timestamp, in seconds. */
  created_at: number
  /** Unix timestamp, in seconds. */
  updated_at: number
}

export interface CanvaCreateThreadInput {
  /** 1 to 2048 characters. Mention a user with `[user_id:team_id]`. */
  message_plaintext: string
  /** User ID to assign the comment to. The message must mention that user. */
  assignee_id?: string
}

export interface CanvaCreateReplyInput {
  /** 1 to 2048 characters. Mention a user with `[user_id:team_id]`. */
  message_plaintext: string
}

export interface CanvaListRepliesOptions extends CanvaRequestOptions {
  /** 1 to 100. Canva returns 50 by default. */
  limit?: number
  continuation?: string
}
