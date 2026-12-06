import {
  createArtifactLink,
  type GetArtifactSharingResponse,
  isSixbApiError,
  revokeArtifactLink,
  shareArtifact,
  unshareArtifact,
} from "@sixb/client"
import {
  getArtifactQueryKey,
  getArtifactSharingOptions,
  getArtifactSharingQueryKey,
  getAuthAccessManagementOptionsOptions,
} from "@sixb/client/hooks"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Spinner,
} from "@sixb/ui/components"
import { useIsMobile } from "@sixb/ui/hooks"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Box, Check, ChevronDown, Copy, Globe, Link2, MessagesSquare, Users, X } from "lucide-react"
import { type ReactNode, type RefObject, useRef, useState } from "react"
import { Link } from "react-router-dom"
import {
  type GroupChoice,
  type ParticipantChoice,
  ParticipantInput,
  participantChoiceKey,
} from "../agent/components/participant-input"
import { threadPath } from "../agent/thread-navigation"
import { objectHref } from "../pages/routes"
import { useCurrentUser } from "../session"
import { useCopyFeedback } from "./copy-feedback"
import { useHolderLabel } from "./holders"
import { useArtifactMessages } from "./messages"
import { PersonAvatar } from "./person-avatar"

type Person = GetArtifactSharingResponse["people"][number]
type ArtifactLink = GetArtifactSharingResponse["links"][number]
type Principal = Person["principal"]
type Role = Person["role"]

/** The groups a member may offer change rarely: their own, as Settings assigns them. */
const GROUPS_STALE_MS = 5 * 60_000

/**
 * Whom an artifact is shared with, from its header, for everyone who reads it: its owner adds
 * people and groups, each as a viewer or an editor; under General access, turns on everyone in the
 * project and a link anyone may view it with; the conversations and objects that also reach it are
 * listed, each opening where it is removed. Anyone else sees the same, without changing it. The
 * page's own link is copied at the bottom. A dialog, or a drawer on a phone.
 */
export function ShareDialog({
  artifactId,
  title,
  manage,
  pageLink,
  open,
  onOpenChange,
}: {
  readonly artifactId: string
  readonly title: string
  /** Whether the reader shares it: its owner. */
  readonly manage: boolean
  /** The artifact page's own link, which opens for whoever it is shared with. */
  readonly pageLink?: (() => string) | undefined
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}) {
  const messages = useArtifactMessages().share
  const mobile = useIsMobile()
  const heading = messages.title(title)

  const body = open ? <SharePanel artifactId={artifactId} manage={manage} /> : null
  const footer = open && pageLink ? <CopyPageLink link={pageLink} /> : null

  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent className="max-h-[85dvh]">
          <div className="px-4 pt-3 pb-1">
            <DrawerTitle className="truncate text-lg">{heading}</DrawerTitle>
            <DrawerDescription className="sr-only">{messages.description}</DrawerDescription>
          </div>
          <div className="min-h-0 overflow-y-auto px-4">{body}</div>
          <div className="shrink-0 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {footer}
          </div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // Held near the top: the dialog grows downward as suggestions open, instead of jumping.
        className="top-[max(4rem,12dvh)] flex max-h-[calc(100dvh-max(4rem,12dvh)-2rem)] w-[min(calc(100vw-2rem),32rem)] max-w-[32rem] translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl p-0"
      >
        <div className="flex h-16 shrink-0 items-center gap-3 px-5">
          <DialogTitle className="min-w-0 truncate text-lg">{heading}</DialogTitle>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={messages.close}
              className="ml-auto shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X />
            </Button>
          </DialogClose>
        </div>
        <DialogDescription className="sr-only">{messages.description}</DialogDescription>
        <div className={cn("min-h-0 flex-1 overflow-y-auto px-5", footer ? "pb-2" : "pb-5")}>
          {body}
        </div>
        {footer ? <div className="shrink-0 px-5 pt-2 pb-5">{footer}</div> : null}
      </DialogContent>
    </Dialog>
  )
}

/** Copies the artifact page's own link, and says so for a moment. */
function CopyPageLink({ link }: { readonly link: () => string }) {
  const messages = useArtifactMessages().share
  const { copied, copy } = useCopyFeedback()

  return (
    <Button
      type="button"
      variant="outline"
      className="rounded-full"
      onClick={() => void copy(link())}
    >
      {copied ? <Check aria-hidden="true" /> : <Link2 aria-hidden="true" />}
      {copied ? messages.linkCopied : messages.copyLink}
    </Button>
  )
}

