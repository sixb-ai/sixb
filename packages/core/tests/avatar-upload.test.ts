import { describe, expect, test } from "bun:test"
import { type AuthStrategy, SixbHost, userRef } from "../src"
import {
  type AuthenticatedUserRequestSession,
  createSessionCredential,
  type ProfileField,
} from "../src/auth"
import { setApiPublicOrigin } from "../src/runtime/public-origin"
import { createTestSixb } from "../src/testing"
import { AVATAR_ROUTE_PREFIX } from "../src/users/avatar"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const origin = "https://api.acme.com"

// A 24-bit BMP of one color, the simplest picture to write by hand.
function bitmap(width: number, height: number): Uint8Array {
  const rowBytes = Math.ceil((width * 3) / 4) * 4
  const bytes = Buffer.alloc(54 + rowBytes * height, 0x80)
  bytes.fill(0, 0, 54)
  bytes.write("BM")
  bytes.writeUInt32LE(bytes.length, 2)
  bytes.writeUInt32LE(54, 10)
  bytes.writeUInt32LE(40, 14)
  bytes.writeInt32LE(width, 18)
  bytes.writeInt32LE(height, 22)
  bytes.writeUInt16LE(1, 26)
  bytes.writeUInt16LE(24, 28)
  return bytes
}

function png(width: number, height: number): Promise<Uint8Array> {
  return new Bun.Image(bitmap(width, height)).png().bytes()
}

const WHERE_IT_WAS_TAKEN = "48.8584N 2.2945E"

// A photo as a phone takes one: lying on its side, with an EXIF block that says how to turn it
// upright and, here as its description, where it was taken.
async function phonePhoto(): Promise<Uint8Array> {
  const photo = await new Bun.Image(bitmap(1200, 800)).jpeg().bytes()
  const description = Buffer.from(`${WHERE_IT_WAS_TAKEN}\0`)

  const tiff = Buffer.alloc(38)
  tiff.write("MM\0*", 0, "latin1")
  tiff.writeUInt32BE(8, 4)
  tiff.writeUInt16BE(2, 8)
  // ImageDescription, an ASCII string right after this directory.
  tiff.writeUInt16BE(0x010e, 10)
  tiff.writeUInt16BE(2, 12)
  tiff.writeUInt32BE(description.length, 14)
  tiff.writeUInt32BE(38, 18)
  // Orientation: turn it a quarter to the right.
  tiff.writeUInt16BE(0x0112, 22)
  tiff.writeUInt16BE(3, 24)
  tiff.writeUInt32BE(1, 26)
  tiff.writeUInt16BE(6, 30)

  const exif = Buffer.concat([Buffer.from("Exif\0\0"), tiff, description])
  const marker = Buffer.from([0xff, 0xe1, 0, 0])
  marker.writeUInt16BE(exif.length + 2, 2)
  return Buffer.concat([photo.subarray(0, 2), marker, exif, photo.subarray(2)])
}

// Ava, signed in, whose identity provider manages `managedFields`.
async function createProject(managedFields: readonly ProfileField[] = []) {
  const deps = createTestRuntimeDeps()
  const host = new SixbHost({
    ontology: [] as const,
    ...deps,
    auth: {
      id: "okta",
      kind: "dev",
      providerProfileFields: () => managedFields,
    } satisfies AuthStrategy,
  })
  setApiPublicOrigin(host, origin)

  const { users, identities, sessions } = deps.storage.auth
  await users.create({ id: "usr_ava", projectId: host.id, email: "ava@acme.com" })
  await identities.upsert({
    projectId: host.id,
    strategyId: "okta",
    subject: "ava",
    userId: "usr_ava",
    claims: {},
  })
  const credential = createSessionCredential("ses_ava")
  await sessions.create({
    id: credential.sessionId,
    projectId: host.id,
    userId: "usr_ava",
    strategyId: "okta",
    tokenHash: credential.tokenHash,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  })

  const session = await host.auth.getSession(
    new Request("http://localhost/", {
      headers: { cookie: `sixb_session_app=${credential.cookieValue}` },
    }),
    { credentialSource: "any" }
  )
  if (!session.authenticated || !("user" in session)) throw new Error("Ava is not signed in.")
  const ava: AuthenticatedUserRequestSession = session

  /** The bytes a picture's URL serves, or null when it serves none. */
  const served = async (url: string | undefined) => {
    const [userId = "", file = ""] = new URL(url ?? "").pathname
      .slice(AVATAR_ROUTE_PREFIX.length)
      .split("/")
    const fileRef = await host.auth.getUploadedAvatar(decodeURIComponent(userId), file)
    if (!fileRef) return null
    return new Uint8Array(
      await new Response(await deps.blobStorage.open(fileRef.blobId)).arrayBuffer()
    )
  }

  return { ...deps, host, ava, served }
}

