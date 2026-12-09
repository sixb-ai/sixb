import { actionNodeExecutor } from "../nodes/action-node-executor"
import { agentNodeExecutor } from "../nodes/agent-node-executor"
import { sleepNodeExecutor } from "../nodes/sleep-node-executor"
import { stepNodeExecutor } from "../nodes/step-node-executor"
import type { WorkflowNodeExecutorRegistry } from "./node-executor"

export const workflowNodeExecutors = {
  action: actionNodeExecutor,
  agent: agentNodeExecutor,
  sleep: sleepNodeExecutor,
  step: stepNodeExecutor,
} satisfies WorkflowNodeExecutorRegistry
