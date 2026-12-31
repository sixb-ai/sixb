import { magicLink, type SendMagicLinkInput } from "@sixb/auth-magic-link"
import { oidc, type SendOidcInvitationInput } from "@sixb/auth-oidc"
import {
  createSixb,
  type GroupDefinition,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  ref,
  stringEnum,
} from "@sixb/core"
import { migrateSqliteStorage, SqliteStorage } from "@sixb/sqlite"
import { renderAcmeMagicLinkEmail } from "./lib/magic-link-email"
import { securityAdmins } from "./security/groups/security-admins"
import { teamMembers } from "./security/groups/team-members"

// Switch the auth strategy with SIXB_AUTH_MODE:
//   magic-link (default) — zero setup; the sign-in link is printed to this terminal.
//   oidc                 — set SIXB_GOOGLE_CLIENT_ID and SIXB_GOOGLE_CLIENT_SECRET.
//   entra                — set SIXB_ENTRA_TENANT_ID, SIXB_ENTRA_CLIENT_ID, SIXB_ENTRA_CLIENT_SECRET.
// Set RESEND_API_KEY (+ SIXB_AUTH_EMAIL_FROM) to actually deliver the emails via Resend.
const authMode = (process.env.SIXB_AUTH_MODE ?? "magic-link").trim()
const fromEmail = process.env.SIXB_AUTH_EMAIL_FROM?.trim()

const allowedDomains = listEnv("SIXB_AUTH_ALLOWED_DOMAINS", ["example.com"])
const bootstrapUsers = listEnv("SIXB_AUTH_BOOTSTRAP_USERS", ["admin@example.com"])
const storagePath = ".sixb"

export const sixb = createAuthExampleSixb()

async function createAuthExampleSixb() {
  await migrateSqliteStorage(storagePath)

  return createSixb({
    id: "auth-example",
    storage: new SqliteStorage({ path: storagePath }),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    auth: createAuthStrategy(),
    // What the project knows about its members, beyond their name and email. Security admins fill
    // it in from Settings › Members, and code reads it with `sixb.users.get(user)`.
    users: {
      attributes: {
        jobTitle: { schema: "string", label: "Job title" },
        manager: { schema: ref.user(), label: "Manager" },
        office: { schema: stringEnum(["Lyon", "Paris", "Remote"]), label: "Office" },
      },
    },
  })
}

const entraAppRoles: Record<string, GroupDefinition> = {
  "Sixb.Admin": securityAdmins,
  "Sixb.Member": teamMembers,
}

function createAuthStrategy() {
  if (authMode === "oidc") {
    return oidc({
      id: "google-workspace",
      issuer: "https://accounts.google.com",
      clientId: requiredEnv("SIXB_GOOGLE_CLIENT_ID"),
      clientSecret: requiredEnv("SIXB_GOOGLE_CLIENT_SECRET"),
      allowedDomains,
      bootstrapUsers,
      bootstrapGroups: [securityAdmins],
      from: fromEmail,
      sendInvitation: sendAuthInvitation,
    })
  }

  if (authMode === "entra") {
    return oidc({
      id: "entra",
      issuer: `https://login.microsoftonline.com/${requiredEnv("SIXB_ENTRA_TENANT_ID")}/v2.0`,
      clientId: requiredEnv("SIXB_ENTRA_CLIENT_ID"),
      clientSecret: requiredEnv("SIXB_ENTRA_CLIENT_SECRET"),
      // Entra never sends email_verified; this single-tenant app trusts the directory's sign-in names.
      trustedEmail: (claims) => claims.preferred_username,
      // Users assigned an app role in Entra sign in without an invitation.
      groups: (claims) => claims.roles?.flatMap((role) => entraAppRoles[role] ?? []) ?? [],
      allowedDomains,
      bootstrapUsers,
      bootstrapGroups: [securityAdmins],
      from: fromEmail,
      sendInvitation: sendAuthInvitation,
    })
  }

  return magicLink({
    allowedDomains,
    bootstrapUsers,
    bootstrapGroups: [securityAdmins],
    from: fromEmail,
    subject: "Sign in to Acme Operations",
    sendMagicLink: sendMagicLinkEmail,
  })
}

async function sendMagicLinkEmail(message: SendMagicLinkInput): Promise<void> {
  const email = renderAcmeMagicLinkEmail({
    subject: message.subject,
    url: message.url,
  })

  // Print the link so you can sign in even without an email provider configured.
  console.log(`\n[auth] Magic sign-in link for ${message.email}:\n${message.url}\n`)

  if (!process.env.RESEND_API_KEY?.trim()) {
    return
  }

  await sendResendEmail({
    from: message.from,
    to: message.email,
    subject: email.subject,
    text: email.text,
    html: email.html,
  })
}

async function sendAuthInvitation(message: SendOidcInvitationInput): Promise<void> {
  console.log(`\n[auth] Invitation for ${message.email}:\n${message.text}\n`)

  if (!process.env.RESEND_API_KEY?.trim()) {
    return
  }

  await sendResendEmail({
    from: message.from,
    to: message.email,
    subject: message.subject,
    text: message.text,
    html: message.html,
  })
}

async function sendResendEmail(input: {
  readonly from?: string
  readonly to: string
  readonly subject: string
  readonly text: string
  readonly html: string
}): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${requiredEnv("RESEND_API_KEY")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: input.from ?? requiredEnv("SIXB_AUTH_EMAIL_FROM"),
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  })

  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(
      `[auth-example] Resend email failed (${response.status}): ${body || response.statusText}`
    )
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`[auth-example] ${name} is required.`)
  }
  return value
}

function listEnv(name: string, fallback: readonly string[]): readonly string[] {
  const raw = process.env[name]?.trim()
  if (!raw) {
    return fallback
  }
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
}
