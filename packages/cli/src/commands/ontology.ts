import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import { fail, writeJson, writeText } from "../output"
import { GROUP_HELP } from "./metadata"
import { asRecord, asRecords, idSegment, vectorProfileNames } from "./shared"

export async function ontology(api: ApiClient, args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || isHelp(sub)) return writeText(GROUP_HELP.ontology)
  if (sub === "list") {
    if (requestsHelp(rest)) return writeText("Usage: sixb ontology list [--full]")
    const { options } = parseCommandArgs(rest, { "--full": "boolean" }, "ontology list")
    const full = options["--full"] ?? false
    const value = await api.get("/api/object-types")
    if (full) return writeJson(value)
    if (!Array.isArray(value)) fail("The ontology API returned an invalid response.")
    return writeJson(
      value.map((entry) => {
        const type = asRecord(entry)
        const properties = asRecords(type.properties)
        const vectorProfiles = vectorProfileNames(type)
        return {
          id: type.id,
          name: type.name,
          description: type.description,
          primaryPropertyId: properties.find((property) => property.primary === true)?.id,
          ...(vectorProfiles.length === 0 ? {} : { vectorProfiles }),
          links: asRecords(type.links).map(
            ({ id, name, description, targetObjectTypeId, cardinality }) => ({
              id,
              name,
              ...(description === undefined ? {} : { description }),
              targetObjectTypeId,
              cardinality,
            })
          ),
          actions: asRecords(type.actions).map(({ id, name, description }) => ({
            id,
            name,
            ...(description === undefined ? {} : { description }),
          })),
        }
      })
    )
  }
  if (sub === "get") {
    if (requestsHelp(rest)) return writeText("Usage: sixb ontology get <object-type>")
    const { positionals } = parseCommandArgs(rest, {}, "ontology get", 1)
    return writeJson(await api.get(`/api/object-types/${idSegment(positionals[0])}`))
  }
  if (sub === "retry-vectors") {
    const usage = "Usage: sixb ontology retry-vectors <object-type> [--code <failure-code>]"
    if (requestsHelp(rest)) return writeText(usage)
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--code": "string" },
      "ontology retry-vectors",
      1
    )
    const code = options["--code"]
    return writeJson(
      await api.post(
        `/api/object-types/${idSegment(positionals[0])}/vectors/retry`,
        code === undefined ? {} : { code }
      )
    )
  }
  fail(`Unknown ontology command '${sub}'.`)
}
