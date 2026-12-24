import { isSixbApiError, type ListBranchesResponse } from "@sixb/client"
import {
  createBranchMutation,
  deleteBranchCopyMutation,
  deleteBranchMutation,
  listBranchesOptions,
  listBranchesQueryKey,
  refreshBranchMutation,
  signIntoBranchMutation,
  startBranchMutation,
  stopBranchMutation,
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
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  CircleStop,
  Clock,
  GitFork,
  Info,
  Laptop,
  Loader2,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react"
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react"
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
  type Tone,
  useFormat,
  useLoadFailure,
} from "../../section-ui"
import { SkeletonBlock } from "../skeletons"
import { type BranchesMessages, useBranchesMessages } from "./messages"

export type Branch = ListBranchesResponse["branches"][number]
export type BranchCopy = Branch["copies"][number]
type Unavailable = NonNullable<ListBranchesResponse["unavailable"]>

/** What a branch's preview is doing, in the words a person reads on its pill. */
export type BranchStatus = keyof BranchesMessages["status"]

/** Where a preview on its way up in its sandbox is: the step it is on. */
export type BranchStep = "copying" | "preparing" | "starting"

const STEPS: readonly BranchStep[] = ["copying", "preparing", "starting"]

/** How long a branch waits for a worker before the page says it is waiting for a free one. */
export const WORKER_WAIT_MS = 60_000

/** How often the list is read while a branch moves, and while none does. */
export const BRANCHES_POLL_MS = { moving: 2_000, settled: 15_000 } as const

/** What setting each setup state asks for, as a line of sixb.config.ts. */
const SETUP_SNIPPETS: Partial<Record<Unavailable["code"], string>> = {
  storage: "storage: new PostgresStorage({ connectionString: process.env.DATABASE_URL }),",
  "lake-storage": "lakeStorage: new DuckLakeStorage({ catalog, dataPath }),",
  source: 'source: { repository: "your-org/your-repo" },',
  sandboxes: "sandboxes: new VercelSandboxFactory({ credentials }),",
  "sandbox-provider": "sandboxes: new VercelSandboxFactory({ credentials }),",
  "sandbox-shares-host": "sandboxes: new VercelSandboxFactory({ credentials }),",
  "preview-domain":
    'source: { repository: "your-org/your-repo", previewDomain: "your-preview.dev" },',
}

const SETUP_GUIDE = "https://docs.sixb.ai/deployment/branches"

/** The command that runs branches next to production. */
const WORKER_COMMAND = "sixb serve worker branches"

/**
 * How long a branch nobody uses stays: the branch worker deletes it then, data and all
 * (`BRANCH_UNUSED_MS` in `@sixb/branch-worker`).
 */
export const BRANCH_UNUSED_MS = 14 * 24 * 60 * 60_000

/** The copy of production the branch's preview runs on, or null when it has no preview. */
export function previewCopy(branch: Branch): BranchCopy | null {
  return branch.copies.find((copy) => copy.holder.kind === "preview") ?? null
}

/**
 * The pill a branch shows: what a person can do with its preview now. `now` is production's time,
 * which the branch's own times were written in: a reader's clock ahead of it would make a branch
 * wait.
 */
export function branchStatus(branch: Branch, now = Date.now()): BranchStatus {
  if (branch.wanted === "deleted") return "deleting"

  // People run the branch on copies of their own: nobody asked for its preview.
  const copy = previewCopy(branch)
  if (!copy) return "none"

  if (copy.data.state === "deleting") return "deleting"
  if (copy.data.state === "failed") return "attention"
  if (copy.data.state === "copying") {
    return copyWaits(copy, now) ? "waiting" : "copying"
  }

  if (branch.state === "failed") return "attention"
  if (branch.wanted === "stopped") return branch.state === "stopped" ? "stopped" : "stopping"
  // Production can't get it from the repository: nothing is on its way until someone acts.
  if (branch.state === "stopped" && branch.remoteError) return "attention"
  if (branch.state === "ready") return "ready"
  return !branch.claimed && waitsLong(branch.openedAt, now) ? "waiting" : "starting"
}

/**
 * No worker has taken it up a minute after it was last asked for. Its workers may be busy with
 * other branches, restarting or not running: the page can't tell which.
 */
function waitsLong(askedAt: string, now: number): boolean {
  return now - Date.parse(askedAt) > WORKER_WAIT_MS
}

