import {
  Bot,
  Cog,
  Flag,
  Hourglass,
  type LucideIcon,
  Play,
  Repeat,
  UserCheck,
  Workflow,
  Zap,
} from "lucide-react"

/** A node of a workflow, or its start: what the canvas and the run page both draw. */
export type WorkflowNodeKind =
  | "start"
  | "step"
  | "action"
  | "intervention"
  | "agent"
  | "sleep"
  | "end"
  | "workflow"
  | "forEach"

/** One icon per kind, wherever a node is drawn: the canvas, its panels and the run page. */
export const NODE_KIND_ICONS: Record<WorkflowNodeKind, LucideIcon> = {
  start: Play,
  step: Cog,
  action: Zap,
  intervention: UserCheck,
  agent: Bot,
  sleep: Hourglass,
  end: Flag,
  workflow: Workflow,
  forEach: Repeat,
}

export function NodeKindIcon({
  kind,
  className = "h-3 w-3 text-muted-foreground",
}: {
  readonly kind: WorkflowNodeKind
  readonly className?: string
}) {
  const Icon = NODE_KIND_ICONS[kind]
  return <Icon aria-hidden className={className} />
}
