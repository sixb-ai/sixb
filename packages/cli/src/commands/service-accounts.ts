import type { ApiClient } from "../api-client"
import { isHelp, parseCommandArgs, requestsHelp } from "../arguments"
import {
  formatGroups,
  formatShortDate,
  renderKeyValues,
  renderOutput,
  renderTable,
} from "../format"
import { fail, writeText } from "../output"
import { GROUP_HELP } from "./metadata"
import { asRecord, asRecords, idSegment } from "./shared"
import {
  assertNotAccessToken,
  createdTokenView,
  normalizeGroupIds,
  resolveExpiration,
  revokedTokenView,
  tokenTable,
} from "./tokens"

export async function serviceAccounts(api: ApiClient, args: readonly string[]): Promise<void> {
  const [sub, ...rest] = args
  if (!sub || isHelp(sub) || requestsHelp(rest)) return writeText(GROUP_HELP["service-accounts"])

  if (sub === "list") {
    const { options } = parseCommandArgs(rest, { "--json": "boolean" }, "service-accounts list")
    const result = asRecord(await api.get("/api/auth/service-accounts"))
    const items = asRecords(result.serviceAccounts)
    return renderOutput(result, {
      json: options["--json"],
      renderText: () =>
        renderTable({
          subtitle: `${items.length} visible`,
          headers: ["Name", "ID", "Status", "Groups", "Updated"],
          rows: items.map((sa) => [
            String(sa.name ?? ""),
            String(sa.id ?? ""),
            String(sa.status ?? ""),
            formatGroups(sa.groupIds),
            formatShortDate(sa.updatedAt),
          ]),
          emptyMessage: "No service accounts.",
        }),
    })
  }

  if (sub === "create") {
    const { positionals, options } = parseCommandArgs(
      rest,
      {
        "--id": "string",
        "--description": "string",
        "--group": "strings",
        "--json": "boolean",
      },
      "service-accounts create",
      [0, 1]
    )
    const name = positionals[0]?.trim()
    if (!name) fail("Usage: sixb service-accounts create <name> [--id <id>] [--group <id>]")
    const groupIds = normalizeGroupIds(options["--group"])
    const result = asRecord(
      await api.post("/api/auth/service-accounts", {
        ...(options["--id"]?.trim() ? { id: options["--id"].trim() } : {}),
        name,
        ...(options["--description"]?.trim()
          ? { description: options["--description"].trim() }
          : {}),
        ...(groupIds.length > 0 ? { groupIds } : {}),
      })
    )
    const sa = asRecord(result.serviceAccount)
    return renderOutput(result, {
      json: options["--json"],
      renderText: () =>
        renderKeyValues({
          title: "Created service account",
          titleTone: "green",
          items: [
            { label: "Name", value: String(sa.name ?? "") },
            { label: "ID", value: String(sa.id ?? "") },
            { label: "Status", value: String(sa.status ?? "") },
            { label: "Groups", value: formatGroups(sa.groupIds) },
          ],
        }),
    })
  }

  if (sub === "disable") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--json": "boolean" },
      "service-accounts disable",
      [0, 1]
    )
    const id = positionals[0]?.trim()
    if (!id) fail("Usage: sixb service-accounts disable <service-account-id>")
    const result = asRecord(
      await api.post(`/api/auth/service-accounts/${idSegment(id)}/disable`, {})
    )
    const sa = asRecord(result.serviceAccount)
    return renderOutput(result, {
      json: options["--json"],
      renderText: () =>
        renderKeyValues({
          title: "Disabled service account",
          items: [
            { label: "Name", value: String(sa.name ?? "") },
            { label: "ID", value: String(sa.id ?? "") },
            { label: "Status", value: String(sa.status ?? "") },
          ],
        }),
    })
  }

  if (sub === "tokens") {
    return serviceAccountTokens(api, rest)
  }

  fail(`Unknown service-accounts command '${sub}'. Run 'sixb service-accounts --help'.`)
}

async function serviceAccountTokens(api: ApiClient, args: readonly string[]): Promise<void> {
  const [action, ...rest] = args
  if (!action || isHelp(action) || requestsHelp(rest)) {
    return writeText(GROUP_HELP["service-accounts"])
  }

  if (action === "list") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--json": "boolean" },
      "service-accounts tokens list",
      1
    )
    const saId = positionals[0]?.trim() ?? ""
    const result = asRecord(
      await api.get(`/api/auth/service-accounts/${idSegment(saId)}/access-tokens`)
    )
    const items = asRecords(result.accessTokens)
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => tokenTable(items, saId, "No service-account tokens."),
    })
  }

  if (action === "create") {
    const { positionals, options } = parseCommandArgs(
      rest,
      {
        "--expires-at": "string",
        "--expires-in": "string",
        "--group": "strings",
        "--json": "boolean",
      },
      "service-accounts tokens create",
      [1, 2]
    )
    const saId = positionals[0]?.trim() ?? ""
    const name = positionals[1]?.trim()
    if (!name) {
      fail("Usage: sixb service-accounts tokens create <service-account-id> <name> [options]")
    }
    assertNotAccessToken(api)
    const expiresAt = resolveExpiration(options["--expires-at"], options["--expires-in"])
    const groupIds = normalizeGroupIds(options["--group"])

    const result = asRecord(
      await api.post(`/api/auth/service-accounts/${idSegment(saId)}/access-tokens`, {
        name,
        ...(expiresAt ? { expiresAt } : {}),
        ...(groupIds.length > 0 ? { groupIds } : {}),
      })
    )
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => createdTokenView(result, "Created service-account token", saId),
    })
  }

  if (action === "revoke") {
    const { positionals, options } = parseCommandArgs(
      rest,
      { "--json": "boolean" },
      "service-accounts tokens revoke",
      [1, 2]
    )
    const saId = positionals[0]?.trim() ?? ""
    const tokenId = positionals[1]?.trim()
    if (!tokenId) {
      fail("Usage: sixb service-accounts tokens revoke <service-account-id> <token-id>")
    }
    const result = asRecord(
      await api.post(
        `/api/auth/service-accounts/${idSegment(saId)}/access-tokens/${idSegment(tokenId)}/revoke`,
        {}
      )
    )
    return renderOutput(result, {
      json: options["--json"],
      renderText: () => revokedTokenView(result, "Revoked service-account token", saId),
    })
  }

  fail(`Unknown service-accounts tokens command '${action}'. Run 'sixb service-accounts --help'.`)
}
