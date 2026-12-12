import { randomUUID } from "node:crypto"
import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import { CliError, EXIT_API, fail, writeJson, writeRequestResult, writeText } from "../output"
import { GROUP_HELP } from "./metadata"
import { asRecord, idSegment, parseQueryOptions, readJson } from "./shared"

/**
 * How long `actions request` waits for the run it requested. An agent's command is killed after 30
 * seconds, which is also how long an Action has to reach its boundary: stopping first leaves the
 * agent with the run id, instead of a dead command and a request it can only repeat.
 */
const ACTION_REQUEST_WAIT_MS = 25_000

export async function actions(
  api: ApiClient,
  args: readonly string[],
  /** Test-only override of {@link ACTION_REQUEST_WAIT_MS}. */
  requestWaitMs = ACTION_REQUEST_WAIT_MS
): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || isHelp(sub) || requestsHelp(rest)) return writeText(GROUP_HELP.actions)
  if (sub === "get") {
    const { positionals } = parseCommandArgs(rest, {}, "actions get", 1)
    return writeJson(await api.get(`/api/actions/${idSegment(positionals[0])}`))
  }
  if (sub === "list") {
    const options = parseQueryOptions(rest, { "--type": "objectTypeId" }, "actions list")
    const response = await api.get("/api/actions")
    if (!options.objectTypeId) return writeJson(response)
    if (!Array.isArray(response)) fail("The actions API returned an invalid response.")
    return writeJson(
      response.filter((value) => asRecord(value).objectTypeId === options.objectTypeId)
    )
  }
  if (sub === "request") {
    const { positionals, options } = parseCommandArgs(
      rest,
      {
        "--subject": "string",
        "--type": "string",
        "--file": "string",
        "--run-id": "string",
        "--writeback": "string",
        "--fail": "string",
        "--no-simulate": "boolean",
      },
      "actions request",
      1
    )
    const actionId = positionals[0] ?? ""
    const subjectId = options["--subject"]
    const runId = options["--run-id"]

    const params = options["--file"] ? await readJson(options["--file"]) : {}
    if (Array.isArray(params) || typeof params !== "object" || params === null) {
      fail("Action params must be a JSON object.")
    }
    const simulate = parseSimulation(
      options["--writeback"],
      options["--fail"],
      options["--no-simulate"] === true
    )

    if (options["--type"] && !subjectId) fail("--type names the --subject's type: give both.")
    const subject = subjectId
      ? await objectSubject(api, actionId, subjectId, options["--type"])
      : undefined

    // The API answers once the Action has run, with its terminal run. Every request names its run,
    // so that one this command stops waiting for can still be read: the run is not cancelled.
    const requestedRunId = runId ?? `act_${randomUUID()}`
    const waiting = AbortSignal.timeout(requestWaitMs)
    try {
      return writeRequestResult(
        await api.post(
          `/api/actions/${idSegment(actionId)}`,
          {
            params,
            ...(subject ? { subject } : {}),
            runId: requestedRunId,
            ...(simulate === undefined ? {} : { simulate }),
          },
          { signal: waiting }
        )
      )
    } catch (error) {
      if (!waiting.aborted) throw subject ? error : withSubjectHint(error)
      throw new CliError(
        {
          code: "action_wait_timeout",
          message:
            `Action run '${requestedRunId}' did not finish within ${requestWaitMs / 1_000} ` +
            "seconds. It was not cancelled.",
          hint:
            `Read it with 'sixb action-runs get ${requestedRunId}': its record exists once it ` +
            `has ended. A repeated request must pass '--run-id ${requestedRunId}', or the ` +
            "Action runs twice.",
        },
        EXIT_API
      )
    }
  }
  fail(`Unknown actions command '${sub}'.`)
}

/**
 * The object an action acts on: `--subject` names it in the action's own type, read from the
 * action, unless `--type` names a subtype, which an object of that subtype is found under.
 */
async function objectSubject(
  api: ApiClient,
  actionId: string,
  primaryId: string,
  objectTypeId: string | undefined
): Promise<{ kind: "object"; objectTypeId: string; primaryId: string }> {
  if (objectTypeId) return { kind: "object", objectTypeId, primaryId }

  const action = asRecord(await api.get(`/api/actions/${idSegment(actionId)}`))
  if (typeof action.objectTypeId !== "string") {
    fail(`Action '${actionId}' acts on no object: request it without --subject.`)
  }
  return { kind: "object", objectTypeId: action.objectTypeId, primaryId }
}

/** On a branch, what the writeback does instead of the action's `.simulate()`. */
function parseSimulation(
  writeback: string | undefined,
  failure: string | undefined,
  real: boolean
): { writeback: unknown } | { fail: string } | false | undefined {
  const given = [writeback !== undefined, failure !== undefined, real].filter(Boolean).length
  if (given > 1) fail("--writeback, --fail and --no-simulate each decide the writeback: give one.")

  if (real) return false
  if (failure !== undefined) return { fail: failure }
  if (writeback === undefined) return undefined

  try {
    return { writeback: JSON.parse(writeback) }
  } catch {
    fail('--writeback must be the writeback\'s reply as JSON, such as \'{"id":"inv_1"}\'.')
  }
}

/**
 * The API names an action's missing subject in its own terms: the hint says how this command
 * takes one, since a subject written into the params file is read as params.
 */
function withSubjectHint(error: unknown): unknown {
  if (!(error instanceof CliError) || error.body.hint !== undefined) return error
  if (!error.body.message.includes("requires an object subject")) return error
  return new CliError(
    {
      ...error.body,
      hint: "Name it with --subject <id>: the --file JSON holds only its params.",
    },
    error.exitCode
  )
}
