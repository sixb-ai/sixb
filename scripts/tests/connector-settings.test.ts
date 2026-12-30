import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { oidc } from "@sixb/auth-oidc"
import { aceIot } from "@sixb/connector-ace-iot"
import { canva } from "@sixb/connector-canva"
import { companycam } from "@sixb/connector-companycam"
import { ctm } from "@sixb/connector-ctm"
import { exa } from "@sixb/connector-exa"
import { fleetio } from "@sixb/connector-fleetio"
import { fullenrich } from "@sixb/connector-fullenrich"
import { github, githubApp } from "@sixb/connector-github"
import { google, GOOGLE_ADS_SCOPE, googleAds } from "@sixb/connector-google"
import { imap } from "@sixb/connector-imap"
import { linkedin } from "@sixb/connector-linkedin"
import { mercury } from "@sixb/connector-mercury"
import { meta } from "@sixb/connector-meta"
import { microsoft } from "@sixb/connector-microsoft"
import { monday } from "@sixb/connector-monday"
import { notion } from "@sixb/connector-notion"
import { pandadoc } from "@sixb/connector-pandadoc"
import { pennylane } from "@sixb/connector-pennylane"
import { pipedrive } from "@sixb/connector-pipedrive"
import { plaud } from "@sixb/connector-plaud"
import { procore } from "@sixb/connector-procore"
import { projectmark } from "@sixb/connector-projectmark"
import { quickbooks } from "@sixb/connector-quickbooks"
import { rest } from "@sixb/connector-rest"
import { samsara } from "@sixb/connector-samsara"
import { sftp } from "@sixb/connector-sftp"
import { sql } from "@sixb/connector-sql"
import { stripe } from "@sixb/connector-stripe"
import { teamleader } from "@sixb/connector-teamleader"
import { tiktok } from "@sixb/connector-tiktok"
import { unipile } from "@sixb/connector-unipile"

// What a project reads from its environment for a connector, or a sign-in, holds to one rule in
// every package: production refuses to start without it, and names it; anywhere else the project
// loads, a branch included, and the first use names it (each package's own suite). Guard check: drop
// `requireInProduction` from a package, or check a value as it loads: its row fails.

/** What a package reads from the environment, by option, and how a project passes it. */
interface Subject {
  readonly settings: Readonly<Record<string, string>>
  /** What a project may leave out, but not pass blank. */
  readonly optional?: Readonly<Record<string, string>>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an unset variable reads `undefined` where the options say string.
  readonly load: (settings: Readonly<Record<string, any>>) => unknown
}

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
})
const TENANT = "11111111-2222-3333-4444-555555555555"
const client = { clientId: "client-id", clientSecret: "client-secret" }
const app = { appId: "app-id", appSecret: "app-secret" }

