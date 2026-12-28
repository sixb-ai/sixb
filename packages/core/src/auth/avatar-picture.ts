import { AuthRuntimeError } from "./errors"

/** The most a picture may weigh as it is uploaded. */
export const MAX_AVATAR_UPLOAD_BYTES = 5 * 1024 * 1024

/** The longest side a picture is stored at: sharp at the largest size the app shows one. */
const AVATAR_SIZE = 512

// Decoding takes four bytes per pixel, so this bounds one upload to 100 MB of memory. It lets in a
// 24-megapixel photo, what phones and cameras commonly take.
const MAX_AVATAR_PIXELS = 25_000_000

/** Why each picture Bun cannot read is refused, by error code. */
const REFUSALS: ReadonlyMap<string, string> = new Map([
  ["ERR_IMAGE_TOO_MANY_PIXELS", "A picture can have at most 25 megapixels."],
  // This machine has no decoder for it: HEIC and AVIF anywhere but on a developer's Mac.
  [
    "ERR_IMAGE_FORMAT_UNSUPPORTED",
    "This picture's format is not supported. Use JPEG, PNG or WebP.",
  ],
  ["ERR_IMAGE_UNKNOWN_FORMAT", "This file is not a picture. Use JPEG, PNG or WebP."],
  ["ERR_IMAGE_DECODE_FAILED", "This picture is damaged and cannot be read."],
])

/**
 * The picture as it is stored: upright, at most 512 pixels a side, as WebP. It is drawn again
 * rather than kept as sent, so what a photo says besides its image, such as where it was taken,
 * is never stored or served.
 */
export async function normalizeAvatarPicture(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength === 0) throw invalidPicture("Send the picture as the request body.")
  if (bytes.byteLength > MAX_AVATAR_UPLOAD_BYTES) {
    throw invalidPicture(`A picture can be at most ${MAX_AVATAR_UPLOAD_BYTES / 1024 / 1024} MB.`)
  }

  try {
    return await new Bun.Image(bytes, { maxPixels: MAX_AVATAR_PIXELS })
      .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 90 })
      .bytes()
  } catch (error) {
    const refusal = REFUSALS.get(errorCode(error))
    if (refusal === undefined) throw error
    throw invalidPicture(refusal)
  }
}

function invalidPicture(message: string): AuthRuntimeError {
  return new AuthRuntimeError("invalid_auth_input", `[Sixb] ${message}`)
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : ""
}
