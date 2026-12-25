import { isSixbApiError, type ListBranchesResponse } from "@sixb/client"
import {
  deleteBranchCopyMutation,
  deleteBranchMutation,
  listBranchesOptions,
  listBranchesQueryKey,
  signIntoBranchMutation,
  useUser,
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
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowUpRight,
  BookOpen,
  Bot,
  ChevronRight,
  Clock,
  GitFork,
  Globe,
  Laptop,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { useCurrentUser } from "../../../session"
import { notify, SectionPage } from "../../section-page"
import {
  apiErrorMessage,
  CopyButton,
  IconTile,
  MetaDot,
  Panel,
  PanelEmpty,
  PanelSkeleton,
  Pill,
  Snippet,
  useFormat,
  useLoadFailure,
  useNumbers,
} from "../../section-ui"
import { SkeletonBlock } from "../skeletons"
import { useBranchesMessages } from "./messages"

export type Branch = ListBranchesResponse["branches"][number]
export type BranchCopy = Branch["copies"][number]
type Unavailable = NonNullable<ListBranchesResponse["unavailable"]>

/** How long a copy waits for a worker before the page says it is waiting for a free one. */
export const WORKER_WAIT_MS = 60_000

/** How often the list is read while a copy moves, and while none does. */
export const BRANCHES_POLL_MS = { moving: 2_000, settled: 15_000 } as const

/** What setting each setup state asks for, as a line of sixb.config.ts. */
const SETUP_SNIPPETS: Partial<Record<Unavailable["code"], string>> = {
  storage: "storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),",
  "lake-storage": "lakeStorage: new DuckLakeStorage({ catalog, dataPath }),",
}

const SETUP_GUIDE = "https://docs.sixb.ai/deployment/branches"

/** The command that runs a branch worker next to production. */
const WORKER_COMMAND = "sixb serve worker branches"

const DAY_MS = 24 * 60 * 60_000

/** How long a copy nobody runs stays (`COPY_UNUSED_MS` in `@sixb/branch-worker`). */
export const COPY_UNUSED_MS = {
  preview: 7 * DAY_MS,
  person: 7 * DAY_MS,
  agent: 2 * DAY_MS,
} as const

/** How long before a copy is deleted its row says so. */
export const EXPIRY_NOTICE_MS = DAY_MS

/**
 * Whether a copy asked for a while ago is still to be taken up by a worker. Its workers may be busy
 * with other copies, restarting or not running: the page can't tell which. `now` is production's
 * time, which the copy's own times were written in: a reader's clock ahead of it would make it wait.
 */
export function copyWaits(copy: BranchCopy, now: number): boolean {
  return (
    copy.data.state === "copying" &&
    !copy.data.startedAt &&
    now - Date.parse(copy.lastUsedAt) > WORKER_WAIT_MS
  )
}

/**
 * When a copy nobody runs is deleted, or null while that isn't close. A deployed preview's stays
 * for as long as it is deployed.
 */
export function copyExpiry(branch: Branch, copy: BranchCopy, now: number): number | null {
  const inUse = copy.runtime !== null || (copy.holder.kind === "preview" && branch.deployment)
  if (inUse || copyMoves(copy)) return null

  const at = Date.parse(copy.lastUsedAt) + COPY_UNUSED_MS[copy.holder.kind]
  return at - now < EXPIRY_NOTICE_MS ? at : null
}

/** Whether a copy is on its way, or on its way out. */
function copyMoves(copy: BranchCopy): boolean {
  return copy.data.state === "copying" || copy.data.state === "deleting"
}

/** A branch goes with the last of its copies. */
function isLeaving(branch: Branch): boolean {
  return branch.copies.every((copy) => copy.data.state === "deleting")
}

/** How long before the list is read again: soon while something on it is changing. */
export function branchesPollInterval(branches: readonly Branch[] | undefined): number {
  const moving = branches?.some((branch) => isLeaving(branch) || branch.copies.some(copyMoves))
  return moving ? BRANCHES_POLL_MS.moving : BRANCHES_POLL_MS.settled
}

/** The branch someone last took a copy on first. The order holds while people run them. */
export function sortBranches(branches: readonly Branch[]): readonly Branch[] {
  const newest = (branch: Branch) =>
    Math.max(0, ...branch.copies.map((copy) => Date.parse(copy.createdAt)))
  return [...branches].sort(
    (left, right) => newest(right) - newest(left) || left.name.localeCompare(right.name)
  )
}

/** The preview's copy first, then everyone else's, as production lists them. */
function sortCopies(copies: readonly BranchCopy[]): readonly BranchCopy[] {
  const isPreview = (copy: BranchCopy) => copy.holder.kind === "preview"
  return [...copies.filter(isPreview), ...copies.filter((copy) => !isPreview(copy))]
}

/** What a dialog asks about: a branch, or one person's or agent's copy on it. */
interface Deletion {
  readonly branch: Branch
  readonly copy: BranchCopy | null
}

/**
 * Console › Branches: the git branches next to production, each with its copies of production's
 * data: its deployed preview's, which opens in a new tab, signed in through production, and the ones
 * people and their agents run it on. Copies are made from a terminal or the project's CI; here they
 * are looked at and deleted.
 */
export function ConsoleBranchesPage() {
  const messages = useBranchesMessages()
  const queryClient = useQueryClient()
  const [searchParams] = useSearchParams()
  const [deletion, setDeletion] = useState<Deletion | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const highlighted = searchParams.get("branch")

  const branchesQuery = useQuery({
    ...listBranchesOptions(),
    retry: false,
    refetchInterval: (query) => branchesPollInterval(query.state.data?.branches),
  })
  const listed = branchesQuery.data?.branches
  const branches = useMemo(() => listed && sortBranches(listed), [listed])
  const unavailable = branchesQuery.data?.unavailable ?? null
  // Production's clock, as of its last answer: the one the copies' times were written in.
  const now = branchesQuery.data ? Date.parse(branchesQuery.data.now) : Date.now()
  const waiting = branches?.some((branch) => branch.copies.some((copy) => copyWaits(copy, now)))

  const settled = () => queryClient.invalidateQueries({ queryKey: listBranchesQueryKey() })
  const failed = (error: unknown) => notify.error(apiErrorMessage(error, messages.actionFailed))

  const deleteMutation = useMutation({
    ...deleteBranchMutation(),
    onSuccess: (_deleted, { query }) => notify.success(messages.deleted(query.name)),
    onError: failed,
    onSettled: settled,
  })
  const deleteCopyMutation = useMutation({
    ...deleteBranchCopyMutation(),
    onSuccess: () => notify.success(messages.copyDeleted),
    onError: failed,
    onSettled: settled,
  })
  const signIn = useMutation({ ...signIntoBranchMutation() })

  // The tab opens on the click, or the browser blocks it; it goes to the preview once production
  // has signed the person in. The preview's page never gets a handle on this one.
  const openInTab = (name: string) => {
    const tab = window.open("", "_blank")
    if (!tab) {
      notify.error(messages.popupBlocked)
      return
    }
    showSigningIn(tab, messages.opening)
    setOpening(name)
    signIn.mutate(
      { body: { name } },
      {
        onSuccess: ({ url }) => {
          tab.opener = null
          tab.location.replace(url)
        },
        onError: (error) => {
          tab.close()
          notify.error(apiErrorMessage(error, messages.openFailed))
        },
        onSettled: () => setOpening(null),
      }
    )
  }

  return (
    <SectionPage
      section="console"
      page="branches"
      title={messages.title}
      description={messages.description}
    >
      {waiting ? (
        <div className="mb-3">
          <WaitingForWorker />
        </div>
      ) : null}
      <Panel>
        {branchesQuery.isPending ? (
          <PanelSkeleton rows={2} trailing={<SkeletonBlock className="h-8 w-16 rounded-md" />} />
        ) : branchesQuery.isError ? (
          <LoadFailed error={branchesQuery.error} onRetry={() => branchesQuery.refetch()} />
        ) : unavailable ? (
          <SetupNeeded unavailable={unavailable} />
        ) : !branches || branches.length === 0 ? (
          <NoBranches />
        ) : (
          branches.map((branch) => (
            <BranchGroup
              key={branch.name}
              branch={branch}
              now={now}
              highlighted={branch.name === highlighted}
              opening={opening === branch.name}
              onOpen={() => openInTab(branch.name)}
              onDelete={(copy) => setDeletion({ branch, copy })}
            />
          ))
        )}
      </Panel>

      <DeleteDialog
        deletion={deletion}
        onClose={() => setDeletion(null)}
        onConfirm={({ branch, copy }) => {
          if (copy) deleteCopyMutation.mutate({ query: { copy: copy.name } })
          else deleteMutation.mutate({ query: { name: branch.name } })
          setDeletion(null)
        }}
      />
    </SectionPage>
  )
}

/** Nobody took a copy yet: the command for each way to. */
function NoBranches() {
  const { empty } = useBranchesMessages()
  return (
    <PanelEmpty
      icon={GitFork}
      title={empty.title}
      description={empty.description}
      action={
        <div className="flex max-w-full flex-col gap-3 text-left">
          <Way label={empty.dev} command="sixb dev --branch" />
          <Way label={empty.preview} command="sixb deploy --preview <branch>" />
        </div>
      }
    />
  )
}

function Way({ label, command }: { readonly label: string; readonly command: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Snippet value={command} />
    </div>
  )
}

/** The list could not be read: what happened, and a way to try again unless access is missing. */
function LoadFailed({ error, onRetry }: { readonly error: unknown; readonly onRetry: () => void }) {
  const messages = useBranchesMessages()
  const denied = isSixbApiError(error) && error.status === 403
  const failure = useLoadFailure(error, {
    denied: messages.denied,
    fallback: messages.checkConnection,
  })
  return (
    <PanelEmpty
      tone="error"
      icon={GitFork}
      title={denied ? failure.title : messages.loadFailed}
      description={failure.description}
      action={
        denied ? undefined : (
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            <RefreshCw />
            {messages.tryAgain}
          </Button>
        )
      }
    />
  )
}

/** A blank tab while production signs the person in: a line of text, never a white flash. */
function showSigningIn(tab: Window, text: string) {
  try {
    tab.document.title = text
    const body = tab.document.body
    body.style.cssText =
      "margin:0;height:100vh;display:grid;place-items:center;font:14px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#71717a;background:#fafafa"
    if (tab.matchMedia?.("(prefers-color-scheme: dark)").matches) {
      body.style.background = "#09090b"
      body.style.color = "#a1a1aa"
    }
    body.textContent = text
  } catch {
    // A browser that keeps the blank tab to itself shows it blank.
  }
}

/** What production lacks to branch its data: one sentence, the setting, and the guide. */
function SetupNeeded({ unavailable }: { readonly unavailable: Unavailable }) {
  const messages = useBranchesMessages()
  const snippet = SETUP_SNIPPETS[unavailable.code]
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      <IconTile icon={GitFork} size="lg" />
      <p className="mt-4 text-sm font-medium">{messages.setup.title}</p>
      <p className="mt-1 max-w-[46ch] text-[0.8125rem] leading-5 text-muted-foreground">
        {messages.setup[unavailable.code]}
      </p>
      {snippet ? (
        <div className="mt-4 max-w-full text-left">
          <Snippet value={snippet} />
        </div>
      ) : null}
      <Button asChild variant="link" size="sm" className="mt-3 text-muted-foreground">
        <a href={SETUP_GUIDE} target="_blank" rel="noopener noreferrer">
          <BookOpen />
          {messages.setup.guide}
        </a>
      </Button>
    </div>
  )
}