/** By folder in `connectors/`, one for each way in. */
const CONNECTORS: Readonly<Record<string, readonly Subject[]>> = {
  "ace-iot": [{ settings: { apiKey: "key" }, load: ({ apiKey }) => aceIot({ apiKey }) }],
  canva: [
    {
      settings: client,
      load: ({ clientId, clientSecret }) =>
        canva({ clientId, clientSecret, scopes: ["design:meta:read"] }),
    },
  ],
  companycam: [{ settings: { token: "token" }, load: ({ token }) => companycam({ token }) }],
  ctm: [
    {
      settings: { accessKey: "key", secretKey: "secret" },
      optional: { accountId: "12345" },
      load: ({ accessKey, secretKey, accountId }) => ctm({ accessKey, secretKey, accountId }),
    },
  ],
  exa: [{ settings: { apiKey: "key" }, load: ({ apiKey }) => exa({ apiKey }) }],
  fleetio: [
    {
      settings: { apiKey: "key", accountToken: "token" },
      load: ({ apiKey, accountToken }) => fleetio({ apiKey, accountToken }),
    },
  ],
  fullenrich: [{ settings: { apiKey: "key" }, load: ({ apiKey }) => fullenrich({ apiKey }) }],
  github: [
    { settings: { token: "token" }, load: ({ token }) => github({ token }) },
    {
      settings: { "oauth.clientId": "client-id", "oauth.clientSecret": "client-secret" },
      load: (settings) =>
        github({
          auth: {
            oauth: {
              clientId: settings["oauth.clientId"],
              clientSecret: settings["oauth.clientSecret"],
            },
          },
        }),
    },
    {
      settings: { appId: "123", privateKey },
      optional: { installationId: "456" },
      load: ({ appId, privateKey, installationId }) =>
        github({ auth: { app: { appId, privateKey, installationId } } }),
    },
    {
      settings: { appId: "123", privateKey },
      optional: { installationId: "456" },
      load: ({ appId, privateKey, installationId }) =>
        githubApp({ appId, privateKey, installationId }),
    },
  ],
  google: [
    {
      settings: { "oauth.clientId": "client-id", "oauth.clientSecret": "client-secret" },
      load: (settings) =>
        google({
          auth: {
            oauth: {
              clientId: settings["oauth.clientId"],
              clientSecret: settings["oauth.clientSecret"],
              scopes: ["https://www.googleapis.com/auth/drive.readonly"],
            },
          },
        }),
    },
    {
      settings: {
        "serviceAccountKey.client_email": "bot@project.iam.gserviceaccount.com",
        "serviceAccountKey.private_key": privateKey,
      },
      load: (settings) =>
        google({
          auth: {
            serviceAccountKey: {
              client_email: settings["serviceAccountKey.client_email"],
              private_key: settings["serviceAccountKey.private_key"],
            },
            scopes: ["https://www.googleapis.com/auth/drive.readonly"],
          },
        }),
    },
    {
      settings: { developerToken: "token", loginCustomerId: "123-456-7890" },
      load: ({ developerToken, loginCustomerId }) =>
        googleAds({
          developerToken,
          loginCustomerId,
          auth: { applicationDefault: true, scopes: [GOOGLE_ADS_SCOPE] },
        }),
    },
  ],
  imap: [
    {
      settings: { host: "imap.example.com", "auth.user": "ada", "auth.pass": "secret" },
      load: (settings) =>
        imap({
          host: settings.host,
          auth: { user: settings["auth.user"], pass: settings["auth.pass"] },
        }),
    },
  ],
  linkedin: [
    {
      settings: client,
      load: ({ clientId, clientSecret }) =>
        linkedin({ clientId, clientSecret, accountType: "ad-account", scopes: ["r_ads"] }),
    },
  ],
  mercury: [
    { settings: { accessToken: "token" }, load: ({ accessToken }) => mercury({ accessToken }) },
  ],
  meta: [
    { settings: { accessToken: "token" }, load: ({ accessToken }) => meta({ accessToken }) },
    {
      settings: { ...app, configId: "config-id" },
      load: ({ appId, appSecret, configId }) => meta({ appId, appSecret, configId }),
    },
    {
      settings: { ...app, configId: "config-id" },
      load: ({ appId, appSecret, configId }) =>
        meta({ appId, appSecret, configId, accounts: "instagram" }),
    },
    {
      settings: app,
      load: ({ appId, appSecret }) =>
        meta({ appId, appSecret, accounts: "instagram", login: "instagram" }),
    },
  ],
  microsoft: [
    {
      settings: { tenantId: TENANT, ...client },
      optional: { webhookSecret: "s".repeat(40) },
      load: ({ tenantId, clientId, clientSecret, webhookSecret }) =>
        microsoft({ auth: { tenantId, clientId, clientSecret }, webhookSecret }),
    },
    {
      settings: {
        tenantId: TENANT,
        clientId: "client-id",
        "clientCertificate.thumbprintSha256": "a".repeat(64),
        "clientCertificate.privateKey": privateKey,
      },
      load: ({ tenantId, clientId, ...certificate }) =>
        microsoft({
          auth: {
            tenantId,
            clientId,
            clientCertificate: {
              thumbprintSha256: certificate["clientCertificate.thumbprintSha256"],
              privateKey: certificate["clientCertificate.privateKey"],
            },
          },
        }),
    },
    {
      settings: {
        "oauth.tenantId": TENANT,
        "oauth.clientId": "client-id",
        "oauth.clientSecret": "client-secret",
      },
      load: (settings) =>
        microsoft({
          auth: {
            oauth: {
              tenantId: settings["oauth.tenantId"],
              clientId: settings["oauth.clientId"],
              clientSecret: settings["oauth.clientSecret"],
              scopes: ["Mail.Read"],
            },
          },
        }),
    },
  ],
  monday: [{ settings: { token: "token" }, load: ({ token }) => monday({ token }) }],
  notion: [{ settings: { token: "token" }, load: ({ token }) => notion({ token }) }],
  pandadoc: [
    {
      settings: { apiKey: "key" },
      optional: { webhookSharedKey: "shared" },
      load: ({ apiKey, webhookSharedKey }) => pandadoc({ apiKey, webhookSharedKey }),
    },
  ],
  pennylane: [
    { settings: { accessToken: "token" }, load: ({ accessToken }) => pennylane({ accessToken }) },
  ],
  pipedrive: [{ settings: { apiToken: "token" }, load: ({ apiToken }) => pipedrive({ apiToken }) }],
  plaud: [{ settings: { clientId: "client-id" }, load: ({ clientId }) => plaud({ clientId }) }],
  procore: [
    {
      settings: client,
      optional: { webhookSecret: "secret" },
      load: ({ clientId, clientSecret, webhookSecret }) =>
        procore({ auth: { clientId, clientSecret }, webhookSecret }),
    },
    {
      settings: client,
      load: ({ clientId, clientSecret }) =>
        procore({ auth: { oauth: { clientId, clientSecret } } }),
    },
  ],
  projectmark: [{ settings: { token: "token" }, load: ({ token }) => projectmark({ token }) }],
  quickbooks: [
    {
      settings: client,
      load: ({ clientId, clientSecret }) =>
        quickbooks({ clientId, clientSecret, environment: "production" }),
    },
  ],
  rest: [
    { settings: { baseUrl: "https://erp.example.com" }, load: ({ baseUrl }) => rest({ baseUrl }) },
  ],
  samsara: [{ settings: { token: "token" }, load: ({ token }) => samsara({ token }) }],
  sftp: [
    {
      settings: { host: "sftp.example.com", username: "ada", password: "secret" },
      load: ({ host, username, password }) => sftp({ host, username, password }),
    },
  ],
  sql: [
    {
      settings: { connection: "postgres://erp.example.com/erp" },
      load: ({ connection }) => sql(connection),
    },
    { settings: { url: "postgres://erp.example.com/erp" }, load: ({ url }) => sql({ url }) },
  ],
  stripe: [
    {
      settings: { apiKey: "sk_key" },
      optional: { webhookSecret: "whsec_key" },
      load: ({ apiKey, webhookSecret }) => stripe({ apiKey, webhookSecret }),
    },
  ],
  teamleader: [
    { settings: { accessToken: "token" }, load: ({ accessToken }) => teamleader({ accessToken }) },
  ],
  tiktok: [
    {
      settings: { ...client, authorizationUrl: "https://www.tiktok.com/v2/auth/authorize" },
      load: ({ clientId, clientSecret, authorizationUrl }) =>
        tiktok({ api: "organic", clientId, clientSecret, authorizationUrl }),
    },
    {
      settings: { clientKey: "client-key", clientSecret: "client-secret" },
      load: ({ clientKey, clientSecret }) => tiktok({ api: "display", clientKey, clientSecret }),
    },
    {
      settings: { appId: "app-id", secret: "app-secret" },
      load: ({ appId, secret }) => tiktok({ api: "marketing", appId, secret }),
    },
  ],
  unipile: [
    {
      settings: { dsn: "https://api1.unipile.com:13111", accessToken: "token" },
      optional: { webhookSecret: "secret" },
      load: ({ dsn, accessToken, webhookSecret }) => unipile({ dsn, accessToken, webhookSecret }),
    },
  ],
}

