import type { CanvasShape } from "@sixb/core/artifacts"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { Panel } from "@xyflow/react"
import {
  ChevronDown,
  Frame,
  Hand,
  MessageSquare,
  MousePointer2,
  PencilLine,
  RectangleHorizontal,
  StickyNote,
  Type,
} from "lucide-react"
import type { ReactNode } from "react"
import { useArtifactMessages } from "../../messages"
import type { NewItem } from "./draft"
import { SHAPES } from "./toolbar"

/** What a press on the canvas does: select and move what it lands on, or pan. */
export type CanvasTool = "select" | "hand"

/** A tool of the dock: square, a comfortable target under a finger too. */
export const TOOL =
  "flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px]"

/** The tool in use, or comment mode while it is on. */
const PRESSED =
  "bg-[color-mix(in_oklab,var(--primary)_14%,transparent)] text-primary hover:bg-[color-mix(in_oklab,var(--primary)_18%,transparent)] hover:text-primary"

/**
 * The canvas's one toolbar, at its foot whatever the reader does: Select and Hand; for whoever may
 * change the canvas, a note, a text, a shape and a section to add; and comments. It never changes
 * width as the selection does: what is selected is styled from the bar above it.
 */
export function CanvasDock({
  tool,
  onTool,
  onAdd,
  comments,
}: {
  /** The tool in use; null while comments are placed, which the comment button shows. */
  readonly tool: CanvasTool | null
  readonly onTool: (tool: CanvasTool) => void
  /** Adds an item in the middle of the view; absent for whoever may not change the canvas. */
  readonly onAdd?: (kind: NewItem, shape?: CanvasShape) => void
  readonly comments?: CommentButtonProps
}) {
  const messages = useArtifactMessages().canvas.toolbar
  return (
    <Panel position="bottom-center" className="!mb-4">
      <div
        role="toolbar"
        aria-label={messages.label}
        className="flex items-center gap-0.5 rounded-2xl border border-border bg-background/95 p-1 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_10px_28px_-14px_rgb(0_0_0/0.3)] backdrop-blur"
      >
        <Tool
          label={messages.select}
          keys="V"
          pressed={tool === "select"}
          onClick={() => onTool("select")}
        >
          <MousePointer2 />
        </Tool>
        <Tool
          label={messages.hand}
          keys="H"
          pressed={tool === "hand"}
          onClick={() => onTool("hand")}
        >
          <Hand />
        </Tool>
        {onAdd ? (
          <>
            <Divider />
            <Tool label={messages.note} onClick={() => onAdd("note")}>
              <StickyNote />
            </Tool>
            <Tool label={messages.text} onClick={() => onAdd("text")}>
              <Type />
            </Tool>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                aria-label={messages.shape}
                title={messages.shape}
                className={cn(TOOL, "w-auto gap-0.5 px-2")}
              >
                <RectangleHorizontal />
                <ChevronDown className="!size-3 opacity-60" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" side="top" sideOffset={8}>
                {SHAPES.map(({ shape, icon: Icon }) => (
                  <DropdownMenuItem key={shape} onSelect={() => onAdd("shape", shape)}>
                    <Icon aria-hidden="true" />
                    {messages.shapes[shape]}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Tool label={messages.section} onClick={() => onAdd("section")}>
              <Frame />
            </Tool>
          </>
        ) : null}
        {comments ? (
          <>
            <Divider />
            <CommentButton {...comments} />
          </>
        ) : null}
      </div>
    </Panel>
  )
}

export interface CommentButtonProps {
  /** Whether comments are being placed. */
  readonly active: boolean
  /** How many threads are open. */
  readonly open: number
  readonly onToggle: () => void
}

/**
 * Comments, in one button: pressed, a click places a comment, as C does, and the panel opens where
 * it fits beside the canvas; pressed again, both end. It says how many threads are open.
 */
export function CommentButton({ active, open, onToggle }: CommentButtonProps) {
  const messages = useArtifactMessages().comments
  return (
    <button
      type="button"
      aria-label={messages.toggle(open)}
      title={messages.toolHint}
      aria-pressed={active}
      aria-keyshortcuts="C"
      onClick={onToggle}
      className={cn(TOOL, open > 0 && "w-auto gap-1.5 px-2.5", active && PRESSED)}
    >
      <MessageSquare aria-hidden="true" />
      {open > 0 ? <span className="text-xs font-medium tabular-nums">{open}</span> : null}
    </button>
  )
}

/**
 * An opened board's own editing: pressed, a click on its page picks the element to change instead
 * of pressing it.
 */
export function EditBoardButton({
  active,
  onToggle,
}: {
  readonly active: boolean
  readonly onToggle: () => void
}) {
  const messages = useArtifactMessages().canvas.edit
  return (
    <Tool label={messages.board} pressed={active} onClick={onToggle}>
      <PencilLine />
    </Tool>
  )
}

function Tool({
  label,
  keys,
  pressed,
  onClick,
  children,
}: {
  readonly label: string
  /** The key that picks it, said in its title. */
  readonly keys?: string
  /** For a tool that stays in use: whether it is. */
  readonly pressed?: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={keys ? `${label} (${keys})` : label}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      {...(keys ? { "aria-keyshortcuts": keys } : {})}
      onClick={onClick}
      className={cn(TOOL, pressed && PRESSED)}
    >
      {children}
    </button>
  )
}

function Divider() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
}
