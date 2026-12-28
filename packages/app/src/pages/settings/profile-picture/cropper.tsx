import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  Slider,
} from "@sixb/ui/components"
import { useIsMobile } from "@sixb/ui/hooks"
import { Loader2, ZoomIn, ZoomOut } from "lucide-react"
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react"
import { FormError } from "../controls"
import { useSettingsMessages } from "../messages"
import {
  centeredCrop,
  cropSide,
  movePicture,
  type PictureCrop,
  sliderToZoom,
  zoomPicture,
  zoomToSlider,
} from "./crop"
import type { LoadedPicture } from "./picture-file"

export interface PictureCropperProps {
  readonly picture: LoadedPicture
  readonly open: boolean
  readonly saving: boolean
  /** Why the last save did not go through. The crop stays, to try again. */
  readonly failure: string | null
  readonly onSave: (crop: PictureCrop) => void
  readonly onChooseAnother: () => void
  readonly onClose: () => void
  /** Runs once it closed, to give focus back to what opened it. */
  readonly onClosed: () => void
}

/** Positions a picture in the circle it will show in: a dialog, or a sheet on a phone. */
export function PictureCropper({ open, saving, onClose, onClosed, ...body }: PictureCropperProps) {
  const messages = useSettingsMessages().personal.picture
  const mobile = useIsMobile()

  // A save under way finishes: closing would leave it unknown whether the picture changed.
  const onOpenChange = (next: boolean) => {
    if (!next && !saving) onClose()
  }
  const giveFocusBack = (event: Event) => {
    event.preventDefault()
    onClosed()
  }

  // Another picture starts from its own middle.
  const content = <CropperBody key={body.picture.url} {...body} saving={saving} onClose={onClose} />

  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange} dismissible={!saving}>
        <DrawerContent className="max-h-[92dvh]" onCloseAutoFocus={giveFocusBack}>
          <div className="px-4 pt-3 pb-3">
            <DrawerTitle className="text-lg">{messages.title}</DrawerTitle>
            <DrawerDescription className="sr-only">{messages.description}</DrawerDescription>
          </div>
          <div className="min-h-0 overflow-y-auto px-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {content}
          </div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="w-[23rem] gap-4 rounded-2xl p-5"
        onCloseAutoFocus={giveFocusBack}
      >
        <DialogTitle>{messages.title}</DialogTitle>
        <DialogDescription className="sr-only">{messages.description}</DialogDescription>
        {content}
      </DialogContent>
    </Dialog>
  )
}

