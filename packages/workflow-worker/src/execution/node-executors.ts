import { actionNodeExecutor } from "../nodes/action-node-executor"
import { agentNodeExecutor } from "../nodes/agent-node-executor"
import { stepNodeExecutor } from "../nodes/step-node-executor"
import type { WorkflowNodeExecutorRegistry } from "./node-executor"

export const workflowNodeExecutors = {
  action: actionNodeExecutor,
  agent: agentNodeExecutor,
  step: stepNodeExecutor,
} satisfies WorkflowNodeExecutorRegistry
