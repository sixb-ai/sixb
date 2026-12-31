import { describe, expect, test } from "bun:test"
import type { CompleteAuthSessionInput } from "@sixb/core/storage"
import { InMemoryAuthStorage } from "@sixb/core/storage"
import { magicLink, type SendMagicLinkInput } from "../src"
import { hashMagicLinkToken } from "../src/tokens"

const projectId = "project-a"
const requestOrigin = "http://localhost"

function at(value: string): Date {
  return new Date(value)
}

function sessionInput(id = "ses_1"): CompleteAuthSessionInput {
  return {
    id,
    tokenHash: `${id}-hash`,
    createdAt: at("2026-05-16T10:05:00.000Z"),
    expiresAt: at("2026-05-23T10:05:00.000Z"),
  }
}

function createSender(options: { readonly fail?: boolean } = {}) {
  const messages: SendMagicLinkInput[] = []

  return {
    messages,
    async sendMagicLink(message: SendMagicLinkInput): Promise<void> {
      if (options.fail) {
        throw new Error("send failed")
      }
      messages.push(message)
    },
  }
}

function linkFromLatestMessage(messages: readonly { readonly text: string }[]): URL {
  const text = messages.at(-1)?.text ?? ""
  const match = text.match(/https?:\/\/\S+/)
  if (!match) {
    throw new Error("No magic link found in sent email")
  }
  return new URL(match[0])
}

async function requestMagicLink(input: {
  readonly storage: InMemoryAuthStorage
  readonly strategy: ReturnType<typeof magicLink>
  readonly email: string
  readonly requesterHash?: string
  readonly now?: Date
}) {
  return input.strategy.requestMagicLink({
    projectId,
    authStorage: input.storage,
    email: input.email,
    returnTo: "/dashboard",
    requestOrigin,
    requesterHash: input.requesterHash,
    now: input.now ?? at("2026-05-16T10:00:00.000Z"),
  })
}

