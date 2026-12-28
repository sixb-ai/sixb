import { describe, expect, test } from "bun:test"
import {
  centeredCrop,
  cropSide,
  MAX_ZOOM,
  movePicture,
  sliderToZoom,
  zoomPicture,
  zoomToSlider,
} from "../src/pages/settings/profile-picture/crop"

const landscape = { width: 3000, height: 2000 }

describe("the square kept of a picture", () => {
  test("starts as the largest one, in the middle", () => {
    const crop = centeredCrop(landscape)

    expect(crop).toEqual({ x: 1500, y: 1000, zoom: 1 })
    expect(cropSide(landscape, crop)).toBe(2000)
  })

  test("follows a drag, and stops at the picture's edges", () => {
    const crop = centeredCrop(landscape)

    // The picture goes left by a tenth of the square, so the square keeps what was to its right.
    expect(movePicture(landscape, crop, { x: -0.1, y: 0 })).toMatchObject({ x: 1700, y: 1000 })
    expect(movePicture(landscape, crop, { x: -9, y: -9 })).toMatchObject({ x: 2000, y: 1000 })
    expect(movePicture(landscape, crop, { x: 9, y: 9 })).toMatchObject({ x: 1000, y: 1000 })
  })

  test("zooms with what is under the pointer staying there", () => {
    const anchor = { x: 0.75, y: 0.5 }
    const before = centeredCrop(landscape)
    const after = zoomPicture(landscape, before, 2, anchor)

    const under = (crop: typeof before) => crop.x + (anchor.x - 0.5) * cropSide(landscape, crop)
    expect(after.zoom).toBe(2)
    expect(under(after)).toBe(under(before))
  })

  test("never zooms past its bounds, nor leaves the picture on the way out", () => {
    const corner = movePicture(landscape, zoomPicture(landscape, centeredCrop(landscape), 99), {
      x: 99,
      y: 99,
    })
    expect(corner).toEqual({ x: 250, y: 250, zoom: MAX_ZOOM })

    expect(zoomPicture(landscape, corner, 0)).toEqual({ x: 1000, y: 1000, zoom: 1 })
  })

  test("reads the same from the slider as it wrote", () => {
    expect(zoomToSlider(1)).toBe(0)
    expect(zoomToSlider(MAX_ZOOM)).toBe(100)
    expect(sliderToZoom(zoomToSlider(2.5))).toBeCloseTo(2.5)
  })
})
