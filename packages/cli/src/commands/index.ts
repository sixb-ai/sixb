import type { ApiClient } from "../api-client"
import { fail } from "../output"
import { actions } from "./actions"
import { artifacts } from "./artifacts"
import { branches, preview } from "./branches"
import { datasets, runnables } from "./data"
import { files } from "./files"
import { memory } from "./memory"
import { models } from "./models"
import { objects } from "./objects"
import { activity, connectors, logs } from "./observability"
import { ontology } from "./ontology"
import { project } from "./project"
import { runs } from "./runs"
import { schedules } from "./schedules"
import { serviceAccounts } from "./service-accounts"
import { shares } from "./shares"
import { type StatusContext, status } from "./status"
import { telemetry } from "./telemetry"
import { threads } from "./threads"
import { tokens } from "./tokens"
import { users } from "./users"
import { workflows } from "./workflows"

type Command = (
  api: ApiClient,
  args: readonly string[],
  /** How the connection was chosen, which `status` reports. */
  context: StatusContext
) => Promise<void>

/** Every API command, by the name `sixb` takes. `sixb --help` describes them (`metadata.ts`). */
const COMMANDS: Readonly<Record<string, Command>> = {
  status,
  project,
  ontology,
  objects,
  telemetry,
  actions: (api, args) => actions(api, args),
  "action-runs": (api, args) => runs(api, "action", args),
  workflows,
  "workflow-runs": (api, args) => runs(api, "workflow", args),
  datasets,
  syncs: (api, args) => runnables(api, "syncs", args),
  "sync-runs": (api, args) => runs(api, "sync", args),
  pipelines: (api, args) => runnables(api, "pipelines", args),
  "pipeline-runs": (api, args) => runs(api, "pipeline", args),
  schedules: (api, args) => schedules(api, args),
  files,
  users,
  tokens,
  "service-accounts": serviceAccounts,
  shares,
  threads,
  memory,
  artifacts,
  models,
  logs,
  activity,
  connectors,
  branches: (api, args) => branches(api, args),
  preview: (api, args) => preview(api, args),
}

export function isInstanceCommand(command: string): boolean {
  return Object.hasOwn(COMMANDS, command)
}

export async function dispatch(
  api: ApiClient,
  command: string,
  args: readonly string[],
  context: StatusContext = {}
): Promise<void> {
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined
  if (!run) fail(`Unknown command '${command}'. Run 'sixb --help'.`)
  return run(api, args, context)
}
