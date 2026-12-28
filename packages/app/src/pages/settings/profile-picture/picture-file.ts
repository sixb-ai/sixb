import { cropSide, type PictureCrop, type PictureSize } from "./crop"

/** A picture the browser read, ready to show and to cut. */
export interface LoadedPicture {
  readonly url: string
  readonly image: HTMLImageElement
  readonly size: PictureSize
}

/** The side a picture is sent at, the most the server keeps. */
const SENT_SIZE = 512

/**
 * Reads a picture in any format this browser shows, upright as its camera meant it. Rejects when
 * the browser cannot show it. The caller revokes `url` once done with it.
 */
export function loadPicture(file: Blob): Promise<LoadedPicture> {
  const url = URL.createObjectURL(file)
  const image = new Image()

  return new Promise((resolve, reject) => {
    const fail = () => {
      URL.revokeObjectURL(url)
      reject(new Error("[SixbApp] This browser cannot show the picture."))
    }

    image.onerror = fail
    image.onload = () => {
      const size = { width: image.naturalWidth, height: image.naturalHeight }
      // A drawing without a size of its own has nothing to cut.
      if (size.width > 0 && size.height > 0) resolve({ url, image, size })
      else fail()
    }
    image.src = url
  })
}

/** The square `crop` keeps, as its own small picture. */
export async function cutPicture(
  { image, size }: Pick<LoadedPicture, "image" | "size">,
  crop: PictureCrop
): Promise<Blob> {
  const side = cropSide(size, crop)
  const sent = Math.max(1, Math.min(SENT_SIZE, Math.round(side)))

  const canvas = document.createElement("canvas")
  canvas.width = sent
  canvas.height = sent
  const context = canvas.getContext("2d")
  if (!context) throw new Error("[SixbApp] This browser cannot cut the picture.")

  // A logo with a clear background stays readable in the dark theme.
  context.fillStyle = "#fff"
  context.fillRect(0, 0, sent, sent)
  context.imageSmoothingQuality = "high"
  context.drawImage(image, crop.x - side / 2, crop.y - side / 2, side, side, 0, 0, sent, sent)

  // Safari cannot write WebP and gives a PNG instead, which the server reads as well.
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", 0.92)
  )
  if (!blob) throw new Error("[SixbApp] This browser cannot cut the picture.")
  return blob
}

/** Loads a picture into the browser's cache, so it shows at once where it appears next. */
export function preloadPicture(url: string): Promise<void> {
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve()
    image.onerror = () => resolve()
    image.src = url
  })
}