/** Whether a copy asked for a while ago is still to be taken up by a worker. */
function copyWaits(copy: BranchCopy, now: number): boolean {
  return copy.data.state === "copying" && !copy.data.startedAt && waitsLong(copy.lastUsedAt, now)
}

/** The step a branch on its way up in its sandbox is on, or null when it isn't on its way. */
export function branchStep(branch: Branch, now = Date.now()): BranchStep | null {
  if (branch.wanted !== "running") return null

  const status = branchStatus(branch, now)
  if (status !== "copying" && status !== "starting" && status !== "waiting") return null
  if (previewCopy(branch)?.data.state === "copying") return "copying"
  if (branch.state === "starting") return "starting"
  return "preparing"
}

/** Whether the list should be read again soon: something on it is changing. */
export function branchesPollInterval(branches: readonly Branch[] | undefined): number {
  const moving = branches?.some((branch) => {
    const status = branchStatus(branch)
    return ON_THE_WAY.has(status) || LEAVING.has(status) || branch.copies.some(copyMoves)
  })
  return moving ? BRANCHES_POLL_MS.moving : BRANCHES_POLL_MS.settled
}

/** Whether a copy is on its way, or on its way out. */
function copyMoves(copy: BranchCopy): boolean {
  return copy.data.state === "copying" || copy.data.state === "deleting"
}

/** What needs attention first, then the branches opened last. */
export function sortBranches(branches: readonly Branch[]): readonly Branch[] {
  return [...branches].sort(
    (left, right) =>
      Number(branchStatus(right) === "attention") - Number(branchStatus(left) === "attention") ||
      Date.parse(right.openedAt) - Date.parse(left.openedAt) ||
      left.name.localeCompare(right.name)
  )
}

/**
 * The remote never had the branch: production's read of the repository found none by its name
 * and failed it. Nothing else fails a branch the remote gave no commit, which a worker waits for.
 */
function neverPushed(branch: Branch): boolean {
  return branch.state === "failed" && branch.wanted === "stopped" && branch.remoteCommit === null
}

/** When a branch nobody uses is deleted, as a sentence: 14 days after it, or a copy, was last used. */
function useExpiry(): (branch: Pick<Branch, "lastSeenAt" | "copies">) => string {
  const messages = useBranchesMessages()
  const format = useFormat()
  return (branch) => {
    const used = [branch.lastSeenAt, ...branch.copies.map((copy) => copy.lastUsedAt)]
    const at = Math.max(...used.map(Date.parse)) + BRANCH_UNUSED_MS
    return at - Date.now() < 60 * 60_000
      ? messages.expiresSoon
      : messages.expires(format.relative(new Date(at).toISOString()))
  }
}

/** Statuses on the way to Ready: one that reaches it says so. */
const ON_THE_WAY: ReadonlySet<BranchStatus> = new Set(["copying", "starting", "waiting"])

/** Statuses on the way out. */
const LEAVING: ReadonlySet<BranchStatus> = new Set(["stopping", "deleting"])

const statusTones: Record<BranchStatus, Tone> = {
  ready: "ok",
  starting: "info",
  waiting: "muted",
  copying: "info",
  stopping: "muted",
  stopped: "muted",
  attention: "warn",
  deleting: "muted",
  none: "muted",
}

/** What a dialog asks about: a branch, or one person's or agent's copy on it. */
type Confirm = {
  readonly kind: "refresh" | "delete" | "delete-copy"
  readonly branch: Branch
  readonly copy: BranchCopy | null
}

/** What asking for `kind` on the branch confirms. */
function confirmOf(kind: "refresh" | "delete", branch: Branch): Confirm {
  return { kind, branch, copy: null }
}

/**
 * Console › Branches: the git branches next to production. Each has a preview, on a copy of
 * production's data: create it, run it in its sandbox and open it in a new tab, signed in through
 * production; refresh, stop or delete it. Under it, the copies people and their agents run the
 * branch on, apart from the preview's.
 */
