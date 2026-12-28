import type { GetAuthProfileResponse } from "@sixb/client"
import { updateAuthProfileMutation, uploadAuthProfileAvatarMutation } from "@sixb/client/hooks"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useMutation } from "@tanstack/react-query"
import { Camera, ImageUp, Loader2, Trash2 } from "lucide-react"
import { type DragEvent, type ReactNode, type Ref, useEffect, useRef, useState } from "react"
import type { CurrentUser } from "../../../session"
import { notify } from "../../section-page"
import { apiErrorMessage } from "../../section-ui"
import { PersonAvatar } from "../controls"
import { useSettingsMessages } from "../messages"
import { useShowOwnProfile } from "../own-profile"
import type { PictureCrop } from "./crop"
import { PictureCropper } from "./cropper"
import { cutPicture, type LoadedPicture, loadPicture, preloadPicture } from "./picture-file"

/**
 * The top of your profile: your picture, then `children`. Where the picture is yours to change, a
 * click on it or a picture dropped anywhere on the row changes it.
 */
export function ProfileRow({
  user,
  editable,
  children,
}: {
  readonly user: CurrentUser
  /** False when your identity provider sets the picture, and until that is known. */
  readonly editable: boolean
  readonly children: ReactNode
}) {
  const messages = useSettingsMessages().personal.picture
  const fileInput = useRef<HTMLInputElement>(null)
  const pictureButton = useRef<HTMLButtonElement>(null)
  const cropping = usePictureToCrop()
  const { save, remove } = usePictureChanges(user)
  const drop = usePictureDrop(editable, cropping.choose)
  const busy = cropping.loading || remove.isPending

  // A busy button cannot hold the focus. It takes it back, unless you moved on.
  const wasBusy = useRef(false)
  useEffect(() => {
    if (wasBusy.current && !busy && !cropping.open && document.activeElement === document.body) {
      pictureButton.current?.focus()
    }
    wasBusy.current = busy
  }, [busy, cropping.open])

  const chooseFile = () => fileInput.current?.click()

  return (
    <div className="relative flex items-center gap-4 px-5 py-5" {...drop.handlers}>
      {editable ? (
        <>
          <PictureButton
            ref={pictureButton}
            user={user}
            busy={busy}
            onChoose={chooseFile}
            onRemove={() => remove.mutate()}
          />
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            aria-label={messages.file}
            tabIndex={-1}
            hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              // Emptied, so choosing the same file again is a change too.
              event.currentTarget.value = ""
              if (file) cropping.choose(file)
            }}
          />
        </>
      ) : (
        <PersonAvatar
          name={user.displayName}
          email={user.email}
          avatarUrl={user.avatarUrl}
          size="xl"
        />
      )}

      {children}

      {drop.over ? (
        <div className="pointer-events-none absolute inset-1.5 z-10 flex animate-in items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary/40 bg-card/90 text-sm font-medium backdrop-blur-xs duration-150 fade-in-0">
          <ImageUp aria-hidden className="size-4" />
          {messages.drop}
        </div>
      ) : null}

      {cropping.picture ? (
        <PictureCropper
          picture={cropping.picture}
          open={cropping.open}
          saving={save.isPending}
          failure={save.isError ? apiErrorMessage(save.error, messages.saveFailed) : null}
          onSave={(crop) => {
            const { picture } = cropping
            if (picture) save.mutate({ picture, crop }, { onSuccess: cropping.close })
          }}
          onChooseAnother={() => {
            save.reset()
            chooseFile()
          }}
          onClose={() => {
            save.reset()
            cropping.close()
          }}
          onClosed={() => pictureButton.current?.focus()}
        />
      ) : null}
    </div>
  )
}