/** A branch, and under it a row for each of its copies. */
function BranchGroup({
  branch,
  now,
  highlighted,
  opening,
  onOpen,
  onDelete,
}: {
  readonly branch: Branch
  /** Production's time, which the copies' own times are in. */
  readonly now: number
  readonly highlighted: boolean
  readonly opening: boolean
  readonly onOpen: () => void
  /** Deletes one copy, or the whole branch for null. */
  readonly onDelete: (copy: BranchCopy | null) => void
}) {
  const messages = useBranchesMessages()
  const createdBy = useCreatedBy(branch.createdBy)
  const leaving = isLeaving(branch)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: "center" })
  }, [highlighted])

  return (
    <div
      ref={ref}
      data-branch={branch.name}
      className={cn(
        "flex flex-col gap-3 px-4 py-3.5 transition-colors",
        highlighted && "bg-muted/50"
      )}
    >
      <div className="flex items-center gap-3.5">
        <span className="hidden sm:block">
          <IconTile icon={GitFork} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-x-2">
            <span
              title={branch.name}
              className={cn(
                "min-w-0 font-mono text-[0.8125rem] font-medium break-all sm:truncate",
                leaving && "text-muted-foreground"
              )}
            >
              {branch.name}
            </span>
            {leaving ? <Pill tone="muted">{messages.deleting}</Pill> : null}
          </div>
          <p className="mt-0.5 truncate text-[0.8125rem] text-muted-foreground">{createdBy}</p>
        </div>
        <DeleteButton
          label={messages.deleteBranch(branch.name)}
          disabled={leaving}
          onClick={() => onDelete(null)}
        />
      </div>

      {branch.copies.length > 0 ? (
        <ul
          aria-label={messages.copies.label(branch.name)}
          className="divide-y divide-border rounded-lg border border-border sm:ml-[3.125rem]"
        >
          {sortCopies(branch.copies).map((copy) =>
            copy.holder.kind === "preview" ? (
              <PreviewRow
                key={copy.name}
                branch={branch}
                copy={copy}
                now={now}
                opening={opening}
                onOpen={onOpen}
              />
            ) : (
              <CopyRow
                key={copy.name}
                branch={branch}
                copy={copy}
                now={now}
                onDelete={() => onDelete(copy)}
              />
            )
          )}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * The branch's preview: the commit it runs, how old its data is, and whether a later push is still
 * to be deployed. It goes with the branch, or with `sixb deploy --destroy-preview`, which takes it
 * off its server too.
 */
function PreviewRow({
  branch,
  copy,
  now,
  opening,
  onOpen,
}: {
  readonly branch: Branch
  readonly copy: BranchCopy
  readonly now: number
  readonly opening: boolean
  readonly onOpen: () => void
}) {
  const messages = useBranchesMessages()
  const format = useFormat()
  const { deployment, remoteCommit } = branch

  const deployed = deployment
    ? messages.preview.deployed(
        shortCommit(deployment.commit),
        format.relative(deployment.deployedAt)
      )
    : copyMoves(copy)
      ? null
      : messages.preview.notDeployed
  const notes = [
    // `sixb deploy --preview` said why, and nothing here asks for the copy again.
    copy.data.state === "failed"
      ? withCode(messages.preview.failed(deployCommand(branch.name)), deployCommand(branch.name))
      : null,
    deployment && remoteCommit !== null && remoteCommit !== deployment.commit
      ? messages.preview.behind(shortCommit(remoteCommit))
      : null,
  ]

  return (
    <Row
      icon={Globe}
      name={messages.preview.name}
      branch={branch}
      copy={copy}
      now={now}
      facts={deployed ? [deployed] : []}
      notes={notes}
      action={
        branch.previewUrl ? (
          <Button type="button" size="sm" onClick={onOpen} disabled={opening}>
            {opening ? <Loader2 className="motion-safe:animate-spin" /> : <ArrowUpRight />}
            {messages.open}
          </Button>
        ) : null
      }
    />
  )
}

/** A person's or an agent's copy: whose it is, how old its data is, and where it runs. */
function CopyRow({
  branch,
  copy,
  now,
  onDelete,
}: {
  readonly branch: Branch
  readonly copy: BranchCopy
  readonly now: number
  readonly onDelete: () => void
}) {
  const messages = useBranchesMessages()
  const name = useCopyName(copy)

  return (
    <Row
      icon={copy.holder.kind === "agent" ? Bot : Laptop}
      name={name}
      branch={branch}
      copy={copy}
      now={now}
      facts={[]}
      notes={[]}
      action={
        <DeleteButton
          label={messages.copies.remove(name)}
          disabled={copy.data.state === "deleting"}
          onClick={onDelete}
        />
      }
    />
  )
}

/** One copy: its name and where it runs, its facts under them, then what to know about it. */
function Row({
  icon: Icon,
  name,
  branch,
  copy,
  now,
  facts,
  notes,
  action,
}: {
  readonly icon: typeof Globe
  readonly name: string
  readonly branch: Branch
  readonly copy: BranchCopy
  readonly now: number
  /** Said before its data's age. */
  readonly facts: readonly string[]
  readonly notes: readonly ReactNode[]
  readonly action: ReactNode
}) {
  const messages = useBranchesMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const data = useDataWords(copy)
  const error = "error" in copy.data ? copy.data.error : null
  const expiry = copyExpiry(branch, copy, now)
  const said = [
    ...facts,
    copyWaits(copy, now) ? messages.waitingForWorkerShort : data,
    ...(copy.sizeBytes === null ? [] : [numbers.bytes(copy.sizeBytes)]),
  ]

  const expires =
    expiry === null
      ? null
      : expiry - now < 60 * 60_000
        ? messages.expiresSoon
        : messages.expires(format.relative(new Date(expiry).toISOString()))
  const lines = [...notes, expires].filter((line) => line !== null)

  return (
    <li className="flex items-start gap-2.5 py-2 pr-2 pl-3 text-[0.8125rem]">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 truncate font-medium">{name}</span>
          {error !== null ? <Pill tone="warn">{messages.attention}</Pill> : null}
          {copy.runtime ? (
            <Pill tone="info">
              <span className="max-w-[11rem] truncate sm:max-w-[16rem]">
                {messages.copies.on(copy.runtime.machine)}
              </span>
            </Pill>
          ) : null}
        </div>
        {/* One fact a line on a phone. Elsewhere a line starts with its separator, out of sight. */}
        <div className="mt-0.5 overflow-hidden text-muted-foreground">
          <div className="flex min-w-0 flex-col sm:-ml-3.5 sm:flex-row sm:flex-wrap">
            {said.map((fact) => (
              <span key={fact} className="flex min-w-0">
                <span className="hidden w-3.5 shrink-0 text-center sm:inline">
                  <MetaDot />
                </span>
                <span className="min-w-0">{fact}</span>
              </span>
            ))}
          </div>
        </div>
        {lines.map((line, index) => (
          <p key={index} className="mt-1 text-foreground">
            {line}
          </p>
        ))}
        {error !== null ? <ErrorDetails message={error} /> : null}
      </div>
      <div className="shrink-0">{action}</div>
    </li>
  )
}

function DeleteButton({
  label,
  disabled,
  onClick,
}: {
  readonly label: string
  readonly disabled: boolean
  readonly onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="shrink-0 text-muted-foreground max-sm:size-9"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Trash2 />
    </Button>
  )
}

/** What deploys the branch's preview, from the project. */
function deployCommand(branch: string): string {
  return `sixb deploy --preview ${branch}`
}

function shortCommit(commit: string): string {
  return commit.slice(0, 7)
}

/**
 * Whose copy it is, in words: "your" for the reader, the person's name when the directory says. A
 * person's agent has a copy for each conversation, told apart by the id that ends the copy's name.
 */
function useCopyName(copy: BranchCopy | null): string {
  const { copies: messages } = useBranchesMessages()
  const me = useCurrentUser()
  const userId = copy?.requestedBy.id ?? ""
  const mine = userId !== "" && me?.id === userId
  const person = useUser(userId, { enabled: userId !== "" && !mine, retry: false }).data

  // Reading people's names takes the directory, which managing branches doesn't.
  const name = person?.displayName || person?.email || null
  if (copy?.holder.kind === "agent") {
    const agent = mine ? messages.yourAgent : name ? messages.agentOf(name) : messages.someonesAgent
    return `${agent} (${copy.name.slice(copy.name.lastIndexOf("@") + 1)})`
  }
  if (mine) return messages.yours
  return name ? messages.of(name) : messages.someones
}

/** How old a copy's data is, or where it is on its way. */
function useDataWords(copy: BranchCopy): string {
  const messages = useBranchesMessages()
  const format = useFormat()

  switch (copy.data.state) {
    case "copying":
      return messages.copyingData
    case "failed":
      return messages.noData
    case "deleting":
      return messages.deleting
    case "ready":
      return Date.now() - Date.parse(copy.data.takenAt) < 60_000
        ? messages.dataJustNow
        : messages.dataFrom(format.relative(copy.data.takenAt))
  }
}

/** Who first asked for the branch: you, a person by name, or the project's CI. */
function useCreatedBy({ type, id }: Branch["createdBy"]): string {
  const messages = useBranchesMessages()
  const me = useCurrentUser()
  const isPerson = type === "user"
  const mine = isPerson && me?.id === id
  const person = useUser(id, { enabled: isPerson && !mine, retry: false }).data

  if (!isPerson) return messages.createdByServiceAccount
  if (mine) return messages.createdByYou
  // Reading people's names takes the directory, which managing branches doesn't.
  const name = person?.displayName || person?.email
  return name ? messages.createdBy(name) : messages.createdBySomeone
}

/**
 * Copies no worker took up yet: that they are made as soon as one is free, and what to check if
 * that lasts. Said once, above the list.
 */
function WaitingForWorker() {
  const messages = useBranchesMessages()
  return (
    <div className="flex items-start gap-2.5 rounded-lg bg-muted/60 px-3.5 py-2.5 text-[0.8125rem] text-muted-foreground">
      <Clock aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <p>{messages.waitingForWorker}</p>
        <div className="mt-2 inline-flex max-w-full">
          <Snippet value={WORKER_COMMAND} />
        </div>
      </div>
    </div>
  )
}

/** An error as it was written, folded under Details, with a way to copy it. */
function ErrorDetails({ message }: { readonly message: string }) {
  const messages = useBranchesMessages()

  return (
    <Collapsible>
      <CollapsibleTrigger className="group mt-1.5 flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight
          aria-hidden
          className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
        />
        {messages.details}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="mt-2 max-h-64 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-red-700 dark:text-red-300">
          {message}
        </pre>
        <div className="mt-1.5">
          <CopyButton value={message} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** `text` with `code`, a name it holds, set as code. */
function withCode(text: string, code: string): ReactNode {
  const at = text.indexOf(code)
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <code className="font-mono text-[0.92em] text-foreground">{code}</code>
      {text.slice(at + code.length)}
    </>
  )
}

/** The computers a copy, or anyone's copy on a branch, runs on now. */
function runningOn({ branch, copy }: Deletion): string[] {
  const copies = copy ? [copy] : branch.copies
  return copies.flatMap(({ runtime }) => (runtime ? [runtime.machine] : []))
}

/** Asks once before a branch or a copy goes, saying what is lost and what stops. */
function DeleteDialog({
  deletion,
  onClose,
  onConfirm,
}: {
  readonly deletion: Deletion | null
  readonly onClose: () => void
  readonly onConfirm: (deletion: Deletion) => void
}) {
  const messages = useBranchesMessages()
  // Kept while the dialog closes, so its text doesn't change under the animation.
  const [shown, setShown] = useState(deletion)
  useEffect(() => {
    if (deletion) setShown(deletion)
  }, [deletion])

  const copyName = useCopyName(shown?.copy ?? null)
  const name = shown?.branch.name ?? ""
  const text = shown?.copy ? messages.removeCopy : messages.remove
  const title = shown?.copy
    ? messages.removeCopy.title(copyName, name)
    : messages.remove.title(name)

  const machines = shown ? runningOn(shown) : []
  const description = [
    text.description,
    shown && !shown.copy && shown.branch.deployment ? messages.remove.deployed : null,
    machines.length > 0 ? messages.copies.stops(machines.join(", ")) : null,
  ]

  return (
    <AlertDialog open={deletion !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">{withCode(title, name)}</AlertDialogTitle>
          <AlertDialogDescription>{description.filter(Boolean).join(" ")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => (shown ? onConfirm(shown) : undefined)}
          >
            {text.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