function SharePanel({
  artifactId,
  manage,
}: {
  readonly artifactId: string
  readonly manage: boolean
}) {
  const messages = useArtifactMessages().share
  const queries = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const sharing = useQuery({ ...getArtifactSharingOptions({ path: { artifactId } }), retry: false })
  const [failure, setFailure] = useState<"refused" | "failed" | null>(null)
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())

  const owner = sharing.data?.owner
  const people = sharing.data?.people ?? []
  const everyone = people.find((person) => person.principal.type === "project")
  const named = people.filter((person) => person.principal.type !== "project")
  const sharedGroups = new Set(
    named.flatMap((person) => (person.principal.type === "group" ? [person.principal.id] : []))
  )

  /** Runs one change, then reads whom it is shared with again, and what the reader may do. */
  const change = async (key: string, run: () => Promise<unknown>): Promise<boolean> => {
    setFailure(null)
    setPending((current) => new Set(current).add(key))
    try {
      await run()
      return true
    } catch (error) {
      console.warn("[SixbApp] Could not change whom the artifact is shared with:", error)
      setFailure(isSixbApiError(error) && error.status === 400 ? "refused" : "failed")
      return false
    } finally {
      setPending((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
      await queries.invalidateQueries({
        queryKey: getArtifactSharingQueryKey({ path: { artifactId } }),
      })
      void queries.invalidateQueries({ queryKey: getArtifactQueryKey({ path: { artifactId } }) })
    }
  }

  const share = (entries: readonly { readonly principal: SharePrincipal; readonly role: Role }[]) =>
    shareArtifact({ path: { artifactId }, body: { entries: [...entries] }, throwOnError: true })

  const links = sharing.data?.links ?? []
  /**
   * Turns the link on with a new address, or off: every link it had stops opening. The new one is
   * made first, so a link that fails to be made leaves the old one opening.
   */
  const setLink = (on: boolean) =>
    change("link", async () => {
      if (on) await createArtifactLink({ path: { artifactId }, throwOnError: true })
      for (const link of links) {
        await revokeArtifactLink({ path: { linkId: link.id }, throwOnError: true })
      }
    })

  const setRole = (principal: Principal, role: Role | null) =>
    change(principalKey(principal), () =>
      role
        ? share([{ principal, role }])
        : unshareArtifact({
            path: { artifactId },
            query:
              principal.type === "project"
                ? { type: "project" }
                : { type: principal.type, id: principal.id },
            throwOnError: true,
          })
    )

  return (
    <div className="flex flex-col">
      {manage ? (
        <AddPeople
          inputRef={inputRef}
          exclude={
            new Set([
              ...(owner?.principal.type === "user" ? [owner.principal.id] : []),
              ...named.flatMap((person) =>
                person.principal.type === "user" ? [person.principal.id] : []
              ),
            ])
          }
          sharedGroups={sharedGroups}
          sharing={pending.has("add")}
          onShare={async (choices, groups, role) => {
            const added = await change("add", () =>
              share([
                ...choices.map((choice) => ({ principal: sharePrincipal(choice), role })),
                ...groups.map(
                  (group) => ({ principal: { type: "group", id: group.id }, role }) as const
                ),
              ])
            )
            if (added) inputRef.current?.focus()
            return added
          }}
        />
      ) : null}

      {failure ? (
        <p role="alert" className="mt-2 px-1 text-xs text-destructive">
          {failure === "refused" ? messages.refused : messages.failed}
        </p>
      ) : null}

      <section className={cn(manage && "mt-5")} aria-label={messages.peopleWithAccess}>
        <SectionHeading>{messages.peopleWithAccess}</SectionHeading>

        {sharing.isPending ? (
          <div className="flex justify-center py-6">
            <Spinner className="size-4" />
          </div>
        ) : sharing.isError ? (
          <p role="alert" className="px-2 py-3 text-xs text-destructive">
            {messages.loadFailed}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {owner ? <OwnerRow owner={owner} /> : null}
            {named.map((person) => (
              <PersonRow
                key={principalKey(person.principal)}
                person={person}
                busy={pending.has(principalKey(person.principal))}
                onRole={manage ? (role) => void setRole(person.principal, role) : undefined}
              />
            ))}
          </ul>
        )}
      </section>

      {sharing.data ? (
        <section
          className="mt-4 border-t border-border/60 pt-4"
          aria-label={messages.generalAccess}
        >
          <SectionHeading>{messages.generalAccess}</SectionHeading>
          <ul className="space-y-0.5">
            <EveryoneRow
              role={everyone?.role ?? null}
              busy={pending.has("project")}
              onRole={manage ? (role) => void setRole({ type: "project" }, role) : undefined}
            />
            {/* An editor sees a link that is on; a viewer is told of none. */}
            {manage || links[0] ? (
              <AnyoneWithLinkRow
                link={links[0] ?? null}
                busy={pending.has("link")}
                onLink={manage ? (on) => void setLink(on) : undefined}
              />
            ) : null}
          </ul>
        </section>
      ) : null}

      {sharing.data ? <AlsoSharedIn sharing={sharing.data} /> : null}
    </div>
  )
}

function SectionHeading({ children }: { readonly children: ReactNode }) {
  return <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">{children}</h3>
}

type SharePrincipal = Principal | { readonly type: "user"; readonly email: string }

function sharePrincipal(choice: ParticipantChoice): SharePrincipal {
  return choice.kind === "user"
    ? { type: "user", id: choice.id }
    : { type: "user", email: choice.email }
}

function principalKey(principal: Principal): string {
  return principal.type === "project" ? "project" : `${principal.type}:${principal.id}`
}

/**
 * Who to add, as a conversation adds people, and the groups the owner belongs to among them, and
 * as what: viewers unless the owner says so.
 */
function AddPeople({
  inputRef,
  exclude,
  sharedGroups,
  sharing,
  onShare,
}: {
  readonly inputRef: RefObject<HTMLInputElement | null>
  readonly exclude: ReadonlySet<string>
  readonly sharedGroups: ReadonlySet<string>
  readonly sharing: boolean
  readonly onShare: (
    choices: readonly ParticipantChoice[],
    groups: readonly GroupChoice[],
    role: Role
  ) => Promise<boolean>
}) {
  const messages = useArtifactMessages().share
  const options = useQuery({
    ...getAuthAccessManagementOptionsOptions(),
    staleTime: GROUPS_STALE_MS,
    retry: false,
  })
  const groups = (options.data?.groups ?? [])
    .filter((group) => !sharedGroups.has(group.id))
    .map((group) => ({ id: group.id, label: group.label ?? group.id }))
  const [staged, setStaged] = useState<readonly ParticipantChoice[]>([])
  const [stagedGroups, setStagedGroups] = useState<readonly GroupChoice[]>([])
  const [role, setRole] = useState<Role>("viewer")
  const ready = staged.length + stagedGroups.length > 0

  const stage = (choice: ParticipantChoice) =>
    setStaged((current) =>
      current.some((entry) => participantChoiceKey(entry) === participantChoiceKey(choice))
        ? current
        : [...current, choice]
    )
  const unstage = (choice: ParticipantChoice) =>
    setStaged((current) =>
      current.filter((entry) => participantChoiceKey(entry) !== participantChoiceKey(choice))
    )

  return (
    <section className="flex flex-col">
      <ParticipantInput
        staged={staged}
        exclude={exclude}
        onAdd={stage}
        onRemove={unstage}
        groups={groups}
        stagedGroups={stagedGroups}
        onAddGroup={(group) => setStagedGroups((current) => [...current, group])}
        onRemoveGroup={(group) =>
          setStagedGroups((current) => current.filter((entry) => entry.id !== group.id))
        }
        disabled={sharing}
        inputRef={inputRef}
      />

      {/* The role and the button open smoothly once someone is picked, and only then. */}
      <div
        inert={!ready}
        aria-hidden={!ready}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          ready ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        )}
      >
        <div className="flex min-h-0 items-center justify-end gap-2 overflow-hidden pt-3">
          <RoleMenu role={role} onRole={(next) => next && setRole(next)} />
          <Button
            type="button"
            className="rounded-full"
            disabled={sharing || !ready}
            onClick={async () => {
              if (await onShare(staged, stagedGroups, role)) {
                setStaged([])
                setStagedGroups([])
              }
            }}
          >
            {sharing ? <Spinner className="size-4" /> : null}
            {sharing ? messages.sharing : messages.share}
          </Button>
        </div>
      </div>
    </section>
  )
}