const SIGN_IN: Subject = {
  settings: { issuer: "https://accounts.example.com", ...client },
  load: ({ issuer, clientId, clientSecret }) => oidc({ issuer, clientId, clientSecret }),
}

const NODE_ENV = process.env.NODE_ENV

afterEach(() => {
  process.env.NODE_ENV = NODE_ENV
})

function loadError(subject: Subject, settings: Readonly<Record<string, unknown>>): unknown {
  try {
    subject.load(settings)
    return null
  } catch (error) {
    return error
  }
}

describe("a setting left out of the environment", () => {
  const subjects = [
    ...Object.entries(CONNECTORS).flatMap(([name, ways]) =>
      ways.map((subject, index) => [ways.length > 1 ? `${name} ${index + 1}` : name, subject])
    ),
    ["oidc", SIGN_IN],
  ] as [string, Subject][]

  test.each(subjects)("keeps production from starting, and nothing else: %s", (_name, subject) => {
    const { optional = {} } = subject
    const all = { ...subject.settings, ...optional }

    for (const option of Object.keys(all)) {
      for (const absent of option in optional ? ["", " "] : [undefined, "", " "]) {
        const settings = { ...all, [option]: absent }

        process.env.NODE_ENV = "production"
        expect(String(loadError(subject, settings))).toContain(`Missing ${option}: production`)

        process.env.NODE_ENV = "development"
        expect(loadError(subject, settings)).toBeNull()
      }
    }

    process.env.NODE_ENV = "production"
    expect(loadError(subject, subject.settings)).toBeNull()
    expect(loadError(subject, all)).toBeNull()
  })

  // A new connector takes its row above.
  test("is checked for every connector", () => {
    const folders = readdirSync(join(import.meta.dir, "../../connectors"), { withFileTypes: true })
    const connectors = folders.filter((entry) => entry.isDirectory()).map(({ name }) => name)

    expect(Object.keys(CONNECTORS).sort()).toEqual(connectors.sort())
  })
})