describe("an uploaded picture", () => {
  // To see this fail, store the bytes as they were sent in `normalizeAvatarPicture`.
  test("is kept upright, small, and without what the photo says of its place", async () => {
    const { host, ava, served } = await createProject()
    const photo = await phonePhoto()
    expect(Buffer.from(photo).includes(WHERE_IT_WAS_TAKEN)).toBe(true)

    const { profile } = await host.auth.uploadAvatar(ava, photo)

    const kept = (await served(profile.avatarUrl)) ?? new Uint8Array()
    expect(await new Bun.Image(kept).metadata()).toEqual({
      width: 341,
      height: 512,
      format: "webp",
    })
    expect(Buffer.from(kept).includes(WHERE_IT_WAS_TAKEN)).toBe(false)
  })

  test("is refused when it cannot be read as a picture", async () => {
    const { host, ava, storage } = await createProject()
    // A header alone claims its size: nothing that large is ever decoded.
    const huge = bitmap(1, 1)
    new DataView(huge.buffer, huge.byteOffset).setInt32(18, 6000, true)
    new DataView(huge.buffer, huge.byteOffset).setInt32(22, 6000, true)

    for (const [picture, message] of [
      [new Uint8Array(), "Send the picture"],
      [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "not a picture"],
      [(await png(400, 400)).subarray(0, 60), "damaged"],
      [huge, "at most 25 megapixels"],
      [new Uint8Array(5 * 1024 * 1024 + 1), "at most 5 MB"],
    ] as const) {
      const refusal = await host.auth.uploadAvatar(ava, picture).catch((error) => error)
      expect(refusal).toMatchObject({
        code: "invalid_auth_input",
        message: expect.stringContaining(message),
      })
    }

    const user = await storage.auth.users.getById({ projectId: host.id, id: "usr_ava" })
    expect(user?.avatarUrl).toBeUndefined()
  })

  // To see this fail, store the picture in `uploadAvatar` before `requireOwnFields`.
  test("is refused, and not stored, when the identity provider manages the picture", async () => {
    const { host, ava, blobStorage } = await createProject(["avatarUrl"])
    const stored: unknown[] = []
    const put = blobStorage.put.bind(blobStorage)
    blobStorage.put = (input) => {
      stored.push(input)
      return put(input)
    }

    const refusal = await host.auth.uploadAvatar(ava, await png(8, 8)).catch((error) => error)

    expect(refusal).toMatchObject({ code: "authorization_denied" })
    expect(stored).toEqual([])
  })

  // To see this fail, drop the comparison with the stored path from `getUploadedAvatar`.
  test("stops being served once it is replaced or removed", async () => {
    const { host, ava, served } = await createProject()

    const first = await host.auth.uploadAvatar(ava, await png(8, 8))
    const second = await host.auth.uploadAvatar(ava, await png(16, 16))
    expect(await served(first.profile.avatarUrl)).toBeNull()
    expect(await served(second.profile.avatarUrl)).not.toBeNull()

    await host.auth.updateProfile(ava, { avatarUrl: null })
    expect(await served(second.profile.avatarUrl)).toBeNull()
  })

  // The route is public: any other file of the project must stay out of its reach.
  test("is the only file its route reaches", async () => {
    const { host, ava, blobStorage, storage, served } = await createProject()
    const { profile } = await host.auth.uploadAvatar(ava, await png(8, 8))
    await storage.auth.users.create({ id: "usr_ben", projectId: host.id, email: "ben@acme.com" })
    const secret = await blobStorage.put({ body: Buffer.from("salaries") })
    const secretFile = `${secret.digest.slice("sha256:".length)}.webp`

    expect(await served(`${origin}${AVATAR_ROUTE_PREFIX}usr_ava/${secretFile}`)).toBeNull()
    expect(await served(profile.avatarUrl?.replace("usr_ava", "usr_ben"))).toBeNull()

    // Nor can someone point their own profile at it: only an upload stores such a path.
    const path = `${AVATAR_ROUTE_PREFIX}usr_ava/${secretFile}`
    await host.auth.updateProfile(ava, { avatarUrl: path }).catch(() => {})
    await host.auth.updateProfile(ava, { avatarUrl: `${origin}${path}` })
    expect(await served(`${origin}${path}`)).toBeNull()
  })

  // To see this fail, drop `withoutShownAvatar` from `updateProfile`.
  test("stays when a form sends back the URL it was given", async () => {
    const { host, ava, served } = await createProject()
    const { profile } = await host.auth.uploadAvatar(ava, await png(8, 8))

    const saved = await host.auth.updateProfile(ava, {
      displayName: "Ava Lovelace",
      avatarUrl: profile.avatarUrl,
    })

    expect(saved.profile).toEqual({ ...profile, displayName: "Ava Lovelace" })
    expect(await served(saved.profile.avatarUrl)).not.toBeNull()
  })

  test("is read under the current public origin, in the directory and in events", async () => {
    const { host, ava } = await createProject()
    const { profile } = await host.auth.uploadAvatar(ava, await png(8, 8))
    const { avatarUrl = "" } = profile
    expect(avatarUrl).toStartWith(`${origin}${AVATAR_ROUTE_PREFIX}usr_ava/`)

    const events = await host.events.read({ topics: ["users"] })
    expect(events.map((event) => event.payload)).toEqual([
      {
        user: profile,
        changes: { avatarUrl: { operation: "created", after: avatarUrl } },
        requestedBy: { type: "user", id: "usr_ava" },
      },
    ])

    setApiPublicOrigin(host, "https://api.acme.dev")
    const moved = await createTestSixb(host).users.get(userRef("usr_ava"))
    expect(moved?.avatarUrl).toBe(avatarUrl.replace(origin, "https://api.acme.dev"))
  })
})