function OwnerRow({ owner }: { readonly owner: GetArtifactSharingResponse["owner"] }) {
  const messages = useArtifactMessages().share
  const user = useCurrentUser()
  const { principal } = owner
  const mine = user !== null && principal.type === "user" && principal.id === user.id
  const name = mine ? (user.displayName ?? user.email) : (owner.name ?? principal.id)

  return (
    <Row
      icon={<PersonAvatar name={name} size="md" />}
      name={name}
      detail={mine ? `${messages.owner} · ${messages.you}` : messages.owner}
    />
  )
}

function PersonRow({
  person,
  busy,
  onRole,
}: {
  readonly person: Person
  readonly busy: boolean
  /** Changes their role, for the owner; anyone else reads it. */
  readonly onRole?: ((role: Role | null) => void) | undefined
}) {
  const messages = useArtifactMessages().share
  const user = useCurrentUser()
  const { principal } = person
  const id = principal.type === "project" ? "" : principal.id
  const name = person.name ?? id
  const mine = user !== null && principal.type === "user" && principal.id === user.id

  return (
    <Row
      icon={
        principal.type === "group" ? (
          <RowIcon>
            <Users />
          </RowIcon>
        ) : (
          <PersonAvatar name={name} size="md" />
        )
      }
      name={name}
      detail={principal.type === "group" ? messages.group : mine ? messages.you : undefined}
      action={
        onRole ? (
          <RoleMenu role={person.role} busy={busy} removable onRole={onRole} />
        ) : (
          <RoleLabel role={person.role} />
        )
      }
    />
  )
}