function CropperBody({
  picture,
  saving,
  failure,
  onSave,
  onChooseAnother,
  onClose,
}: Omit<PictureCropperProps, "open" | "onClosed">) {
  const messages = useSettingsMessages()
  const [crop, setCrop] = useState(() => centeredCrop(picture.size))

  const zoomBy = (factor: number) =>
    setCrop((current) => zoomPicture(picture.size, current, current.zoom * factor))

  return (
    <div className="flex flex-col gap-4">
      <CropStage picture={picture} crop={crop} disabled={saving} onCrop={setCrop} />

      <div className="flex items-center gap-2">
        <ZoomButton
          label={messages.personal.picture.zoomOut}
          disabled={saving}
          onClick={() => zoomBy(1 / 1.25)}
        >
          <ZoomOut />
        </ZoomButton>
        <Slider
          aria-label={messages.personal.picture.zoom}
          value={[zoomToSlider(crop.zoom)]}
          step={1}
          disabled={saving}
          onValueChange={([value = 0]) =>
            setCrop((current) => zoomPicture(picture.size, current, sliderToZoom(value)))
          }
          // The sheet it is in on a phone would follow the finger too.
          data-vaul-no-drag=""
        />
        <ZoomButton
          label={messages.personal.picture.zoomIn}
          disabled={saving}
          onClick={() => zoomBy(1.25)}
        >
          <ZoomIn />
        </ZoomButton>
      </div>

      {failure ? (
        <div role="alert">
          <FormError>{failure}</FormError>
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 mr-auto text-muted-foreground"
          disabled={saving}
          onClick={onChooseAnother}
        >
          {messages.personal.picture.chooseAnother}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>
          {messages.common.cancel}
        </Button>
        {/* The middle of the picture often does as it is: Enter saves it. */}
        <Button type="button" size="sm" autoFocus disabled={saving} onClick={() => onSave(crop)}>
          {saving ? <Loader2 className="animate-spin" /> : null}
          {messages.personal.picture.save}
        </Button>
      </div>
    </div>
  )
}

function ZoomButton({
  label,
  disabled,
  onClick,
  children,
}: {
  readonly label: string
  readonly disabled: boolean
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="shrink-0 text-muted-foreground"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

/** Share of the square an arrow key moves the picture by, and with Shift held. */
const KEY_STEP = 0.02
const KEY_STRIDE = 0.1

/**
 * The picture under its circle. One finger or the mouse moves it, two fingers or the wheel zoom
 * where they are, and so do the arrow, plus and minus keys.
 */
function CropStage({
  picture,
  crop,
  disabled,
  onCrop,
}: {
  readonly picture: LoadedPicture
  readonly crop: PictureCrop
  readonly disabled: boolean
  readonly onCrop: (update: (crop: PictureCrop) => PictureCrop) => void
}) {
  const messages = useSettingsMessages().personal.picture
  const stage = useRef<HTMLDivElement>(null)
  const circle = useRef<HTMLDivElement>(null)
  // Where each finger, or the mouse, last was.
  const pointers = useRef(new Map<number, Pointer>())
  const { size } = picture

  // React listens to the wheel passively, which could not keep the page from scrolling.
  useEffect(() => {
    const element = stage.current
    if (!element || disabled) return

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const box = circle.current?.getBoundingClientRect()
      if (!box) return

      // A trackpad pinch arrives as a wheel with Ctrl held, in much smaller steps.
      const pixels =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 16 : event.deltaY
      const factor = Math.exp(-pixels * (event.ctrlKey ? 0.01 : 0.002))
      const anchor = {
        x: (event.clientX - box.left) / box.width,
        y: (event.clientY - box.top) / box.height,
      }
      onCrop((current) => zoomPicture(size, current, current.zoom * factor, anchor))
    }

    element.addEventListener("wheel", onWheel, { passive: false })
    return () => element.removeEventListener("wheel", onWheel)
  }, [disabled, onCrop, size])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const box = circle.current?.getBoundingClientRect()
    if (disabled || !box || !pointers.current.has(event.pointerId)) return

    const before = gripOf([...pointers.current.values()])
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const after = gripOf([...pointers.current.values()])

    const by = { x: (after.x - before.x) / box.width, y: (after.y - before.y) / box.height }
    const anchor = { x: (after.x - box.left) / box.width, y: (after.y - box.top) / box.height }
    const factor = before.spread > 0 ? after.spread / before.spread : 1
    onCrop((current) => {
      const moved = movePicture(size, current, by)
      return zoomPicture(size, moved, moved.zoom * factor, anchor)
    })
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.metaKey || event.ctrlKey || event.altKey) return
    const change = keyChange(event.key, event.shiftKey ? KEY_STRIDE : KEY_STEP)
    if (!change) return

    event.preventDefault()
    onCrop((current) =>
      change.zoom === undefined
        ? movePicture(size, current, change)
        : zoomPicture(size, current, current.zoom * change.zoom)
    )
  }

  const side = cropSide(size, crop)
  const percent = (pixels: number) => `${(pixels / side) * 100}%`

  return (
    <div
      ref={stage}
      // Its keys are its own, as in a map: they move the picture rather than the page.
      role="application"
      aria-label={messages.stage}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
      data-vaul-no-drag=""
      className="relative mx-auto aspect-square w-full max-w-80 cursor-grab touch-none overflow-hidden rounded-xl bg-neutral-900 outline-none select-none focus-visible:ring-[3px] focus-visible:ring-ring/50 active:cursor-grabbing"
    >
      <div ref={circle} className="absolute inset-0">
        <img
          src={picture.url}
          alt=""
          draggable={false}
          className="absolute max-w-none bg-white"
          style={{
            left: percent(side / 2 - crop.x),
            top: percent(side / 2 - crop.y),
            width: percent(size.width),
            height: percent(size.height),
          }}
        />
        <div className="absolute inset-0 rounded-full shadow-[0_0_0_999px_rgb(0_0_0/0.55)] ring-1 ring-white/80" />
      </div>
    </div>
  )
}

interface Pointer {
  readonly x: number
  readonly y: number
}

/** The middle of the fingers on the picture, and how far apart they are. */
function gripOf(pointers: readonly Pointer[]): Pointer & { readonly spread: number } {
  const [first, second] = pointers
  if (!first) return { x: 0, y: 0, spread: 0 }
  if (!second) return { ...first, spread: 0 }

  return {
    x: (first.x + second.x) / 2,
    y: (first.y + second.y) / 2,
    spread: Math.hypot(first.x - second.x, first.y - second.y),
  }
}

/** What a key does: moves the picture its way, or zooms. */
function keyChange(
  key: string,
  step: number
): { readonly x: number; readonly y: number; readonly zoom?: number } | null {
  switch (key) {
    case "ArrowLeft":
      return { x: -step, y: 0 }
    case "ArrowRight":
      return { x: step, y: 0 }
    case "ArrowUp":
      return { x: 0, y: -step }
    case "ArrowDown":
      return { x: 0, y: step }
    case "+":
    case "=":
      return { x: 0, y: 0, zoom: 1.1 }
    case "-":
      return { x: 0, y: 0, zoom: 1 / 1.1 }
    default:
      return null
  }
}