describe("magicLink", () => {
  test("requires allowed domains", () => {
    const { sendMagicLink } = createSender()

    expect(() =>
      magicLink({
        allowedDomains: [],
        sendMagicLink,
      })
    ).toThrow("allowedDomains")
  })

  test("uses exact allowed-domain matching", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    await expect(requestMagicLink({ storage, strategy, email: "ava@acme.com" })).resolves.toEqual({
      status: "sent",
    })
    await expect(
      requestMagicLink({
        storage,
        strategy,
        email: "ava@sales.acme.com",
        now: at("2026-05-16T10:02:00.000Z"),
      })
    ).resolves.toEqual({ status: "skipped" })

    expect(messages).toHaveLength(1)
  })

  test("validates invitation recipients before storage writes", async () => {
    const storage = new InMemoryAuthStorage()
    const { sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      rateLimit: { perMinute: 1, perHour: 1 },
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_active",
      projectId,
      email: "ava@acme.com",
    })
    await storage.users.create({
      id: "usr_suspended",
      projectId,
      email: "suspended@acme.com",
      status: "suspended",
    })

    await expect(
      strategy.validateInvitationRecipient!({
        projectId,
        authStorage: storage,
        email: " Ava@Acme.COM ",
        now: at("2026-05-16T10:00:00.000Z"),
      })
    ).resolves.toEqual({ status: "allowed", email: "ava@acme.com" })
    await expect(
      strategy.validateInvitationRecipient!({
        projectId,
        authStorage: storage,
        email: "ava@example.com",
        now: at("2026-05-16T10:00:00.000Z"),
      })
    ).resolves.toEqual({ status: "disallowed_domain", email: "ava@example.com" })
    await expect(
      strategy.validateInvitationRecipient!({
        projectId,
        authStorage: storage,
        email: "suspended@acme.com",
        now: at("2026-05-16T10:00:00.000Z"),
      })
    ).resolves.toEqual({ status: "suspended_user", email: "suspended@acme.com" })

    await requestMagicLink({
      storage,
      strategy,
      email: "ava@acme.com",
      now: at("2026-05-16T10:00:00.000Z"),
    })
    await expect(
      strategy.validateInvitationRecipient!({
        projectId,
        authStorage: storage,
        email: "ava@acme.com",
        now: at("2026-05-16T10:00:30.000Z"),
      })
    ).resolves.toEqual({ status: "rate_limited", email: "ava@acme.com" })
  })

  test("sends active users a hashed magic link that names the requester only when given", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    await expect(requestMagicLink({ storage, strategy, email: " Ava@Acme.COM " })).resolves.toEqual(
      { status: "sent" }
    )

    const link = linkFromLatestMessage(messages)
    const token = link.searchParams.get("token")
    const magicLinkId = link.searchParams.get("magicLinkId")

    expect(link.origin).toBe(requestOrigin)
    expect(link.pathname).toBe("/auth/callback")
    expect(link.searchParams.get("returnTo")).toBeNull()
    expect(link.searchParams.get("requester")).toBeNull()
    expect(token).toBeTruthy()
    expect(magicLinkId).toBeTruthy()

    const record = await storage.magicLinks.getById({
      projectId,
      id: magicLinkId ?? "",
    })
    expect(record).toMatchObject({
      email: "ava@acme.com",
      strategyId: "magic-link",
      returnTo: "/dashboard",
      tokenHash: hashMagicLinkToken(token ?? ""),
    })
    expect(record?.tokenHash).not.toBe(token)

    await requestMagicLink({
      storage,
      strategy,
      email: "ava@acme.com",
      requesterHash: "requester-hash-value",
      now: at("2026-05-16T10:01:00.000Z"),
    })
    expect(linkFromLatestMessage(messages).searchParams.get("requester")).toBe(
      "requester-hash-value"
    )
  })

  test("peekMagicLink validates without consuming and rejects bad tokens", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["ava@acme.com"],
      sendMagicLink,
    })

    await requestMagicLink({ storage, strategy, email: "ava@acme.com" })
    const link = linkFromLatestMessage(messages)
    const magicLinkId = link.searchParams.get("magicLinkId") ?? ""
    const token = link.searchParams.get("token") ?? ""
    const peek = (peekToken: string, now?: Date) =>
      strategy.peekMagicLink!({
        projectId,
        authStorage: storage,
        magicLinkId,
        token: peekToken,
        now: now ?? at("2026-05-16T10:01:00.000Z"),
      })

    // Valid link peeks the email — repeatedly, without consuming it. Ava has no account yet.
    await expect(peek(token)).resolves.toEqual({ email: "ava@acme.com", firstSignIn: true })
    await expect(peek(token)).resolves.toEqual({ email: "ava@acme.com", firstSignIn: true })
    await expect(peek("wrong-token")).resolves.toBeNull()
    await expect(peek(token, at("2026-05-16T10:16:00.000Z"))).resolves.toBeNull()

    // Completion still works after peeking, and a consumed link peeks null.
    await strategy.completeMagicLinkSignIn({
      projectId,
      authStorage: storage,
      magicLinkId,
      token,
      now: at("2026-05-16T10:02:00.000Z"),
      session: {
        id: "ses_1",
        tokenHash: "session-hash",
        createdAt: at("2026-05-16T10:02:00.000Z"),
        expiresAt: at("2026-05-16T22:02:00.000Z"),
      },
    })
    await expect(peek(token, at("2026-05-16T10:03:00.000Z"))).resolves.toBeNull()
  })

  // To see this fail, treat a pending user in `canRequestMagicLink` as an active one: the link is
  // then sent, though it cannot sign anyone in.
  test("sends a pending user a link only once invited, and asks for a name the project lacks", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({ allowedDomains: ["acme.com"], sendMagicLink })
    const invite = (email: string) =>
      storage.invitations.createOrUpdateActive({
        id: `inv_${email}`,
        projectId,
        email,
        expiresAt: at("2026-05-23T10:00:00.000Z"),
      })
    const peekLatest = () => {
      const link = linkFromLatestMessage(messages)
      return strategy.peekMagicLink?.({
        projectId,
        authStorage: storage,
        magicLinkId: link.searchParams.get("magicLinkId") ?? "",
        token: link.searchParams.get("token") ?? "",
        now: at("2026-05-16T10:01:00.000Z"),
      })
    }
    await storage.users.addPending({ id: "usr_ava", projectId, email: "ava@acme.com" })
    await storage.users.addPending({
      id: "usr_ben",
      projectId,
      email: "ben@acme.com",
      displayName: "Ben Okafor",
    })

    await expect(requestMagicLink({ storage, strategy, email: "ava@acme.com" })).resolves.toEqual({
      status: "skipped",
    })
    expect(messages).toEqual([])

    await invite("ava@acme.com")
    await requestMagicLink({ storage, strategy, email: "ava@acme.com" })
    await expect(peekLatest()).resolves.toEqual({ email: "ava@acme.com", firstSignIn: true })

    await invite("ben@acme.com")
    await requestMagicLink({ storage, strategy, email: "ben@acme.com" })
    await expect(peekLatest()).resolves.toEqual({ email: "ben@acme.com" })
  })

  // To see this fail, drop `newUserDisplayName` from completeMagicLinkSignIn, or have peek always
  // answer `firstSignIn: true`.
  test("names a new member at their first sign-in, and only then", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["ava@acme.com"],
      sendMagicLink,
      rateLimit: false,
    })
    const signIn = async (displayName: string, sessionId: string) => {
      await requestMagicLink({ storage, strategy, email: "ava@acme.com" })
      const link = linkFromLatestMessage(messages)
      const magicLinkId = link.searchParams.get("magicLinkId") ?? ""
      const token = link.searchParams.get("token") ?? ""
      const now = at("2026-05-16T10:05:00.000Z")
      const peeked = await strategy.peekMagicLink?.({
        projectId,
        authStorage: storage,
        magicLinkId,
        token,
        now,
      })
      const result = await strategy.completeMagicLinkSignIn({
        projectId,
        authStorage: storage,
        magicLinkId,
        token,
        session: sessionInput(sessionId),
        displayName,
        now,
      })
      return { peeked, user: result.user }
    }

    const first = await signIn("Ava Lovelace", "ses_1")
    expect(first.peeked).toEqual({ email: "ava@acme.com", firstSignIn: true })
    expect(first.user.displayName).toBe("Ava Lovelace")

    const second = await signIn("Someone Else", "ses_2")
    expect(second.peeked).toEqual({ email: "ava@acme.com" })
    expect(second.user.displayName).toBe("Ava Lovelace")
  })

  test("does not send for unknown, suspended, or disallowed emails", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_suspended",
      projectId,
      email: "suspended@acme.com",
      status: "suspended",
    })

    await requestMagicLink({ storage, strategy, email: "unknown@acme.com" })
    await requestMagicLink({ storage, strategy, email: "suspended@acme.com" })
    await requestMagicLink({ storage, strategy, email: "ava@example.com" })

    expect(messages).toHaveLength(0)
    await expect(
      storage.magicLinks.getActiveByEmail({
        projectId,
        email: "unknown@acme.com",
        now: at("2026-05-16T10:01:00.000Z"),
      })
    ).resolves.toBeNull()
  })

  // A pending invitation is what makes this address eligible for both the delivery and the
  // public request below; no user exists.
  test("reveals invitation links without exposing public sign-in links", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })
    const invitation = await storage.invitations.createOrUpdateActive({
      id: "inv_1",
      projectId,
      email: "invited@acme.com",
      createdAt: at("2026-05-16T09:00:00.000Z"),
      expiresAt: at("2026-05-23T09:00:00.000Z"),
    })

    const delivery = await strategy.deliverInvitation({
      projectId,
      authStorage: storage,
      invitation,
      returnTo: "/dashboard",
      requestOrigin,
      revealLink: true,
      now: at("2026-05-16T10:00:00.000Z"),
    })

    expect(delivery.status).toBe("sent")
    expect(delivery.link?.url).toBe(messages[0]?.url)
    expect(delivery.link?.expiresAt).toEqual(at("2026-05-16T10:15:00.000Z"))

    const publicRequest = await requestMagicLink({
      storage,
      strategy,
      email: "invited@acme.com",
      now: at("2026-05-16T10:01:00.000Z"),
    })
    expect(publicRequest).toEqual({ status: "sent" })
    expect("link" in publicRequest).toBe(false)
  })

  test("allows bootstrap requests even after active users exist", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["founder@acme.com"],
      sendMagicLink,
    })

    await expect(
      requestMagicLink({ storage, strategy, email: "founder@acme.com" })
    ).resolves.toEqual({ status: "sent" })

    // Another user now exists; a listed bootstrap user must still be able to
    // request a magic link (the allowlist is the trust boundary, not "first user only").
    await storage.users.create({
      id: "usr_existing",
      projectId,
      email: "existing@acme.com",
    })
    await expect(
      requestMagicLink({
        storage,
        strategy,
        email: "founder@acme.com",
        now: at("2026-05-16T10:02:00.000Z"),
      })
    ).resolves.toEqual({ status: "sent" })

    expect(messages).toHaveLength(2)
  })

  test("completes bootstrap magic-link sign-in and applies bootstrap groups", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["founder@acme.com"],
      bootstrapGroups: ["security-admins"],
      sendMagicLink,
    })

    await requestMagicLink({ storage, strategy, email: "founder@acme.com" })
    const link = linkFromLatestMessage(messages)

    const result = await strategy.completeMagicLinkSignIn({
      projectId,
      authStorage: storage,
      magicLinkId: link.searchParams.get("magicLinkId") ?? "",
      token: link.searchParams.get("token") ?? "",
      session: sessionInput(),
      now: at("2026-05-16T10:05:00.000Z"),
    })

    expect(result.user.email).toBe("founder@acme.com")
    expect(result.session).toMatchObject({ id: "ses_1", strategyId: "magic-link" })
    expect(result).toMatchObject({ returnTo: "/dashboard" })
    await expect(
      storage.groupMemberships.listForUser({ projectId, userId: result.user.id })
    ).resolves.toMatchObject([{ groupId: "security-admins", source: "manual" }])
  })

  test("reconciles bootstrap groups for an existing user on later sign-in", async () => {
    const storage = new InMemoryAuthStorage()

    const first = createSender()
    const strategyV1 = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["founder@acme.com"],
      bootstrapGroups: ["security-admins"],
      sendMagicLink: first.sendMagicLink,
    })
    await requestMagicLink({ storage, strategy: strategyV1, email: "founder@acme.com" })
    const firstLink = linkFromLatestMessage(first.messages)
    const created = await strategyV1.completeMagicLinkSignIn({
      projectId,
      authStorage: storage,
      magicLinkId: firstLink.searchParams.get("magicLinkId") ?? "",
      token: firstLink.searchParams.get("token") ?? "",
      session: sessionInput("ses_1"),
      now: at("2026-05-16T10:05:00.000Z"),
    })
    await expect(
      storage.groupMemberships.listForUser({ projectId, userId: created.user.id })
    ).resolves.toMatchObject([{ groupId: "security-admins", source: "manual" }])

    // A newly-added bootstrap group must reach the already-existing bootstrap user
    // on their next sign-in, not only at first creation.
    const second = createSender()
    const strategyV2 = magicLink({
      allowedDomains: ["acme.com"],
      bootstrapUsers: ["founder@acme.com"],
      bootstrapGroups: ["security-admins", "billing-admins"],
      sendMagicLink: second.sendMagicLink,
    })
    await requestMagicLink({
      storage,
      strategy: strategyV2,
      email: "founder@acme.com",
      now: at("2026-05-17T10:00:00.000Z"),
    })
    const secondLink = linkFromLatestMessage(second.messages)
    const reSignIn = await strategyV2.completeMagicLinkSignIn({
      projectId,
      authStorage: storage,
      magicLinkId: secondLink.searchParams.get("magicLinkId") ?? "",
      token: secondLink.searchParams.get("token") ?? "",
      session: sessionInput("ses_2"),
      now: at("2026-05-17T10:05:00.000Z"),
    })

    expect(reSignIn.user.id).toBe(created.user.id)
    const groupIds = (
      await storage.groupMemberships.listForUser({ projectId, userId: reSignIn.user.id })
    ).map((membership) => membership.groupId)
    expect(groupIds).toContain("security-admins")
    expect(groupIds).toContain("billing-admins")
  })

  test("invalidates the previous active magic link when requesting a new one", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      rateLimit: false,
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    await requestMagicLink({ storage, strategy, email: "ava@acme.com" })
    const firstId = linkFromLatestMessage(messages).searchParams.get("magicLinkId") ?? ""
    await requestMagicLink({
      storage,
      strategy,
      email: "ava@acme.com",
      now: at("2026-05-16T10:02:00.000Z"),
    })
    const secondId = linkFromLatestMessage(messages).searchParams.get("magicLinkId") ?? ""

    await expect(storage.magicLinks.getById({ projectId, id: firstId })).resolves.toMatchObject({
      revokedAt: at("2026-05-16T10:02:00.000Z"),
    })
    const second = await storage.magicLinks.getById({ projectId, id: secondId })
    expect(second?.revokedAt).toBeUndefined()
  })

  test("rate limits by normalized email", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      rateLimit: { perMinute: 5, perHour: 5 },
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    for (let index = 0; index < 5; index++) {
      await expect(
        requestMagicLink({
          storage,
          strategy,
          email: " AVA@ACME.COM ",
          now: new Date(at("2026-05-16T10:00:00.000Z").getTime() + index * 60_000),
        })
      ).resolves.toEqual({ status: "sent" })
    }

    await expect(
      requestMagicLink({
        storage,
        strategy,
        email: "ava@acme.com",
        now: at("2026-05-16T10:06:00.000Z"),
      })
    ).resolves.toEqual({ status: "rate_limited" })
    expect(messages).toHaveLength(5)
  })

  test("applies default rate limit of 5/minute", async () => {
    const storage = new InMemoryAuthStorage()
    const { messages, sendMagicLink } = createSender()
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    for (let index = 0; index < 5; index++) {
      await expect(
        requestMagicLink({
          storage,
          strategy,
          email: "ava@acme.com",
          now: new Date(at("2026-05-16T10:00:00.000Z").getTime() + index * 5_000),
        })
      ).resolves.toEqual({ status: "sent" })
    }

    await expect(
      requestMagicLink({
        storage,
        strategy,
        email: "ava@acme.com",
        now: at("2026-05-16T10:00:30.000Z"),
      })
    ).resolves.toEqual({ status: "rate_limited" })
    expect(messages).toHaveLength(5)
  })

  test("revokes the created magic link if sending fails", async () => {
    const storage = new InMemoryAuthStorage()
    const { sendMagicLink } = createSender({ fail: true })
    const strategy = magicLink({
      allowedDomains: ["acme.com"],
      sendMagicLink,
    })

    await storage.users.create({
      id: "usr_1",
      projectId,
      email: "ava@acme.com",
    })

    await expect(requestMagicLink({ storage, strategy, email: "ava@acme.com" })).rejects.toThrow(
      "send failed"
    )
    await expect(
      storage.magicLinks.getActiveByEmail({
        projectId,
        email: "ava@acme.com",
        now: at("2026-05-16T10:01:00.000Z"),
      })
    ).resolves.toBeNull()
  })
})