function EveryoneRow({
  role,
  busy,
  onRole,
}: {
  readonly role: Role | null
  readonly busy: boolean
  /** Turns it on as a role, or off, for the owner; anyone else reads it. */
  readonly onRole?: ((role: Role | null) => void) | undefined
}) {
  const messages = useArtifactMessages().share

  return (
    <Row
      icon={
        <RowIcon>
          <Globe />
        </RowIcon>
      }
      name={messages.everyone}
      action={
        onRole ? (
          <RoleMenu role={role} busy={busy} none onRole={onRole} />
        ) : (
          <RoleLabel role={role} />
        )
      }
    />
  )
}

/**
 * The link anyone may view the artifact with, at its latest version: on or off, its address to
 * copy while it is on, and a new address in place of one that went where it shouldn't.
 */
function AnyoneWithLinkRow({
  link,
  busy,
  onLink,
}: {
  readonly link: ArtifactLink | null
  readonly busy: boolean
  /** Turns it on or off, for the owner; an editor reads it. */
  readonly onLink?: ((on: boolean) => void) | undefined
}) {
  const messages = useArtifactMessages().share
  const { copied, copy } = useCopyFeedback()
  const url = link?.url ?? null
  const copyLabel = copied ? messages.linkCopied : messages.copyAnyoneLink

  return (
    <Row
      icon={
        <RowIcon>
          <Link2 />
        </RowIcon>
      }
      name={messages.anyoneWithLink}
      detail={url ? url.replace(/^https?:\/\//, "") : undefined}
      action={
        <span className="flex shrink-0 items-center gap-0.5">
          {url ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={copyLabel}
              title={copyLabel}
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void copy(url)}
            >
              {copied ? <Check /> : <Copy />}
            </Button>
          ) : null}
          {onLink ? (
            <LinkMenu on={link !== null} busy={busy} onLink={onLink} />
          ) : (
            <RoleLabel role={link ? "viewer" : null} />
          )}
        </span>
      }
    />
  )
}

/**
 * Whether anyone with the link may view it, and, while they may, a new address for it: asked
 * first, since the address people have stops opening.
 */
