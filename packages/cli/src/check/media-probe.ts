/** Why a video or an image cannot be seen at an instant. */
export type MediaHidden = "display" | "visibility" | "opacity" | "size" | "outside"

/** A `<video>` or an `<img>` of a scene playing at an instant, as the page computes it then. */
export interface MediaSight {
  readonly scene: string
  /** Its place among the scene's media the probe looks at: the same element at every instant. */
  readonly index: number
  readonly tag: "video" | "img"
  /** Its `src`, as the scene names it. */
  readonly file: string
  /** When it plays, in seconds from its scene's start, as its `data-start` and `data-duration` say. */
  readonly start: number
  readonly duration?: number
  /** Why it cannot be seen; absent when it can. */
  readonly hidden?: MediaHidden
  /**
   * What frames it, such as a phone or a card, when its parent paints a ground or a border: its
   * place among the scene's boxes, and why it cannot be seen, absent when it can.
   */
  readonly box?: { readonly index: number; readonly hidden?: MediaHidden }
}

/**
 * Looks at the `<video>` and `<img>` elements of the scenes playing, the first few of each scene,
 * in a video's page sought to an instant, and says why each cannot be seen, if it cannot: none of
 * it shows, its opacity times its parents' is zero, or it has no size or lies outside the frame.
 * Run in the page as its own source, `(${mediaProbe})(["demo"])`, so it names nothing outside
 * itself. One that starts after another clip, rather than at a time, is left out: when it plays
 * is not known here.
 */
export function mediaProbe(scenes: readonly string[]): MediaSight[] {
  /** The most media of a scene it looks at: footage, then pictures. */
  const MOST = 6
  /** Under this opacity, its own times its parents', it cannot be seen. */
  const MIN_OPACITY = 0.01
  /** The most of the picture's area a box that frames media covers: a phone, a card, a window. */
  const MAX_INSET = 0.8

  const root = document.querySelector("[data-composition-id]")
  if (!root) return []
  const frame = root.getBoundingClientRect()

  /** Why an element cannot be seen at this instant, if it cannot. */
  const unseen = (element: Element): MediaHidden | undefined => {
    let opacity = 1
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      if (style.display === "none") return "display"
      opacity *= Number(style.opacity)
    }

    const box = element.getBoundingClientRect()
    const outside =
      box.right <= frame.left ||
      box.left >= frame.right ||
      box.bottom <= frame.top ||
      box.top >= frame.bottom
    return getComputedStyle(element).visibility !== "visible"
      ? "visibility"
      : opacity < MIN_OPACITY
        ? "opacity"
        : box.width < 1 || box.height < 1
          ? "size"
          : outside
            ? "outside"
            : undefined
  }

  /** Whether an element is a frame within the picture: under `MAX_INSET` of its area. */
  const inset = (element: Element): boolean => {
    const { width, height } = element.getBoundingClientRect()
    return width * height < MAX_INSET * frame.width * frame.height
  }

  /** Whether an element paints something of its own: a ground, a picture or a border. */
  const paints = (style: CSSStyleDeclaration): boolean => {
    // `rgba(0, 0, 0, 0)` as Chrome computes a clear one, or `/ 0)` in the newer notations.
    const clear = /^transparent$|^rgba\([^)]*,\s*0\)$|\/\s*0\)$/
    return (
      style.backgroundImage !== "none" ||
      !clear.test(style.backgroundColor) ||
      (["Top", "Right", "Bottom", "Left"] as const).some(
        (side) =>
          Number.parseFloat(style[`border${side}Width`]) > 0 &&
          style[`border${side}Style`] !== "none" &&
          !clear.test(style[`border${side}Color`])
      )
    )
  }

  const sights: MediaSight[] = []

  for (const host of Array.from(root.querySelectorAll("[data-composition-src]"))) {
    const scene = host.getAttribute("data-composition-id") ?? ""
    if (!scenes.includes(scene) || host.parentElement?.closest("[data-composition-src]")) continue

    const media = [
      ...Array.from(host.querySelectorAll("video")),
      ...Array.from(host.querySelectorAll("img")),
    ].slice(0, MOST)
    // The boxes that frame the scene's media, each by its place: the same box at every instant.
    const boxes = new Map<Element, number>()

    media.forEach((element, index) => {
      // When it plays: while it and each clip it is in play, each timed from its composition's
      // start, which a nested one takes from where it plays in its own.
      const clips: Element[] = []
      for (let node: Element | null = element; node && node !== host; node = node.parentElement) {
        clips.unshift(node)
      }
      let offset = 0
      let start = 0
      let end = Number.POSITIVE_INFINITY
      for (const clip of clips) {
        const at = clip.getAttribute("data-start")
        if (at === null) continue
        const from = offset + Number(at)
        if (!Number.isFinite(from)) return

        const length = Number(clip.getAttribute("data-duration") ?? Number.NaN)
        start = Math.max(start, from)
        if (Number.isFinite(length)) end = Math.min(end, from + length)
        if (clip.hasAttribute("data-composition-id")) offset = from
      }
      if (end <= start) return

      const hidden = unseen(element)

      // What frames it, such as a phone or a card: its parent, when that paints a ground or a
      // border of its own within the picture. On screen while nothing it frames shows, it is an
      // empty box. A scene's own ground is not one: a title over it before the footage comes in,
      // or nothing on it at all, is the video's choice.
      const parent = element.parentElement
      let box: MediaSight["box"]
      if (parent && parent !== host && inset(parent) && paints(getComputedStyle(parent))) {
        const place = boxes.get(parent) ?? boxes.size
        boxes.set(parent, place)
        const away = unseen(parent)
        box = { index: place, ...(away ? { hidden: away } : {}) }
      }

      const src =
        element.getAttribute("src") ?? element.querySelector("source")?.getAttribute("src") ?? ""
      sights.push({
        scene,
        index,
        tag: element instanceof HTMLVideoElement ? "video" : "img",
        file: src.startsWith("data:") ? "(inline)" : src.replace(/[?#].*$/, ""),
        start,
        ...(Number.isFinite(end) ? { duration: end - start } : {}),
        ...(hidden ? { hidden } : {}),
        ...(box ? { box } : {}),
      })
    })
  }
  return sights
}
