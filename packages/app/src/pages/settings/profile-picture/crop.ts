/** A picture's own size, in its pixels. */
export interface PictureSize {
  readonly width: number
  readonly height: number
}

/** The square of a picture someone keeps: its center, in the picture's pixels, and how close it is. */
export interface PictureCrop {
  readonly x: number
  readonly y: number
  /** 1 keeps the largest square the picture holds; 2, a square half as wide. */
  readonly zoom: number
}

/** A place in the square, from 0 to 1 across and down. */
export interface CropPoint {
  readonly x: number
  readonly y: number
}

export const MAX_ZOOM = 4

const CENTER: CropPoint = { x: 0.5, y: 0.5 }

/** The largest square of the picture, at its middle: what most people save as it is. */
export function centeredCrop(size: PictureSize): PictureCrop {
  return { x: size.width / 2, y: size.height / 2, zoom: 1 }
}

/** The side of the square, in the picture's pixels. */
export function cropSide(size: PictureSize, crop: Pick<PictureCrop, "zoom">): number {
  return Math.min(size.width, size.height) / crop.zoom
}

/** Slides the picture under the square by a share of the square's side, as a drag does. */
export function movePicture(
  size: PictureSize,
  crop: PictureCrop,
  by: { readonly x: number; readonly y: number }
): PictureCrop {
  const side = cropSide(size, crop)
  return withinPicture(size, { ...crop, x: crop.x - by.x * side, y: crop.y - by.y * side })
}

/** Zooms to `zoom`, with what is at `anchor` staying there: the pointer, or between two fingers. */
export function zoomPicture(
  size: PictureSize,
  crop: PictureCrop,
  zoom: number,
  anchor: CropPoint = CENTER
): PictureCrop {
  const next = Math.min(MAX_ZOOM, Math.max(1, zoom))
  const shrinks = cropSide(size, crop) - cropSide(size, { zoom: next })
  return withinPicture(size, {
    x: crop.x + (anchor.x - 0.5) * shrinks,
    y: crop.y + (anchor.y - 0.5) * shrinks,
    zoom: next,
  })
}

/** The slider's 0 to 100 for a zoom. Each step scales by as much, so it moves evenly to the eye. */
export function zoomToSlider(zoom: number): number {
  return (Math.log(zoom) / Math.log(MAX_ZOOM)) * 100
}

export function sliderToZoom(value: number): number {
  return MAX_ZOOM ** (value / 100)
}

// The square never leaves the picture, so it never keeps an empty edge.
function withinPicture(size: PictureSize, crop: PictureCrop): PictureCrop {
  const half = cropSide(size, crop) / 2
  return {
    x: clamp(crop.x, half, size.width - half),
    y: clamp(crop.y, half, size.height - half),
    zoom: crop.zoom,
  }
}

function clamp(value: number, least: number, most: number): number {
  return Math.min(most, Math.max(least, value))
}