export function ConsoleBranchesPage() {
  const messages = useBranchesMessages()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  const [creating, setCreating] = useState(false)
  const [opening, setOpening] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState("")
  const highlighted = searchParams.get("branch")

  const branchesQuery = useQuery({
    ...listBranchesOptions(),
    retry: false,
    refetchInterval: (query) => branchesPollInterval(query.state.data?.branches),
  })
  const listed = branchesQuery.data?.branches
  const branches = useMemo(() => listed && sortBranches(listed), [listed])
  const unavailable = branchesQuery.data?.unavailable ?? null
  // Branches still run on a computer without a sandbox: only Start and previews need one.
  const sandboxUnavailable = branchesQuery.data?.sandboxUnavailable ?? null
  // Production's clock, as of its last answer: the one the branches' times were written in.
  const now = branchesQuery.data ? Date.parse(branchesQuery.data.now) : Date.now()
  // Several branches waiting for a worker share one word on it, above the list.
  const waiting = branches?.filter((branch) => branchStatus(branch, now) === "waiting").length ?? 0

  // The banner of a branch's app links here to refresh it: ask once the branch is listed.
  const wantsRefresh = searchParams.get("refresh") === "1"
  useEffect(() => {
    if (!wantsRefresh || !highlighted || !branches) return
    const target = branches.find((branch) => branch.name === highlighted)
    if (target) setConfirm(confirmOf("refresh", target))
    setSearchParams(
      (params) => {
        params.delete("refresh")
        return params
      },
      { replace: true }
    )
  }, [wantsRefresh, highlighted, branches, setSearchParams])

  const expiry = useExpiry()
  const settled = () => queryClient.invalidateQueries({ queryKey: listBranchesQueryKey() })
  const failed = (error: unknown) => notify.error(apiErrorMessage(error, messages.actionFailed))

  const createMutation = useMutation({
    ...createBranchMutation(),
    onSuccess: (branch) => notify.success(messages.created(branch.name)),
    onError: failed,
    onSettled: settled,
  })
  const startMutation = useMutation({
    ...startBranchMutation(),
    onSuccess: (branch) => notify.success(messages.started(branch.name)),
    onError: failed,
    onSettled: settled,
  })
  const refreshMutation = useMutation({
    ...refreshBranchMutation(),
    onSuccess: (branch) => notify.success(messages.refreshed(branch.name)),
    onError: failed,
    onSettled: settled,
  })
  const stopMutation = useMutation({
    ...stopBranchMutation(),
    onSuccess: (branch) => notify.success(`${messages.stopped(branch.name)}. ${expiry(branch)}`),
    onError: failed,
    onSettled: settled,
  })
  const deleteMutation = useMutation({
    ...deleteBranchMutation(),
    onSuccess: (branch) => notify.success(messages.deleted(branch.name)),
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

  // The tab opens on the click, or the browser blocks it; it goes to the branch once production
  // has signed the person in. The branch's page never gets a handle on this one.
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

  // What changes while the page is open is said aloud, and a branch that becomes ready offers to
  // open it. The first read only sets what was there. Read through a ref: the effect follows the
  // list alone.
  const latest = useRef({ messages, openInTab, now })
  latest.current = { messages, openInTab, now }
  const seen = useRef<Map<string, BranchStatus> | null>(null)
  useEffect(() => {
    if (!branches) return
    const statuses = new Map(
      branches.map((branch) => [branch.name, branchStatus(branch, latest.current.now)])
    )
    const before = seen.current
    seen.current = statuses
    if (!before) return

    const { messages: text, openInTab: open } = latest.current
    for (const [name, status] of statuses) {
      const was = before.get(name)
      if (was === undefined || was === status) continue
      setAnnouncement(text.announce(name, text.status[status]))
      if (status === "ready" && ON_THE_WAY.has(was)) {
        notify.success(text.ready(name), { label: text.actions.open, onClick: () => open(name) })
      }
    }
  }, [branches])

  const canStartNew = branchesQuery.isSuccess && unavailable === null
  const newButton = canStartNew ? (
    <Button type="button" size="sm" onClick={() => setCreating(true)}>
      <Plus />
      {messages.newBranch}
    </Button>
  ) : null

  return (
    <SectionPage
      section="console"
      page="branches"
      title={messages.title}
      description={messages.description}
      actions={
        branchesQuery.isPending ? (
          // Where New branch appears, so the header doesn't move when it does.
          <SkeletonBlock className="h-8 w-[7.25rem] rounded-md" />
        ) : branches && branches.length > 0 ? (
          newButton
        ) : undefined
      }
    >
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
      {sandboxUnavailable && !unavailable && branches ? (
        <div className="mb-3">
          <SandboxNeeded unavailable={sandboxUnavailable} />
        </div>
      ) : null}
      {waiting > 1 ? (
        <div className="mb-3">
          <WaitingForWorker count={waiting} />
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
          <PanelEmpty
            icon={GitFork}
            title={messages.empty.title}
            description={messages.empty.description}
            action={newButton}
          />
        ) : (
          branches.map((branch) => (
            <BranchRow
              key={branch.name}
              branch={branch}
              now={now}
              canStart={sandboxUnavailable === null}
              workerHint={waiting === 1}
              highlighted={branch.name === highlighted}
              opening={opening === branch.name}
              onOpen={() => openInTab(branch.name)}
              onStart={() => startMutation.mutate({ body: { name: branch.name } })}
              onCopyAgain={() => createMutation.mutate({ body: { name: branch.name } })}
              onStop={() => stopMutation.mutate({ body: { name: branch.name } })}
              onRefresh={() => setConfirm(confirmOf("refresh", branch))}
              onDelete={() => setConfirm(confirmOf("delete", branch))}
              onDeleteCopy={(copy) => setConfirm({ kind: "delete-copy", branch, copy })}
            />
          ))
        )}
      </Panel>

      <ConfirmDialog
        confirm={confirm}
        onClose={() => setConfirm(null)}
        onConfirm={(target) => {
          const body = { name: target.branch.name }
          if (target.copy) deleteCopyMutation.mutate({ query: { copy: target.copy.name } })
          else if (target.kind === "refresh") refreshMutation.mutate({ body })
          else deleteMutation.mutate({ query: body })
          setConfirm(null)
        }}
      />
      <NewBranchDialog
        open={creating}
        onOpenChange={setCreating}
        canStart={sandboxUnavailable === null}
        pending={createMutation.isPending}
        onSubmit={(name, start) =>
          createMutation.mutate(
            { body: { name } },
            {
              onSuccess: () => {
                setCreating(false)
                if (start) startMutation.mutate({ body: { name } })
              },
            }
          )
        }
      />
    </SectionPage>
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

/**
 * What production lacks to run a branch in a sandbox, above the list: branches still run on a
 * computer, so it says how, with the setting and the guide.
 */
function SandboxNeeded({ unavailable }: { readonly unavailable: Unavailable }) {
  const messages = useBranchesMessages()
  const snippet = SETUP_SNIPPETS[unavailable.code]
  return (
    <Callout icon={Laptop}>
      <span className="block font-medium text-foreground">{messages.sandboxSetup.title}</span>
      <span className="mt-0.5 block">{messages.setup[unavailable.code]}</span>
      {snippet ? (
        <span className="mt-2 flex max-w-full">
          <Snippet value={snippet} />
        </span>
      ) : null}
      <span className="mt-2 block">{messages.sandboxSetup.meanwhile}</span>
      <a
        href={SETUP_GUIDE}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium underline-offset-4 hover:text-foreground hover:underline"
      >
        <BookOpen aria-hidden className="size-3.5" />
        {messages.setup.guide}
      </a>
    </Callout>
  )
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

function BranchRow({
  branch,
  now,
  canStart,
  workerHint,
  highlighted,
  opening,
  onOpen,
  onStart,
  onCopyAgain,
  onStop,
  onRefresh,
  onDelete,
  onDeleteCopy,
}: {
  readonly branch: Branch
  /** Production's time, which the branch's own times are in. */
  readonly now: number
  /** Production can run a branch in a sandbox. */
  readonly canStart: boolean
  /** It is the one branch waiting for a worker: what to check goes under it. */
  readonly workerHint: boolean
  readonly highlighted: boolean
  readonly opening: boolean
  readonly onOpen: () => void
  readonly onStart: () => void
  /** Asks again for a copy that failed. */
  readonly onCopyAgain: () => void
  readonly onStop: () => void
  readonly onRefresh: () => void
  readonly onDelete: () => void
  readonly onDeleteCopy: (copy: BranchCopy) => void
}) {
  const messages = useBranchesMessages()
  const expiry = useExpiry()
  const status = branchStatus(branch, now)
  const step = branchStep(branch, now)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: "center" })
  }, [highlighted])

  const deleting = status === "deleting"
  const onTheWay = ON_THE_WAY.has(status)
  const running = branch.wanted === "running" && !deleting
  const preview = previewCopy(branch)
  const others = branch.copies.filter((copy) => copy !== preview)
  // A branch nobody uses goes 14 days after it was last used.
  const expires = status === "stopped" ? expiry(branch) : null
  const pill = <Pill tone={statusTones[status]}>{messages.status[status]}</Pill>
  // Each status has one thing to do, which the row's button does: Open a ready branch, Start a
  // stopped one or one with no preview yet, Try again a copy or a sandbox that failed.
  const primary =
    status === "ready" ? (
      <Button type="button" size="sm" onClick={onOpen} disabled={opening}>
        {opening ? <Loader2 className="motion-safe:animate-spin" /> : <ArrowUpRight />}
        {messages.actions.open}
      </Button>
    ) : (status === "stopped" || status === "none") && canStart ? (
      <Button type="button" size="sm" variant="outline" onClick={onStart}>
        <Play />
        {messages.actions.start}
      </Button>
    ) : status === "attention" && preview?.data.state === "failed" ? (
      <Button type="button" size="sm" variant="outline" onClick={onCopyAgain}>
        <RefreshCw />
        {messages.actions.retry}
      </Button>
    ) : status === "attention" && branch.wanted !== "running" && canStart ? (
      <Button type="button" size="sm" variant="outline" onClick={onStart}>
        <RefreshCw />
        {messages.actions.retry}
      </Button>
    ) : null

  return (
    <div
      ref={ref}
      data-branch={branch.name}
      className={cn(
        "flex flex-col gap-3 px-4 py-3.5 transition-colors",
        highlighted && "bg-muted/50"
      )}
    >
      {/* A phone puts the button under the facts, so the name keeps the row's width. */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 sm:flex sm:items-center sm:gap-3.5">
        <span className="hidden sm:block">
          <IconTile icon={GitFork} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-x-2 text-sm font-medium">
            <span
              title={branch.name}
              className={cn(
                "min-w-0 font-mono text-[0.8125rem] break-all sm:truncate",
                deleting && "text-muted-foreground"
              )}
            >
              {branch.name}
            </span>
            <span className="hidden sm:inline-flex">{pill}</span>
          </div>
          <BranchMeta branch={branch} pill={<span className="sm:hidden">{pill}</span>} />
        </div>
        {primary ? (
          <div className="col-start-1 row-start-2 mt-2.5 sm:mt-0 sm:shrink-0">{primary}</div>
        ) : null}
        <div className="col-start-2 row-start-1 -mt-1.5 -mr-1.5 sm:m-0 sm:shrink-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="max-sm:size-9"
                aria-label={messages.actions.more(branch.name)}
                disabled={deleting}
              >
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {/* A preview on its way up already takes a copy, or waits for one. */}
              {onTheWay || !preview ? null : (
                <DropdownMenuItem onSelect={onRefresh}>
                  <RefreshCw />
                  {messages.actions.refresh}
                </DropdownMenuItem>
              )}
              {running ? (
                <DropdownMenuItem onSelect={onStop}>
                  <CircleStop />
                  {messages.actions.stop}
                </DropdownMenuItem>
              ) : null}
              {(onTheWay || !preview) && !running ? null : <DropdownMenuSeparator />}
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                <Trash2 />
                {messages.actions.delete}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {step ||
      status === "attention" ||
      (status === "waiting" && workerHint) ||
      expires ||
      branch.notices.length > 0 ? (
        <div className="flex flex-col gap-2 sm:pl-[3.125rem]">
          {step ? <Progress step={step} waiting={status === "waiting"} /> : null}
          {status === "waiting" && workerHint ? <WaitingForWorker count={1} /> : null}
          {status === "attention" ? <NeedsAttention branch={branch} /> : null}
          {branch.notices.map((notice) => (
            <Callout key={notice.code} icon={Info}>
              {messages.notices[notice.code]}
            </Callout>
          ))}
          {expires ? <Callout icon={Clock}>{expires}</Callout> : null}
        </div>
      ) : null}

      {others.length > 0 ? (
        <ul
          aria-label={messages.copies.label}
          className="divide-y divide-border rounded-lg border border-border sm:ml-[3.125rem]"
        >
          {others.map((copy) => (
            <CopyRow
              key={copy.name}
              copy={copy}
              now={now}
              canDelete={!deleting}
              onDelete={() => onDeleteCopy(copy)}
            />
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * A person's or an agent's copy: whose it is, how old its data is, where it runs, and why it could
 * not be made or deleted.
 */
function CopyRow({
  copy,
  now,
  canDelete,
  onDelete,
}: {
  readonly copy: BranchCopy
  readonly now: number
  readonly canDelete: boolean
  readonly onDelete: () => void
}) {
  const messages = useBranchesMessages()
  const name = useCopyName(copy)
  const data = useDataWords(copy)
  const waiting = copyWaits(copy, now)
  const error = "error" in copy.data ? copy.data.error : null
  const Icon = copy.holder.kind === "agent" ? Bot : Laptop

  return (
    <li className="py-1.5 pr-1.5 pl-3 text-[0.8125rem]">
      <div className="flex items-center gap-2.5">
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-x-2">
          <span className="truncate font-medium">{name}</span>
          <span className="truncate text-muted-foreground">
            {waiting ? messages.waitingForWorkerShort : data}
          </span>
        </div>
        {error !== null ? <Pill tone="warn">{messages.status.attention}</Pill> : null}
        {copy.runtime ? (
          <Pill tone="info">
            <span className="max-w-[9rem] truncate sm:max-w-[16rem]">
              {messages.copies.on(copy.runtime.machine)}
            </span>
          </Pill>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="shrink-0 text-muted-foreground max-sm:size-9"
          aria-label={messages.copies.remove(name)}
          disabled={!canDelete || copy.data.state === "deleting"}
          onClick={onDelete}
        >
          <Trash2 />
        </Button>
      </div>
      {error !== null ? (
        <div className="pr-1.5 pb-1 pl-[1.625rem]">
          <ErrorDetails message={error} />
        </div>
      ) : null}
    </li>
  )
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

/** How old a copy's data is, or where it is on its way. Null for no copy. */
function useDataWords(copy: BranchCopy | null): string | null {
  const messages = useBranchesMessages()
  const format = useFormat()

  switch (copy?.data.state) {
    case "copying":
      return messages.copyingData
    case "failed":
      return messages.noData
    case "deleting":
      return messages.status.deleting
    case "ready":
      return Date.now() - Date.parse(copy.data.takenAt) < 60_000
        ? messages.dataJustNow
        : messages.dataFrom(format.relative(copy.data.takenAt))
    default:
      return null
  }
}

/**
 * Data age, who started it, and when it was last opened: the facts that tell branches apart. One
 * line on a wide screen, cut short rather than wrapped, so no separator is left alone at a line's
 * start; one fact a line on a phone, after the status.
 */
function BranchMeta({ branch, pill }: { readonly branch: Branch; readonly pill: ReactNode }) {
  const messages = useBranchesMessages()
  const format = useFormat()
  const startedBy = useStartedBy(branch.createdBy.id)
  const data = useDataWords(previewCopy(branch))
  const lastOpened =
    branch.state === "ready" && branch.wanted === "running"
      ? messages.lastOpened(format.relative(branch.lastSeenAt))
      : null

  return (
    // On a wide screen the facts keep to one line: one that doesn't fit wraps onto a second line
    // the row never shows, whole, rather than cut mid-word. The tooltip still says them all.
    <div
      title={[data, startedBy, lastOpened].filter(Boolean).join(" · ")}
      className="mt-0.5 flex min-w-0 flex-col items-start gap-y-0.5 text-[0.8125rem] text-muted-foreground sm:h-5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-1.5 sm:overflow-hidden sm:whitespace-nowrap"
    >
      {pill}
      {data ? <span className="shrink-0">{data}</span> : null}
      <span className="flex shrink-0 items-center gap-x-1.5">
        {data ? (
          <span className="hidden sm:inline">
            <MetaDot />
          </span>
        ) : null}
        {startedBy}
      </span>
      {lastOpened ? (
        <span className="hidden shrink-0 items-center gap-x-1.5 sm:flex">
          <MetaDot />
          {lastOpened}
        </span>
      ) : null}
    </div>
  )
}

/** "Created by you", or by whoever created the branch, by name when the directory says. */
function useStartedBy(userId: string): string {
  const messages = useBranchesMessages()
  const me = useCurrentUser()
  const person = useUser(userId, { enabled: me?.id !== userId, retry: false }).data
  if (me?.id === userId) return messages.startedByYou
  return messages.startedBy(person?.displayName || person?.email || userId)
}

/** The steps a branch takes on its way up, the current one live, the rest done or waiting. */
function Progress({ step, waiting }: { readonly step: BranchStep; readonly waiting: boolean }) {
  const messages = useBranchesMessages()
  const current = STEPS.indexOf(step)

  return (
    <ol
      aria-label={messages.steps.label}
      className="flex flex-col gap-1 text-[0.8125rem] sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-2"
    >
      {STEPS.map((name, index) => {
        const state = index < current ? "done" : index === current ? "current" : "waiting"
        return (
          <li key={name} className="flex items-center gap-2">
            {index > 0 ? (
              <ChevronRight
                aria-hidden
                className="hidden size-3.5 text-muted-foreground/50 sm:block"
              />
            ) : null}
            <span
              className={cn(
                "flex items-center gap-1.5",
                state === "current" && "font-medium text-foreground",
                state !== "current" && "text-muted-foreground"
              )}
              aria-current={state === "current" ? "step" : undefined}
            >
              {/* Every marker in one box, so the labels line up whatever the marker. */}
              <span aria-hidden className="grid size-3.5 shrink-0 place-items-center">
                {state === "done" ? (
                  <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : state === "current" && waiting ? (
                  <Clock className="size-3.5 text-muted-foreground" />
                ) : state === "current" ? (
                  <Loader2 className="size-3.5 text-sky-600 motion-safe:animate-spin dark:text-sky-400" />
                ) : (
                  <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                )}
              </span>
              {messages.steps[name]}
              <span className="sr-only">({messages.steps[state]})</span>
            </span>
          </li>
        )
      })}
    </ol>
  )
}

/**
 * No worker took the branches up yet: that they start as soon as one is free, and what to check
 * if that lasts. Under the one branch that waits, or once above the list when several do.
 */
function WaitingForWorker({ count }: { readonly count: number }) {
  const messages = useBranchesMessages()
  return (
    <Callout icon={Clock}>
      <span className="block">
        {count > 1 ? messages.waitingForWorkers(count) : messages.waitingForWorker}
      </span>
      <span className="mt-2 inline-flex max-w-full">
        <Snippet value={WORKER_COMMAND} />
      </span>
    </Callout>
  )
}

/**
 * Why a branch isn't running, and who acts: a sentence first, the error itself folded under
 * Details. Production couldn't branch its data or get it from the repository, its code didn't
 * start, or its machine failed.
 */
function NeedsAttention({ branch }: { readonly branch: Branch }) {
  const messages = useBranchesMessages()
  const error = branch.error
  // A runtime that fails to start keeps its branch wanted: the next push reloads it.
  const code = branch.wanted === "running" && branch.state === "failed"
  const file = error?.file
  const data = previewCopy(branch)?.data

  const [title, hint, details] =
    data?.state === "failed"
      ? [messages.copyFailed.title, messages.copyFailed.hint, { message: data.error }]
      : branch.remoteError
        ? [messages.remote.title, messages.remote.hint, { message: branch.remoteError }]
        : neverPushed(branch)
          ? [messages.notPushed.title, messages.notPushed.hint, error && { message: error.message }]
          : code
            ? [
                messages.attention.code,
                file
                  ? withCode(messages.attention.codeHint(file), file)
                  : messages.attention.codeHintNoFile,
                error && {
                  message: error.message,
                  copy: file ? `${file}\n\n${error.message}` : undefined,
                },
              ]
            : [messages.attention.machine, null, error && { message: error.message }]

  return (
    <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3.5 py-2.5">
      <div className="flex items-start gap-2.5">
        <TriangleAlert
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 flex-1">
          <p className="text-[0.8125rem] font-medium text-foreground">{title}</p>
          {hint ? <p className="mt-0.5 text-[0.8125rem] text-muted-foreground">{hint}</p> : null}
          {details ? <ErrorDetails message={details.message} copy={details.copy} /> : null}
        </div>
      </div>
    </div>
  )
}

/** An error as it was written, folded under Details, with a way to copy it. */
function ErrorDetails({
  message,
  copy = message,
}: {
  readonly message: string
  readonly copy?: string
}) {
  const messages = useBranchesMessages().attention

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
          <CopyButton value={copy} />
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

/** A calm line about the branch, such as its data having been reset. */
function Callout({
  icon: Icon,
  children,
}: {
  readonly icon: typeof Info
  readonly children: ReactNode
}) {
  return (
    <div className="flex items-start gap-2.5 rounded-lg bg-muted/60 px-3.5 py-2.5 text-[0.8125rem] text-muted-foreground">
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  )
}

/** The machines a copy, or anyone's copy on a branch, runs on now. */
function runningOn(target: BranchCopy | Branch): string[] {
  const copies = "copies" in target ? target.copies : [target]
  return copies.flatMap((copy) =>
    copy.runtime && copy.holder.kind !== "preview" ? [copy.runtime.machine] : []
  )
}

/** Refresh and Delete ask once, saying what is lost. */
function ConfirmDialog({
  confirm,
  onClose,
  onConfirm,
}: {
  readonly confirm: Confirm | null
  readonly onClose: () => void
  readonly onConfirm: (confirm: Confirm) => void
}) {
  const messages = useBranchesMessages()
  // Kept while the dialog closes, so its text doesn't change under the animation.
  const [shown, setShown] = useState(confirm)
  useEffect(() => {
    if (confirm) setShown(confirm)
  }, [confirm])
  const name = shown?.branch.name ?? ""
  const copy = useCopyName(shown?.copy ?? null)
  const text = shown?.copy
    ? {
        ...messages.removeCopy,
        title: (branch: string) => messages.removeCopy.title(copy, branch),
      }
    : shown?.kind === "delete"
      ? messages.remove
      : messages.refresh
  // Whose run a delete stops, said by the machine: a refresh stops nobody's.
  const machines = shown && shown.kind !== "refresh" ? runningOn(shown.copy ?? shown.branch) : []
  const stops = machines.length > 0 ? messages.copies.stops(machines.join(", ")) : null
  const description = [text.description, stops].filter(Boolean).join(" ")

  return (
    <AlertDialog open={confirm !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            {withCode(text.title(name), name)}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{messages.cancel}</AlertDialogCancel>
          <AlertDialogAction
            variant={shown?.kind === "refresh" ? "default" : "destructive"}
            onClick={() => (shown ? onConfirm(shown) : undefined)}
          >
            {text.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// What git accepts closely enough to catch a typo before production does.
const GIT_BRANCH = /^(?!\/|.*\/$|.*\.\.|.*\/\/)[^\s~^:?*[\\]+$/

/** What is wrong with a branch name, in the words a person fixes it with, or null. */
export function branchNameProblem(name: string): "spaces" | "invalid" | null {
  if (/\s/.test(name)) return "spaces"
  return GIT_BRANCH.test(name) ? null : "invalid"
}

/**
 * Names the git branch, and whether its preview starts once its data is copied: on by default
 * where production can run a sandbox, absent where it can't.
 */
function NewBranchDialog({
  open,
  onOpenChange,
  canStart,
  pending,
  onSubmit,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly canStart: boolean
  readonly pending: boolean
  readonly onSubmit: (name: string, start: boolean) => void
}) {
  const messages = useBranchesMessages()
  const [name, setName] = useState("")
  const [start, setStart] = useState(true)
  const [problem, setProblem] = useState<"spaces" | "invalid" | null>(null)
  const inputId = useId()
  const errorId = useId()
  const startId = useId()

  useEffect(() => {
    if (!open) {
      setName("")
      setStart(true)
      setProblem(null)
    }
  }, [open])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    const found = branchNameProblem(trimmed)
    if (found) {
      setProblem(found)
      return
    }
    onSubmit(trimmed, canStart && start)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{messages.create.title}</DialogTitle>
            <DialogDescription>{messages.create.description}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor={inputId}>{messages.create.label}</Label>
            <Input
              id={inputId}
              value={name}
              autoFocus
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={messages.create.placeholder}
              className="font-mono text-sm"
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? errorId : undefined}
              onChange={(event) => {
                setName(event.target.value)
                setProblem(null)
              }}
            />
            {problem ? (
              <p id={errorId} className="text-xs text-red-600 dark:text-red-400">
                {messages.create[problem]}
              </p>
            ) : null}
          </div>
          {canStart ? (
            <label
              htmlFor={startId}
              className="flex cursor-pointer items-start gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:bg-muted/40"
            >
              <Checkbox
                id={startId}
                checked={start}
                onCheckedChange={(checked) => setStart(checked === true)}
                disabled={pending}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-[0.8125rem] font-medium">{messages.create.start}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {messages.create.startHint}
                </span>
              </span>
            </label>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {messages.cancel}
            </Button>
            <Button type="submit" disabled={pending || name.trim() === ""}>
              {pending ? <Loader2 className="motion-safe:animate-spin" /> : null}
              {messages.create.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