function LinkMenu({
  on,
  busy,
  onLink,
}: {
  readonly on: boolean
  readonly busy: boolean
  readonly onLink: (on: boolean) => void
}) {
  const messages = useArtifactMessages().share
  const [resetting, setResetting] = useState(false)
  const options = [
    { on: false, label: messages.noAccess },
    { on: true, label: messages.canView },
  ]

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          disabled={busy}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=open]:bg-muted data-[state=open]:text-foreground"
        >
          {busy ? <Spinner className="size-3.5" /> : null}
          {on ? messages.canView : messages.noAccess}
          <ChevronDown className="size-3" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          {options.map((option) => (
            <DropdownMenuItem
              key={option.label}
              className="gap-2"
              onSelect={() => option.on !== on && onLink(option.on)}
            >
              <Check
                className={cn("size-3.5", option.on === on ? "opacity-100" : "opacity-0")}
                aria-hidden="true"
              />
              {option.label}
            </DropdownMenuItem>
          ))}
          {on ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="gap-2" onSelect={() => setResetting(true)}>
                <span className="size-3.5" aria-hidden="true" />
                {messages.resetLink}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog open={resetting} onOpenChange={setResetting}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{messages.resetTitle}</AlertDialogTitle>
            <AlertDialogDescription>{messages.resetDetail}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
            <AlertDialogAction onClick={() => onLink(true)}>{messages.resetLink}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function Row({
  icon,
  name,
  detail,
  action,
}: {
  readonly icon: ReactNode
  readonly name: string
  readonly detail?: string | undefined
  readonly action?: ReactNode
}) {
  return (
    <li className="flex min-h-12 items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-muted/50">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{name}</span>
        {detail ? (
          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{detail}</span>
        ) : null}
      </span>
      {action}
    </li>
  )
}

function RowIcon({ children }: { readonly children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="grid size-8 shrink-0 place-items-center rounded-full bg-muted-foreground/15 text-foreground/75 [&_svg]:size-4"
    >
      {children}
    </span>
  )
}

/** What one principal may do, for a reader who changes none of it. */
function RoleLabel({ role }: { readonly role: Role | null }) {
  const messages = useArtifactMessages().share
  return (
    <span className="shrink-0 px-2 text-xs font-medium text-muted-foreground">
      {role === "editor"
        ? messages.canEdit
        : role === "viewer"
          ? messages.canView
          : messages.noAccess}
    </span>
  )
}

/**
 * What one principal may do, as a menu: view or edit, and remove them, or for the project, no
 * access.
 */
function RoleMenu({
  role,
  busy = false,
  removable = false,
  none = false,
  onRole,
}: {
  readonly role: Role | null
  readonly busy?: boolean
  readonly removable?: boolean
  /** Offers No access, which stops sharing with them. */
  readonly none?: boolean
  readonly onRole: (role: Role | null) => void
}) {
  const messages = useArtifactMessages().share
  const label = role === "editor" ? messages.canEdit : role === "viewer" ? messages.canView : null
  const options: readonly { readonly role: Role | null; readonly label: string }[] = [
    ...(none ? [{ role: null, label: messages.noAccess }] : []),
    { role: "viewer", label: messages.canView },
    { role: "editor", label: messages.canEdit },
  ]

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        disabled={busy}
        className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=open]:bg-muted data-[state=open]:text-foreground"
      >
        {busy ? <Spinner className="size-3.5" /> : null}
        {label ?? messages.noAccess}
        <ChevronDown className="size-3" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.label}
            className="gap-2"
            onSelect={() => option.role !== role && onRole(option.role)}
          >
            <Check
              className={cn("size-3.5", option.role === role ? "opacity-100" : "opacity-0")}
              aria-hidden="true"
            />
            {option.label}
          </DropdownMenuItem>
        ))}
        {removable ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="gap-2 text-destructive focus:text-destructive"
              onSelect={() => onRole(null)}
            >
              <span className="size-3.5" aria-hidden="true" />
              {messages.remove}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The other ways in, each opening where it is removed: the conversations, then the objects. */
function AlsoSharedIn({ sharing }: { readonly sharing: GetArtifactSharingResponse }) {
  const messages = useArtifactMessages().share
  const label = useHolderLabel()
  const { conversations, holders } = sharing
  if (conversations.length === 0 && holders.holders.length === 0) return null

  return (
    <section className="mt-5" aria-label={messages.alsoSharedIn}>
      <h3 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
        {messages.alsoSharedIn}
      </h3>
      <ul className="space-y-0.5">
        {conversations.map((conversation) => (
          <LinkRow
            key={conversation.threadId}
            to={threadPath(conversation.threadId)}
            icon={<MessagesSquare />}
            name={conversation.title ?? messages.untitled}
            detail={messages.conversation}
          />
        ))}
        {holders.holders.map((holder) => (
          <LinkRow
            key={`${holder.objectTypeId}:${holder.primaryId}:${holder.propertyId}`}
            to={objectHref(holder.objectTypeId, holder.primaryId)}
            icon={<Box />}
            name={label(holder)}
            detail={messages.object}
          />
        ))}
      </ul>
    </section>
  )
}

function LinkRow({
  to,
  icon,
  name,
  detail,
}: {
  readonly to: string
  readonly icon: ReactNode
  readonly name: string
  readonly detail: string
}) {
  return (
    <li>
      <Link
        to={to}
        className="flex min-h-12 items-center gap-3 rounded-xl px-2 py-1.5 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RowIcon>{icon}</RowIcon>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{name}</span>
          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{detail}</span>
        </span>
      </Link>
    </li>
  )
}