/** Your picture as a button: it opens your files, or once you have a picture, what to do with it. */
function PictureButton({
  user,
  busy,
  onChoose,
  onRemove,
  ref,
}: {
  readonly user: CurrentUser
  readonly busy: boolean
  readonly onChoose: () => void
  readonly onRemove: () => void
  readonly ref: Ref<HTMLButtonElement>
}) {
  const messages = useSettingsMessages().personal.picture
  const hasPicture = user.avatarUrl !== undefined
  const label = hasPicture ? messages.change : messages.add

  const button = (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      aria-busy={busy}
      title={label}
      disabled={busy}
      onClick={hasPicture ? undefined : onChoose}
      className="group relative shrink-0 cursor-pointer rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-default"
    >
      <PersonAvatar
        name={user.displayName}
        email={user.email}
        avatarUrl={user.avatarUrl}
        size="xl"
      />
      <span className="absolute inset-0 rounded-full bg-black/0 transition-colors group-hover:bg-black/15 group-data-[state=open]:bg-black/15" />
      <span
        className={cn(
          "absolute -right-0.5 -bottom-0.5 flex size-6 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors",
          "group-hover:text-foreground group-data-[state=open]:text-foreground"
        )}
      >
        {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Camera className="size-3.5" />}
      </span>
    </button>
  )

  if (!hasPicture) return button

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52">
        <DropdownMenuItem onSelect={onChoose}>
          <ImageUp />
          {messages.upload}
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={onRemove}>
          <Trash2 />
          {messages.remove}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The picture someone chose and is positioning. */
function usePictureToCrop() {
  const messages = useSettingsMessages().personal.picture
  // Kept once closed, so it still shows while its dialog leaves.
  const [picture, setPicture] = useState<LoadedPicture | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const lastChoice = useRef(0)

  useEffect(() => {
    if (!picture) return
    return () => URL.revokeObjectURL(picture.url)
  }, [picture])

  const choose = async (file: File) => {
    const choice = ++lastChoice.current
    setLoading(true)
    try {
      const loaded = await loadPicture(file)
      // A picture chosen since then is the one they want.
      if (choice !== lastChoice.current) {
        URL.revokeObjectURL(loaded.url)
        return
      }
      setPicture(loaded)
      setOpen(true)
    } catch {
      if (choice === lastChoice.current) notify.error(messages.unreadable)
    } finally {
      if (choice === lastChoice.current) setLoading(false)
    }
  }

  return {
    picture,
    open,
    loading,
    choose: (file: File) => void choose(file),
    close: () => setOpen(false),
  }
}

// By default a change made offline waits for the network, and its dialog with it. Failing instead
// says so, and leaves the crop there to try again.
const FAIL_OFFLINE = { networkMode: "always" } as const

function usePictureChanges(user: CurrentUser) {
  const messages = useSettingsMessages().personal.picture
  const showOwnProfile = useShowOwnProfile()
  const upload = useMutation({ ...uploadAuthProfileAvatarMutation(), ...FAIL_OFFLINE })
  const update = useMutation({ ...updateAuthProfileMutation(), ...FAIL_OFFLINE })

  const showProfile = async (saved: GetAuthProfileResponse) => {
    // In the browser's cache before anything shows it, so no initials flash in its place.
    if (saved.profile.avatarUrl) await preloadPicture(saved.profile.avatarUrl)
    await showOwnProfile(saved)
  }

  const save = useMutation({
    ...FAIL_OFFLINE,
    mutationFn: async (input: { readonly picture: LoadedPicture; readonly crop: PictureCrop }) => {
      const body = await cutPicture(input.picture, input.crop)
      await showProfile(await upload.mutateAsync({ body }))
    },
    onSuccess: () => notify.success(messages.saved),
  })

  const restore = useMutation({
    ...FAIL_OFFLINE,
    mutationFn: async (body: Blob) => showProfile(await upload.mutateAsync({ body })),
    onError: (error) => notify.error(apiErrorMessage(error, messages.saveFailed)),
  })

  const remove = useMutation({
    ...FAIL_OFFLINE,
    mutationFn: async () => {
      // Its URL stops working once it is removed, so what brings it back is read first.
      const removed = user.avatarUrl ? await readPicture(user.avatarUrl) : null
      await showProfile(await update.mutateAsync({ body: { avatarUrl: null } }))
      return removed
    },
    onSuccess: (removed) => {
      if (!removed) return notify.success(messages.removed)
      notify.undoable(messages.removed, {
        label: messages.undo,
        onUndo: () => restore.mutate(removed),
      })
    },
    onError: (error) => notify.error(apiErrorMessage(error, messages.removeFailed)),
  })

  return { save, remove }
}

/** The picture at a URL, or `null` when its site does not let this page read it. */
async function readPicture(url: string): Promise<Blob | null> {
  try {
    const response = await fetch(url)
    return response.ok ? await response.blob() : null
  } catch {
    return null
  }
}

/** Takes a file dropped on an element, and says when one is held over it. */
function usePictureDrop(enabled: boolean, onDrop: (file: File) => void) {
  const [over, setOver] = useState(false)
  if (!enabled) return { over: false, handlers: {} }

  const holdsFile = (event: DragEvent) => event.dataTransfer.types.includes("Files")
  return {
    over,
    handlers: {
      onDragOver: (event: DragEvent) => {
        if (!holdsFile(event)) return
        // Without this, the browser would open the file in place of the app.
        event.preventDefault()
        event.dataTransfer.dropEffect = "copy"
        setOver(true)
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        // Moving onto something inside the element leaves nothing.
        const next = event.relatedTarget
        if (next instanceof Node && event.currentTarget.contains(next)) return
        setOver(false)
      },
      onDrop: (event: DragEvent) => {
        if (!holdsFile(event)) return
        event.preventDefault()
        setOver(false)
        const file = event.dataTransfer.files[0]
        if (file) onDrop(file)
      },
    },
  }
}
