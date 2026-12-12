import {
  can,
  defineAction,
  defineConnector,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
} from "@sixb/core"

// A billing project whose invoices go out through an accounting system, the "ledger": what
// production runs and what its branch runs, each in a process of its own. The ledger is a server
// the test runs (`ledger.ts`); this file only knows its URL.

export const projectId = "billing"
export const encryptionKey = Buffer.from(new Uint8Array(32).fill(9)).toString("base64url")

export const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("amount", "double"),
    prop("ledgerId", "string"),
    prop("status", "string"),
  ],
})

export const managers = defineGroup("managers")
export const developers = defineGroup("developers")

/** The ledger's error, as a project's writeback reports it. */
async function ledgerFailure(response: Response): Promise<Error> {
  return new Error(`The ledger answered ${response.status}: ${await response.text()}`)
}

export function billingProject(ledgerUrl: string) {
  const ledger = defineConnector("ledger", {
    type: "ledger-oauth",
    authentication: {
      type: "oauth2",
      authorizationUrl(_context, input) {
        const url = new URL("/oauth/authorize", ledgerUrl)
        url.searchParams.set("state", input.state)
        if (input.codeChallenge && input.codeChallengeMethod) {
          url.searchParams.set("code_challenge", input.codeChallenge)
          url.searchParams.set("code_challenge_method", input.codeChallengeMethod)
        }
        return url
      },
      exchangeCode: (_context, input) =>
        token({ grant_type: "authorization_code", code: input.code }),
      refresh: (_context, credentials) =>
        token({ grant_type: "refresh_token", refresh_token: credentials.refreshToken ?? "" }),
      revoke() {},
    },
    discoverAccounts() {
      return [{ id: "acme-books", label: "Acme Books" }]
    },
    connect(context) {
      return {
        async bearer() {
          return `Bearer ${(await context.tokenSource.get()).accessToken}`
        },
      }
    },
  })

  async function token(form: Record<string, string>) {
    const response = await fetch(new URL("/oauth/token", ledgerUrl), {
      method: "POST",
      body: new URLSearchParams(form),
    })
    if (!response.ok) throw await ledgerFailure(response)

    const body = (await response.json()) as {
      access_token: string
      refresh_token: string
      expires_in: number
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      tokenType: "Bearer",
      expiresAt: new Date(Date.now() + body.expires_in * 1000),
    }
  }

  /** Posts to the ledger with the bearer of the project's connection. */
  async function post(client: { bearer(): Promise<string> }, path: string, body: object) {
    const response = await fetch(new URL(path, ledgerUrl), {
      method: "POST",
      headers: { authorization: await client.bearer(), "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw await ledgerFailure(response)

    return (await response.json()) as { id: string }
  }

  const connection = { owner: { type: "project" }, slot: "default" } as const

  // The ledger numbers the invoice, the project keeps its number, and emails the customer.
  const sendInvoice = defineAction("sendInvoice")
    .on(Invoice)
    .params({})
    .writeback(async ({ sixb, target }) => {
      const client = await sixb.connector(ledger, connection)
      const sent = await post(client, "/invoices", { invoice: target.properties.id })
      return { ledgerId: sent.id }
    })
    .simulate(({ simulated }) => ({ ledgerId: simulated.id("led") }))
    .edits(({ objects, subject, writeback }) => {
      objects(Invoice).byId(subject.primaryId).update({ ledgerId: writeback.ledgerId })
    })
    .effects(async ({ subject }) => {
      await fetch(new URL("/emails", ledgerUrl), {
        method: "POST",
        body: JSON.stringify({ invoice: subject.primaryId }),
      })
    })

  // Voiding has no simulation: on a branch it runs for real, or not at all.
  const voidInvoice = defineAction("voidInvoice")
    .on(Invoice)
    .params({})
    .writeback(async ({ sixb, target }) => {
      const client = await sixb.connector(ledger, connection)
      await post(client, "/voids", { invoice: target.properties.id })
      return {}
    })
    .edits(({ objects, subject }) => {
      objects(Invoice).byId(subject.primaryId).update({ status: "void" })
    })

  const roles = [
    defineRole("managers", {
      grantedTo: [managers],
      grants: [can.view(Invoice), can.apply(sendInvoice), can.manage(ledger)],
    }),
    defineRole("developers", {
      grantedTo: [developers],
      grants: [
        can.view(Invoice),
        can.apply(sendInvoice),
        can.apply(voidInvoice),
        can.manage(project.source),
      ],
    }),
  ]

  return {
    ledger,
    sendInvoice,
    voidInvoice,
    definitions: {
      id: projectId,
      ontologies: [Invoice],
      actions: [sendInvoice, voidInvoice],
      connectors: [ledger],
      connectorConnections: { encryptionKey },
      groups: [managers, developers],
      roles,
      auth: { id: "test", kind: "dev" as const },
    },
  }
}
