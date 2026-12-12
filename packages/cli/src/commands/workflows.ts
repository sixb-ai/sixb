import { randomUUID } from "node:crypto"
import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import { fail, writeJson, writeRequestResult, writeText } from "../output"
import { GROUP_HELP } from "./metadata"
import { idSegment, readJson } from "./shared"

export async function workflows(api: ApiClient, args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || isHelp(sub) || requestsHelp(rest)) return writeText(GROUP_HELP.workflows)
  if (sub === "list") {
    parseCommandArgs(rest, {}, "workflows list")
    return writeJson(await api.get("/api/workflows"))
  }
  if (sub === "get") {
    const {
      positionals: [workflowId],
    } = parseCommandArgs(rest, {}, "workflows get", 1)
    return writeJson(await api.get(`/api/workflows/${idSegment(workflowId)}`))
  }
  if (sub === "start") {
    const {
      positionals: [workflowId],
      options,
    } = parseCommandArgs(
      rest,
      {
        "--file": "string",
        "--run-id": "string",
        "--writeback": "strings",
        "--fail": "strings",
        "--no-simulate": "strings",
      },
      "workflows start",
      1
    )
    const input: unknown = options["--file"] ? await readJson(options["--file"]) : {}
    if (Array.isArray(input) || typeof input !== "object" || input === null) {
      fail("Workflow input must be a JSON object.")
    }
    const simulate = parseStepSimulations(
      options["--writeback"] ?? [],
      options["--fail"] ?? [],
      options["--no-simulate"] ?? []
    )

    // Every start names its run, so a repeated request returns the same run instead of another.
    const runId = options["--run-id"] ?? `run_${randomUUID()}`
    return writeRequestResult(
      await api.post(`/api/workflows/${idSegment(workflowId)}/runs`, {
        input,
        runId,
        ...(simulate === undefined ? {} : { simulate }),
      })
    )
  }
  fail(`Unknown workflows command '${sub}'.`)
}

type StepSimulations = {
  [stepKey: string]: StepSimulations | { writeback: unknown } | { fail: string } | false
}

/**
 * What `--writeback <step>=<json>`, `--fail <step>=<message>` and `--no-simulate <step>` decide, by
 * step key: a dotted path reaches a child workflow's step. The server checks the steps against the
 * workflow.
 */
function parseStepSimulations(
  writebacks: readonly string[],
  failures: readonly string[],
  real: readonly string[]
): StepSimulations | undefined {
  if (writebacks.length === 0 && failures.length === 0 && real.length === 0) return undefined

  const simulate: StepSimulations = {}
  const decided: string[] = []

  const decide = (
    flag: string,
    value: string,
    decision: (text: string) => StepSimulations[string]
  ) => {
    // `--no-simulate` names the step alone; the others give it a value after `=`.
    const separator = flag === "--no-simulate" ? value.length : value.indexOf("=")
    const path = separator > 0 ? value.slice(0, separator).split(".") : []
    if (path.some((key) => key.length === 0) || path.length === 0) {
      fail(
        flag === "--no-simulate"
          ? "--no-simulate takes the step to run for real, such as --no-simulate createInvoice."
          : `${flag} takes <step>=<value>, such as ${flag} createInvoice=${EXAMPLES[flag]}.`
      )
    }

    // A step is decided once, and a child's step only when its own step is not decided whole.
    const step = path.join(".")
    const overlap = decided.find(
      (other) => other === step || step.startsWith(`${other}.`) || other.startsWith(`${step}.`)
    )
    if (overlap === step) fail(`Step '${step}' is decided twice: give it once.`)
    if (overlap !== undefined) fail(`Steps '${overlap}' and '${step}' overlap: decide one.`)
    decided.push(step)

    let parent = simulate
    for (const key of path.slice(0, -1)) {
      const child = parent[key] ?? {}
      parent[key] = child
      parent = child as StepSimulations
    }
    parent[path.at(-1) ?? ""] = decision(value.slice(separator + 1))
  }

  for (const value of writebacks) {
    decide("--writeback", value, (text) => {
      try {
        return { writeback: JSON.parse(text) }
      } catch {
        return fail(
          `--writeback must give the step's writeback reply as JSON, such as ` +
            `createInvoice=${EXAMPLES["--writeback"]}.`
        )
      }
    })
  }
  for (const value of failures) decide("--fail", value, (text) => ({ fail: text }))
  for (const value of real) decide("--no-simulate", value, () => false)

  return simulate
}

const EXAMPLES: Readonly<Record<string, string>> = {
  "--writeback": `'{"id":"inv_1"}'`,
  "--fail": `"Customer not found"`,
}
