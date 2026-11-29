import { actionNodeExecutor } from "../nodes/action-node-executor"
import { agentNodeExecutor } from "../nodes/agent-node-executor"
import { workflowNodeExecutor } from "../nodes/child-node-executors"
import { endNodeExecutor } from "../nodes/end-node-executor"
import { forEachNodeExecutor } from "../nodes/for-each-node-executor"
import { interventionNodeExecutor } from "../nodes/intervention-node-executor"
import { sleepNodeExecutor } from "../nodes/sleep-node-executor"
import { stepNodeExecutor } from "../nodes/step-node-executor"
import type { WorkflowNodeExecutorRegistry } from "./node-executor"

export const workflowNodeExecutors = {
  action: actionNodeExecutor,
  agent: agentNodeExecutor,
  end: endNodeExecutor,
  forEach: forEachNodeExecutor,
  intervention: interventionNodeExecutor,
  sleep: sleepNodeExecutor,
  step: stepNodeExecutor,
  workflow: workflowNodeExecutor,
} satisfies WorkflowNodeExecutorRegistry
