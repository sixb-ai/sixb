import { listObjectTypesOptions, searchObjectsOptions, useUploadFile } from "@sixb/client/hooks"
import {
  type AgentContextEntryInput,
  agentContextFingerprint,
  agentContextIdentity,
  type AgentContextInput,
  MAX_AGENT_CONTEXT_ENTRIES,
  MAX_AGENT_CONTEXT_LABEL_LENGTH,
} from "@sixb/core/agents/context"
import type { ModelReasoningLevel } from "@sixb/core/models"
import {
  DictationButton,
  Marker,
  MarkerContent,
  MarkerIcon,
  Spinner,
  Textarea,
} from "@sixb/ui/components"
import { useDebouncedValue, useDictation } from "@sixb/ui/hooks"
import type { SpeechRecognizer } from "@sixb/ui/lib/speech"
import { cn } from "@sixb/ui/lib/utils"
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertTriangle,
  ArrowUp,
  File as FileIcon,
  FileText,
  Image as ImageIcon,
  Square,
  Table2,
  UploadCloud,
  X,
} from "lucide-react"
import {
  type ClipboardEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { type AgentApprovalMode, toggledApprovalMode } from "../approvals"
import type { NewThreadPlace } from "../hooks/use-new-thread-place"
import { useAgentMessages } from "../i18n"
import { type ThreadStateStore, useThreadStateStore } from "../thread-state"
import type { AgentFileRef, AgentMessageDelivery, LanguageModel } from "../types"
import { agentContextLabel } from "../utils/context-display"
import {
  type AgentContextMention,
  findAgentContextMention,
  mentionSpansWords,
  removeAgentContextMention,
} from "../utils/context-mention"
import {
  entriesAfterEdit,
  entriesBesideText,
  inlineMentions,
  inlineSegments,
  mentionAtCaret,
  mentionLabel,
  mentionToken,
} from "../utils/inline-mentions"
import { readRecentContext, rememberContext } from "../utils/recent-context"
import { ComposerAddMenu } from "./composer-add-menu"
import {
  builtInCommands,
  commandQuery,
  type ComposerCommand,
  ComposerCommandList,
  matchCommands,
} from "./composer-commands"
import { ComposerPlace } from "./composer-place"
import { ComposerSettings } from "./composer-settings"
import {
  COMPOSER_CHIP_CLASS_NAME,
  COMPOSER_CHIP_REMOVE_CLASS_NAME,
  COMPOSER_CHIP_THUMB_CLASS_NAME,
  ContextChips,
  INLINE_MENTION_CLASS_NAME,
} from "./context-chips"
import { ContextMeter, type ContextMeterProps } from "./context-meter"
import {
  ContextPicker,
  type ContextPickerResult,
  type ContextPickerType,
  searchTerms,
} from "./context-picker"
import { DictationBar } from "./dictation-bar"

export interface ComposerProps {
  /**
   * `delivery` says where the message goes while a turn runs: into it, behind it, or after stopping
   * it. It is `auto` when nothing runs; passed on as `auto` or left out while a turn runs,
   * `useAgentConversation` sends it where Enter would.
   */
  readonly onSend: (
    text: string,
    attachments: readonly AgentFileRef[],
    context: readonly AgentContextEntryInput[],
    delivery?: AgentMessageDelivery
  ) => void
  readonly disabled?: boolean
  readonly pending?: boolean
  /**
   * A run is in flight: the send button becomes a stop button that calls {@link onStop}, or stays
   * disabled without one, when the reader may not stop someone else's answer. The reader writes
   * the next message meanwhile, and sends it once the run ends.
   */
  readonly running?: boolean
  /** A stop has been requested and we're waiting for the run to end. */
  readonly stopping?: boolean
  /**
   * The running turn is the reader's own, so a message sent into it steers it. Another person's
   * turn takes no steer: the message queues for the reader's own turn instead.
   */
  readonly steerable?: boolean
  readonly onStop?: () => void
  readonly models?: readonly LanguageModel[]
  readonly selectedModel?: LanguageModel
  readonly selectedReasoning?: ModelReasoningLevel
  readonly modelsLoading?: boolean
  readonly modelsError?: boolean
  readonly onSelectModel?: (model: LanguageModel) => void
  readonly onSelectReasoning?: (reasoning: ModelReasoningLevel) => void
  readonly onResetReasoning?: () => void
  /** The model selection follows the project defaults. */
  readonly usingDefaultModel?: boolean
  /** Follow the project defaults again. With tiers, back to Auto, which `selectedModel` unset shows. */
  readonly onResetModelSelection?: () => void
  /** With tiers: a decision model picks each message's model on Auto. */
  readonly modelRouting?: boolean
  readonly placeholder?: string
  /** Optional classes for the composer shell. */
  readonly className?: string
  /** Optional status line shown under the input, e.g. while a run is active. */
  readonly hint?: string
  /** A failed send, kept within the same width constraint as the input. */
  readonly error?: string
  /** Key under which unsent text, attachments, and explicit @ context persist per thread. */
  readonly draftKey?: string
  /**
   * Text to restore into the input, e.g. after a failed send so the user does not lose it.
   * Applied whenever `draftNonce` changes to a non-zero value, so re-sending the same text works.
   */
  readonly draft?: string
  readonly draftAttachments?: readonly AgentFileRef[]
  /** Exact context snapshot to restore after a failed send. */
  readonly draftContext?: readonly AgentContextEntryInput[]
  readonly draftNonce?: number
  /**
   * The `draftKey` the restored draft belongs to. Another conversation's input leaves it alone:
   * it waits in its own conversation's stored draft.
   */
  readonly draftReseedKey?: string
  /**
   * What an artifact hands the conversation, such as the comments the reader asks the Agent to
   * act on, each time `nonce` changes to a non-zero value: its context joins the chips, replacing
   * one of the same identity, and its words follow the reader's own on a line of their own.
   * Nothing is sent.
   */
  readonly insertion?: {
    readonly text: string
    readonly context?: AgentContextInput
    readonly nonce: number
  }
  /** The insertion of that `nonce` joined the input: its holder lets it go. */
  readonly onInserted?: (nonce: number) => void
  /** Ambient context offered for the next turn. Explicit @ selections remain composer-local. */
  readonly ambientContext?: readonly AgentContextInput[]
  /** Scope drag/drop and overlays to an embedded panel instead of the whole viewport. */
  readonly compact?: boolean
  /**
   * What the agent may change without asking in the reader's next turns. With
   * {@link onApprovalModeChange}, the composer shows it as a chip, and Shift+Tab in an empty input
   * cycles through the modes.
   */
  readonly approvalMode?: AgentApprovalMode
  readonly onApprovalModeChange?: (mode: AgentApprovalMode) => void
  /** A turn waits for the reader's approval: the input says how to answer it or move on. */
  readonly awaitingApproval?: boolean
  /**
   * Dictate the message: a microphone records it, and the transcript lands at the end of the
   * input. Omit for no microphone.
   */
  readonly dictation?: SpeechRecognizer
  /**
   * Slash commands of your own, listed after the built-in ones (`/auto`, one per model, `/ask`,
   * `/edits`, `/full`). A command is typed as the whole message and runs with Enter.
   */
  readonly commands?: readonly ComposerCommand[]
  /** How much of its model's limit the conversation uses: a ring beside the model. */
  readonly contextMeter?: ContextMeterProps
  /** Where a new conversation runs, where there's a choice; "waiting" until that's known. */
  readonly newThreadPlace?: NewThreadPlace | "waiting"
  /**
   * The page's own choices for the conversation the next message creates, such as its repository,
   * at the end of the line under the input.
   */
  readonly newThreadControls?: ReactNode
}

type ComposerAttachment =
  | {
      readonly id: string
      readonly status: "uploading"
      readonly fileName: string
      readonly mediaType?: string
      readonly sizeBytes: number
    }
  | {
      readonly id: string
      readonly status: "ready"
      readonly fileRef: AgentFileRef
    }
  | {
      readonly id: string
      readonly status: "error"
      readonly fileName: string
      readonly mediaType?: string
      readonly sizeBytes: number
    }

interface UnlandedAttachment {
  readonly draftKey: string | undefined
  readonly attachment: ComposerAttachment
}

const MAX_HEIGHT_PX = 200
/** The least room the text keeps beside the controls: with less, it takes a row of its own. */
const MIN_TEXT_ROOM_PX = 160
/** What send takes from the row: its `size-10` and the row's `gap-0.5`. */
const SEND_ROOM_PX = 42
/** How long typing pauses before `@` searches: a search per word, not per key. */
const MENTION_SEARCH_DEBOUNCE_MS = 120
const MENTION_RESULT_LIMIT = 20
/** A search typed again, as after Backspace, shows what it found a moment ago. */
const MENTION_SEARCH_FRESH_MS = 30_000
const OBJECT_TYPES_FRESH_MS = 5 * 60_000
const EMPTY_AMBIENT_CONTEXT: readonly AgentContextInput[] = []

/** The width as laid out, to the fraction of a pixel where the text breaks. */
function widthOf(element: Element | null): number {
  return element?.getBoundingClientRect().width ?? 0
}

// The microphone and Cancel: round, quiet until hovered.
const ICON_BUTTON_CLASS_NAME = cn(
  "flex size-10 shrink-0 items-center justify-center rounded-full text-foreground/80 outline-none transition-colors",
  "hover:bg-black/[0.05] focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 dark:hover:bg-white/[0.08]"
)

// Send, stop and Done: the one filled control in the box.
const SEND_BUTTON_CLASS_NAME = cn(
  "sixb-composer-send flex size-10 shrink-0 items-center justify-center rounded-full outline-none transition-colors",
  "bg-foreground text-background hover:bg-foreground/85 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-card",
  "disabled:bg-foreground/25 disabled:text-background dark:disabled:bg-white/20 dark:disabled:text-white/70"
)

export function composerCanFocus({
  disabled,
  pending,
}: Pick<ComposerProps, "disabled" | "pending">): boolean {
  return !disabled && !pending
}

export const Composer = memo(function Composer({
  onSend,
  disabled,
  pending,
  running,
  stopping,
  steerable = true,
  onStop,
  models = [],
  selectedModel,
  selectedReasoning,
  modelsLoading,
  modelsError,
  onSelectModel,
  onSelectReasoning,
  onResetReasoning,
  usingDefaultModel,
  onResetModelSelection,
  modelRouting,
  placeholder,
  className,
  hint,
  error,
  draftKey,
  draft,
  draftAttachments,
  draftContext,
  draftNonce,
  draftReseedKey,
  insertion,
  onInserted,
  ambientContext = EMPTY_AMBIENT_CONTEXT,
  compact = false,
  approvalMode,
  onApprovalModeChange,
  awaitingApproval = false,
  dictation,
  commands: customCommands = [],
  contextMeter,
  newThreadPlace,
  newThreadControls,
}: ComposerProps) {
  const agentMessages = useAgentMessages()
  const messages = agentMessages.composer
  const unnamedContext = agentMessages.context.unnamed
  const queryClient = useQueryClient()
  const threadState = useThreadStateStore(queryClient)
  const [loadedDraftKey, setLoadedDraftKey] = useState(draftKey)
  const [value, setValue] = useState(() => readInitialDraftText(threadState, draftKey))
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() =>
    readInitialDraftAttachments(threadState, draftKey)
  )
  const [contextEntries, setContextEntries] = useState<AgentContextEntryInput[]>(() =>
    readInitialDraftContext(threadState, draftKey, ambientContext)
  )
  const [mention, setMention] = useState<AgentContextMention | null>(null)
  const [dismissedMention, setDismissedMention] = useState<string | null>(null)
  // The object type the `@` picker keeps to, or null for every type.
  const [mentionType, setMentionType] = useState<string | null>(null)
  const [activeContextResult, setActiveContextResult] = useState(0)
  const [activeCommand, setActiveCommand] = useState(0)
  // A command list the reader closed with Escape stays closed for that text.
  const [dismissedCommand, setDismissedCommand] = useState<string | null>(null)
  // The text no longer fits beside the controls: it gets a row of its own.
  const [wraps, setWraps] = useState(false)
  const [draggingFiles, setDraggingFiles] = useState(false)
  // Said once the mode changes from the keyboard, where the chip itself may be out of sight.
  const [modeAnnouncement, setModeAnnouncement] = useState("")
  const rootRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const sizerRef = useRef<HTMLSpanElement>(null)
  const spacerRef = useRef<HTMLSpanElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0)
  const uploadFile = useUploadFile()
  // Each file that has not landed, still uploading or failed, and the conversation it was attached
  // in. A stored draft keeps only landed files: these come back with their conversation, and one
  // landing after the reader left joins that conversation's draft.
  const unlandedRef = useRef(new Map<string, UnlandedAttachment>())
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  // The transcript is appended to the text as it was when dictation started, so the input stays
  // read-only until it lands. Recording ends only when the reader stops it: no restarts. A
  // composer disabled meanwhile, by someone else's turn, only keeps a new dictation from starting.
  const voice = useDictation({
    value,
    onChange: setValue,
    recognizer: dictation,
    disabled: !dictation,
    autoRestart: false,
  })
  const wasDictatingRef = useRef(false)
  const dismissedAmbientRef = useRef(new Set<string>())
  const ambientKey = JSON.stringify(ambientContext.map(agentContextFingerprint))

  const mentionOpen = mention !== null
  const mentionQuery = mention ? searchTerms(mention.query).join(" ") : ""
  // Searched once the typing pauses; the results for the words before stay until the next arrive,
  // so the list never empties between keys.
  const searchedQuery = useDebouncedValue(mentionQuery, MENTION_SEARCH_DEBOUNCE_MS)
  const searching = mentionOpen && (searchedQuery.length > 0 || mentionType !== null)
  const contextSearch = useQuery({
    ...searchObjectsOptions({
      query: {
        ...(searchedQuery ? { q: searchedQuery } : {}),
        ...(mentionType ? { objectTypeId: mentionType } : {}),
        limit: String(MENTION_RESULT_LIMIT),
      },
    }),
    enabled: searching,
    placeholderData: keepPreviousData,
    staleTime: MENTION_SEARCH_FRESH_MS,
  })
  // The types offered to keep to: those a search reads text from.
  const objectTypesQuery = useQuery({
    ...listObjectTypesOptions(),
    enabled: mentionOpen,
    staleTime: OBJECT_TYPES_FRESH_MS,
    retry: false,
  })
  const typeNames = useMemo(
    () => new Map((objectTypesQuery.data ?? []).map((type) => [type.id, type.name])),
    [objectTypesQuery.data]
  )
  const mentionTypes = useMemo(
    (): readonly ContextPickerType[] =>
      (objectTypesQuery.data ?? [])
        .filter((type) => (type.search?.defaultText?.length ?? 0) > 0)
        .map((type) => ({ id: type.id, name: type.name })),
    [objectTypesQuery.data]
  )
  // Objects picked with `@` are written in the text; the chips show the rest.
  const mentions = useMemo(() => inlineMentions(value, contextEntries), [value, contextEntries])
  const chipEntries = useMemo(
    () => entriesBesideText(contextEntries, mentions),
    [contextEntries, mentions]
  )
  // Read once each time the picker opens: what the reader picked in another conversation shows.
  const recentContext = useMemo(() => (mentionOpen ? readRecentContext() : []), [mentionOpen])
  const contextResults = useMemo((): readonly ContextPickerResult[] => {
    if (!mentionOpen) return []
    type ObjectContext = Extract<AgentContextInput, { kind: "object" }>
    const kindOf = (context: ObjectContext) =>
      typeNames.get(context.ref.objectTypeId) ?? context.ref.objectTypeId
    // Only objects can be written in the text, and one written there already is not offered again.
    const written = new Set(mentions.map((mention) => mention.identity))
    const offered = (context: AgentContextInput): context is ObjectContext =>
      context.kind === "object" &&
      !written.has(agentContextIdentity(context)) &&
      (mentionType === null || context.ref.objectTypeId === mentionType)
    const terms = searchTerms(mentionQuery)
    const named = (text: string) => terms.every((term) => text.toLowerCase().includes(term))

    const fromPage = ambientContext.filter(offered).map((context): ContextPickerResult => {
      const label = agentContextLabel(context, unnamedContext)
      return { context, label, title: label, kind: kindOf(context), section: "page" }
    })
    const recent = recentContext
      .filter((entry) => offered(entry.context))
      .map((entry): ContextPickerResult => ({
        ...entry,
        label: agentContextLabel(entry.context, unnamedContext),
        kind: kindOf(entry.context),
        section: "recent",
      }))
    // A picked result keeps the label it was listed with, so its chip and its history entry show
    // what the user chose.
    const found = searching
      ? (contextSearch.data?.items ?? []).map((item): ContextPickerResult => {
          const context = { kind: "object", ref: item.ref, ...contextLabel(item.label) } as const
          return {
            context,
            label: agentContextLabel(context, unnamedContext),
            title: item.title,
            ...(item.detail ? { detail: item.detail } : {}),
            kind: kindOf(context),
          }
        })
      : []

    // Before anything is typed: the page's context and the recent picks, then a type's objects.
    const listed =
      mentionQuery.length === 0
        ? [...fromPage, ...recent, ...found]
        : [
            ...fromPage
              .filter((result) => named(result.label))
              .map(({ section: _section, ...result }) => result),
            ...found,
          ]
    const seen = new Set<string>()
    return listed.filter((result) => {
      const identity = agentContextIdentity(result.context)
      if (seen.has(identity)) return false
      seen.add(identity)
      return offered(result.context)
    })
  }, [
    mentionOpen,
    mentions,
    mentionQuery,
    mentionType,
    searching,
    ambientContext,
    recentContext,
    contextSearch.data?.items,
    typeNames,
    unnamedContext,
  ])
  // The list answers the words in the input, not ones typed before.
  const mentionSettled =
    searchedQuery === mentionQuery && !contextSearch.isFetching && !contextSearch.isPlaceholderData
  const mentionEmpty =
    mentionOpen && mentionQuery.length > 0 && mentionSettled && contextResults.length === 0
  // A query of a few words that names nothing is the sentence going on after an `@`: the picker
  // steps aside and Enter sends it as typed.
  const pickerOpen =
    mentionOpen && !(mentionEmpty && mention !== null && mentionSpansWords(mention))
  const activeContext =
    contextResults.length > 0 ? contextResults[activeContextResult % contextResults.length] : null
  // Enter picks the highlighted result while it still answers what is typed, even before the
  // search for the last keys comes back.
  const canPickActive =
    activeContext !== null &&
    (mentionSettled ||
      searchTerms(mentionQuery).every((term) =>
        [activeContext.title, activeContext.detail, activeContext.label]
          .join(" ")
          .toLowerCase()
          .includes(term)
      ))

  if (loadedDraftKey !== draftKey) {
    setLoadedDraftKey(draftKey)
    setValue(readInitialDraftText(threadState, draftKey))
    setAttachments([
      ...readInitialDraftAttachments(threadState, draftKey),
      ...unlandedAttachments(unlandedRef.current, draftKey),
    ])
    setContextEntries(readInitialDraftContext(threadState, draftKey, ambientContext))
    setMention(null)
    setDismissedMention(null)
    setMentionType(null)
    setDismissedCommand(null)
    setActiveCommand(0)
  }

  const uploading = attachments.some((attachment) => attachment.status === "uploading")
  const readyAttachments = useMemo(() => readyAttachmentFiles(attachments), [attachments])
  const explicitContext = useMemo(() => explicitEntries(contextEntries), [contextEntries])
  // Drawn under the text, which turns clear above it: the tokens show as mentions while the input
  // stays a plain text field, with its typing, pasting, undo and dictation.
  const drawsMentions = mentions.length > 0 && !voice.isActive

  useEffect(() => {
    if (!draftKey || loadedDraftKey !== draftKey) return
    threadState.writeDraft(draftKey, {
      text: value,
      attachments: readyAttachments,
      explicitContext,
    })
  }, [threadState, draftKey, loadedDraftKey, value, readyAttachments, explicitContext])
  const failedCount = attachments.filter((attachment) => attachment.status === "error").length
  const canAttachFiles = !disabled && !pending
  const showPermissions = approvalMode !== undefined && onApprovalModeChange !== undefined
  const commandText = commandQuery(value)
  const choosesModel = onSelectModel !== undefined && onSelectReasoning !== undefined
  const changeApprovalMode = useCallback(
    (mode: AgentApprovalMode) => {
      onApprovalModeChange?.(mode)
      setModeAnnouncement(
        agentMessages.approvalModes.changed(agentMessages.approvalModes.modes[mode].label)
      )
    },
    [onApprovalModeChange, agentMessages.approvalModes]
  )
  const availableCommands = useMemo(
    (): readonly ComposerCommand[] => [
      ...builtInCommands({
        models,
        onSelectModel: choosesModel ? onSelectModel : undefined,
        onResetModelSelection: choosesModel ? onResetModelSelection : undefined,
        onApprovalModeChange: showPermissions ? changeApprovalMode : undefined,
        messages: agentMessages.commands,
      }),
      ...customCommands,
    ],
    [
      models,
      choosesModel,
      onSelectModel,
      onResetModelSelection,
      showPermissions,
      changeApprovalMode,
      agentMessages.commands,
      customCommands,
    ]
  )
  const commandMatches =
    commandText === null || dismissedCommand === value || voice.isActive
      ? []
      : matchCommands(availableCommands, commandText).slice(0, 6)
  const commandsOpen = commandMatches.length > 0
  // Files alone are a message too.
  // A message sent while a turn runs steers it, so the input stays usable: the reader corrects the
  // answer they are watching rather than waiting for it.
  const canSend =
    (value.trim().length > 0 || readyAttachments.length > 0) &&
    !pickerOpen &&
    !commandsOpen &&
    !disabled &&
    !pending &&
    !uploading &&
    !voice.isActive &&
    failedCount === 0

  // Reconcile page context by canonical identity. A removed ambient chip stays removed for the
  // current draft, while explicit @ selections survive unrelated page-context updates.
  useEffect(() => {
    const ambientIdentities = new Set(ambientContext.map(agentContextIdentity))
    dismissedAmbientRef.current = new Set(
      [...dismissedAmbientRef.current].filter((identity) => ambientIdentities.has(identity))
    )
    setContextEntries((current) => {
      const explicit = current.filter((entry) => entry.origin === "explicit")
      const explicitIdentities = new Set(
        explicit.map((entry) => agentContextIdentity(entry.context))
      )
      const ambient = ambientContext
        .filter((context) => !dismissedAmbientRef.current.has(agentContextIdentity(context)))
        .filter((context) => !explicitIdentities.has(agentContextIdentity(context)))
        .map((context) => ({ context, origin: "ambient" as const }))
      return [...ambient, ...explicit]
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ambientKey is the semantic dependency
  }, [ambientKey])

  // Reseed the input on demand (a failed send hands the text and already-uploaded attachments back).
  // Keyed on the nonce so restoring the same draft twice still fires; ignored on mount (nonce 0) so
  // it never clobbers a fresh draft. One for another conversation goes to that one's stored draft.
  useEffect(() => {
    if (!draftNonce) return

    if (draftReseedKey !== undefined && draftReseedKey !== draftKey) {
      threadState.writeDraft(draftReseedKey, {
        text: draft ?? "",
        attachments: draftAttachments ?? [],
        explicitContext: explicitEntries(draftContext ?? []),
      })
      return
    }

    setValue(draft ?? "")
    setAttachments(
      (draftAttachments ?? []).map((fileRef) => ({
        id: attachmentId(),
        status: "ready",
        fileRef,
      }))
    )
    const restoredContext = [...(draftContext ?? [])]
    setContextEntries(restoredContext)
    const restoredIdentities = new Set(
      restoredContext.map((entry) => agentContextIdentity(entry.context))
    )
    dismissedAmbientRef.current = new Set(
      ambientContext
        .map(agentContextIdentity)
        .filter((identity) => !restoredIdentities.has(identity))
    )
    setMention(null)
    textareaRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reseed only when the nonce changes
  }, [draftNonce])

  // What an artifact hands the input: its context as a chip, its words after the reader's, the
  // caret after what the input holds.
  useEffect(() => {
    if (!insertion?.nonce) return
    const { context, text } = insertion
    if (context) {
      const identity = agentContextIdentity(context)
      setContextEntries((current) => [
        ...current.filter((entry) => agentContextIdentity(entry.context) !== identity),
        { context, origin: "explicit" },
      ])
    }
    setValue((current) => withInsertedText(current, text))
    onInserted?.(insertion.nonce)
    requestAnimationFrame(() => {
      const input = textareaRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- added only when the nonce changes
  }, [insertion?.nonce])

  // A dictation belongs to the conversation it started in: opening another one ends it, before
  // its transcript can replace that conversation's draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- ends only when the conversation changes
  useLayoutEffect(() => () => voice.abort(), [draftKey])

  // However a dictation ends, the focus returns to the input, the caret after any transcript.
  useEffect(() => {
    const wasDictating = wasDictatingRef.current
    wasDictatingRef.current = voice.isActive
    const input = textareaRef.current
    if (!wasDictating || voice.isActive || !input) return

    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }, [voice.isActive])

  useEffect(() => {
    const focusWhenAvailable = () => {
      if (!composerCanFocus({ disabled, pending })) return
      textareaRef.current?.focus()
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") focusWhenAvailable()
    }

    window.addEventListener("focus", focusWhenAvailable)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    return () => {
      window.removeEventListener("focus", focusWhenAvailable)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [disabled, pending])

  const placeholderText =
    voice.status === "stopping"
      ? messages.dictationTranscribing
      : voice.isActive
        ? messages.dictationListening
        : awaitingApproval
          ? agentMessages.approvals.composerPlaceholder
          : (placeholder ?? messages.placeholder)

  // Text that no longer fits comfortably beside the controls takes a row of its own, with the
  // controls under it. The text is the draft or the placeholder, whichever is wider.
  const expanded =
    wraps ||
    value.includes("\n") ||
    attachments.length > 0 ||
    contextEntries.length > 0 ||
    (voice.isActive && value.trim().length > 0)

  // Whether the controls leave the text too little room in their row: less than its width, or than
  // the least it reads well in. That room is the textarea's while it shares the row, and the
  // spacer's, in its place beside `+`, once the text has a row of its own. Send counts before it
  // shows, so the first letter typed doesn't fold the box.
  const textWraps = (textarea: HTMLTextAreaElement) => {
    // The dictation bar holds the row, and a transcript already gets a row of its own.
    if (voice.isActive) return false

    // Not laid out, as in a hidden panel: there is nothing to measure yet.
    if (!rootRef.current?.clientWidth) return wraps

    const free = widthOf(expanded ? spacerRef.current : textarea)
    const room = showSend ? free : free - SEND_ROOM_PX
    return room < Math.max(widthOf(sizerRef.current), MIN_TEXT_ROOM_PX)
  }

  // The mentions layer lies exactly under the text: the field's box, padding, font and scroll,
  // measured because the field moves within the composer as it folds and unfolds. Beneath the
  // field, not over it, so a selection still draws its own text on top.
  const mentionLayerRef = useRef<HTMLDivElement>(null)
  function syncMentionLayer() {
    const el = textareaRef.current
    const layer = mentionLayerRef.current
    if (!el || !layer) return
    const style = getComputedStyle(el)
    layer.style.top = `${el.offsetTop}px`
    layer.style.left = `${el.offsetLeft}px`
    layer.style.width = `${el.clientWidth}px`
    layer.style.height = `${el.clientHeight}px`
    layer.style.padding = `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`
    layer.style.font = style.font
    layer.style.letterSpacing = style.letterSpacing
    layer.scrollTop = el.scrollTop
  }
  // Placed after every render, any of which may move the field.
  useLayoutEffect(() => {
    if (drawsMentions) syncMentionLayer()
  })

  // Grow the textarea to fit its content, up to a max height where it starts scrolling.
  // Keep overflow hidden until the content actually exceeds the cap so an empty input does not
  // render a scrollbar in browsers configured to always show scroll bars.
  const measure = () => {
    const el = textareaRef.current
    if (!el) return

    setWraps(textWraps(el))

    el.style.height = "auto"
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT_PX ? "auto" : "hidden"
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`
    syncMentionLayer()
  }
  const measureRef = useRef(measure)
  measureRef.current = measure

  // Measured before paint whenever the text changes, or the models land and the settings chip
  // names one, so the box never shows the wrong shape for a frame.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-measure whenever the text changes
  useLayoutEffect(measure, [
    value,
    placeholderText,
    voice.isActive,
    modelsLoading,
    attachments.length,
    contextEntries.length,
    expanded,
  ])

  // The room changes without the text changing: a run starts or stops, a model is picked, or the
  // window resizes.
  // The spacer is drawn anew once dictation ends.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return

    const spacer = spacerRef.current
    let textWidth = widthOf(el)
    let spacerWidth = widthOf(spacer)
    let frame = 0
    // Measuring resizes the textarea, so it waits a frame rather than resize inside the callback.
    const observer = new ResizeObserver(() => {
      const nextTextWidth = widthOf(el)
      const nextSpacerWidth = widthOf(spacer)
      if (nextTextWidth === textWidth && nextSpacerWidth === spacerWidth) return
      textWidth = nextTextWidth
      spacerWidth = nextSpacerWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => measureRef.current())
    })
    observer.observe(el)
    if (spacer) observer.observe(spacer)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [voice.isActive])

  // While a turn runs, a message goes somewhere: the send button does what Enter does. A file
  // never goes into the answer in flight, which reads text at its next step: it goes after it.
  const deliveryOf = (delivery: AgentMessageDelivery): AgentMessageDelivery => {
    if (!running) return "auto"
    const where = delivery === "auto" ? (steerable ? "steer" : "queue") : delivery
    return where === "steer" && readyAttachments.length > 0 ? "queue" : where
  }

  const submit = (delivery: AgentMessageDelivery = "auto") => {
    if (!canSend) return
    onSend(value.trim(), readyAttachments, contextEntries, deliveryOf(delivery))
    if (draftKey) threadState.clearDraft(draftKey)
    setValue("")
    voice.reset()
    setAttachments([])
    dismissedAmbientRef.current.clear()
    setContextEntries(ambientContext.map((context) => ({ context, origin: "ambient" })))
    setMention(null)
    if (fileInputRef.current) fileInputRef.current.value = ""
    // Stop replaces the send button a click left the focus on: the next message starts here.
    textareaRef.current?.focus()
  }

  const insertNewline = () => {
    const el = textareaRef.current
    if (!el) {
      setValue((current) => `${current}\n`)
      return
    }
    const start = el.selectionStart
    const end = el.selectionEnd
    setValue((current) => `${current.slice(0, start)}\n${current.slice(end)}`)
    // Restore the caret just after the inserted newline once React has applied the new value.
    requestAnimationFrame(() => {
      el.selectionStart = start + 1
      el.selectionEnd = start + 1
    })
  }

  const startUpload = useCallback(
    (file: File) => {
      const id = attachmentId()
      const pendingAttachment: ComposerAttachment = {
        id,
        status: "uploading",
        fileName: file.name,
        mediaType: file.type || undefined,
        sizeBytes: file.size,
      }
      unlandedRef.current.set(id, { draftKey: draftKeyRef.current, attachment: pendingAttachment })
      setAttachments((current) => [...current, pendingAttachment])

      const settle = (settled: ComposerAttachment) => {
        const unlanded = unlandedRef.current.get(id)
        // The reader removed it while it uploaded.
        if (!unlanded) return

        if (settled.status === "ready") unlandedRef.current.delete(id)
        else unlandedRef.current.set(id, { ...unlanded, attachment: settled })

        if (unlanded.draftKey === draftKeyRef.current) {
          setAttachments((current) =>
            current.map((attachment) => (attachment.id === id ? settled : attachment))
          )
          return
        }

        // The reader opened another conversation meanwhile: the file joins the draft of the one
        // it was attached in.
        if (unlanded.draftKey && settled.status === "ready") {
          const stored = threadState.readDraft(unlanded.draftKey)
          threadState.writeDraft(unlanded.draftKey, {
            text: stored?.text ?? "",
            attachments: [...(stored?.attachments ?? []), settled.fileRef],
            explicitContext: stored?.explicitContext ?? [],
          })
        }
      }

      uploadFile
        .mutateAsync({ file, fileName: file.name })
        .then((fileRef) => settle({ id, status: "ready", fileRef: fileRef as AgentFileRef }))
        // The API explains failures to developers; the composer shows its own message.
        .catch(() =>
          settle({
            id,
            status: "error",
            fileName: file.name,
            mediaType: file.type || undefined,
            sizeBytes: file.size,
          })
        )
    },
    [uploadFile, threadState]
  )

  const handleFilesSelected = useCallback(
    (files: FileList | null) => {
      if (!files || files.length === 0) return
      for (const file of Array.from(files)) {
        startUpload(file)
      }
      if (fileInputRef.current) fileInputRef.current.value = ""
    },
    [startUpload]
  )

  // A pasted screenshot or copied image uploads as a dropped file does. Text wins: Excel or Word
  // copy a picture of the selection beside its text, and whoever pastes cells wants the text.
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardFiles(event.clipboardData)
    if (files.length === 0 || event.clipboardData.getData("text/plain").trim()) return

    event.preventDefault()
    if (!canAttachFiles) return
    for (const file of files) {
      startUpload(file)
    }
  }

  useEffect(() => {
    const resetDragState = () => {
      dragDepthRef.current = 0
      setDraggingFiles(false)
    }

    const handleDragEnter = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      event.preventDefault()
      dragDepthRef.current += 1
      if (!canAttachFiles) {
        if (event.dataTransfer) event.dataTransfer.dropEffect = "none"
        return
      }
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
      setDraggingFiles(true)
    }

    const handleDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = canAttachFiles ? "copy" : "none"
      if (canAttachFiles) setDraggingFiles(true)
    }

    const handleDragLeave = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDraggingFiles(false)
    }

    const handleDrop = (event: DragEvent) => {
      if (!hasDraggedFiles(event)) return
      event.preventDefault()
      const files = event.dataTransfer?.files ?? null
      resetDragState()
      if (canAttachFiles) handleFilesSelected(files)
    }

    const target: Window | Element | null = compact
      ? (rootRef.current?.closest("[data-agent-panel]") ?? rootRef.current)
      : window
    if (!target) return
    target.addEventListener("dragenter", handleDragEnter as EventListener)
    target.addEventListener("dragover", handleDragOver as EventListener)
    target.addEventListener("dragleave", handleDragLeave as EventListener)
    target.addEventListener("drop", handleDrop as EventListener)
    target.addEventListener("dragend", resetDragState)
    return () => {
      target.removeEventListener("dragenter", handleDragEnter as EventListener)
      target.removeEventListener("dragover", handleDragOver as EventListener)
      target.removeEventListener("dragleave", handleDragLeave as EventListener)
      target.removeEventListener("drop", handleDrop as EventListener)
      target.removeEventListener("dragend", resetDragState)
    }
  }, [canAttachFiles, compact, handleFilesSelected])

  const removeAttachment = (id: string) => {
    unlandedRef.current.delete(id)
    setAttachments((current) => current.filter((attachment) => attachment.id !== id))
  }

  const removeContext = (index: number) => {
    const removed = chipEntries[index]
    if (!removed) return
    if (removed.origin === "ambient") {
      dismissedAmbientRef.current.add(agentContextIdentity(removed.context))
    }
    setContextEntries((current) => current.filter((entry) => entry !== removed))
  }

  // An edit that breaks or removes a token takes its object out of the message.
  const changeValue = (next: string) => {
    setContextEntries((current) => [...entriesAfterEdit(current, value, next)])
    setValue(next)
  }

  const updateMention = (nextValue: string, caret: number | null) => {
    const found = findAgentContextMention(nextValue, caret ?? nextValue.length)
    // A token already picked is no mention being typed, though it starts with `@`.
    const candidate =
      found && !inlineMentions(nextValue, contextEntries).some((m) => m.start === found.start)
        ? found
        : null
    const next = candidate && mentionKey(candidate) !== dismissedMention ? candidate : null
    setActiveContextResult(0)
    // A type chosen keeps while the same mention is typed; a new one starts on every type.
    if (next?.start !== mention?.start) setMentionType(null)
    setMention(next)
  }

  const dismissMention = () => {
    if (mention) setDismissedMention(mentionKey(mention))
    setMention(null)
    setMentionType(null)
  }

  const changeMentionType = (typeId: string | null) => {
    setMentionType(typeId)
    setActiveContextResult(0)
  }

  useEffect(() => {
    if (!mention) return
    const dismissedKey = mentionKey(mention)
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return
      setDismissedMention(dismissedKey)
      setMention(null)
      setMentionType(null)
    }
    document.addEventListener("pointerdown", handlePointerDown)
    return () => document.removeEventListener("pointerdown", handlePointerDown)
  }, [mention])

  const selectContextResult = (result: ContextPickerResult) => {
    if (!mention) return
    const { context } = result
    if (context.kind === "object") {
      rememberContext({
        context,
        title: result.title,
        ...(result.detail ? { detail: result.detail } : {}),
      })
    }
    const identity = agentContextIdentity(context)
    const withoutDuplicate = contextEntries.filter(
      (entry) => agentContextIdentity(entry.context) !== identity
    )
    if (withoutDuplicate.length >= MAX_AGENT_CONTEXT_ENTRIES) return
    // An object is written where it was picked, by its name; another of the same name in the
    // message takes its id too, so each token names one object.
    const sameName = (label: string) =>
      withoutDuplicate.some(
        (entry) => entry.context.kind === "object" && entry.context.label === label
      )
    const written =
      context.kind === "object"
        ? { ...context, label: mentionLabel(result.title, context.ref.primaryId, sameName) }
        : null
    setContextEntries([...withoutDuplicate, { context: written ?? context, origin: "explicit" }])
    dismissedAmbientRef.current.delete(identity)
    const removed = removeAgentContextMention(value, mention)
    const token = written?.label ? `${mentionToken(written.label)} ` : ""
    const next = {
      value: `${removed.value.slice(0, removed.caret)}${token}${removed.value.slice(removed.caret)}`,
      caret: removed.caret + token.length,
    }
    setValue(next.value)
    setMention(null)
    setDismissedMention(null)
    setMentionType(null)
    requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      textarea.focus()
      textarea.selectionStart = next.caret
      textarea.selectionEnd = next.caret
    })
  }

  const runCommand = (command: ComposerCommand) => {
    command.run()
    setValue("")
    setActiveCommand(0)
    setDismissedCommand(null)
    textareaRef.current?.focus()
  }

  // Types at the caret, as the `+` menu's mention and command do, and keeps the focus there.
  const insertAtCaret = (text: string) => {
    const el = textareaRef.current
    const start = el?.selectionStart ?? value.length
    const end = el?.selectionEnd ?? value.length
    const spaced = start > 0 && !/\s/.test(value[start - 1] ?? "") ? ` ${text}` : text
    const next = `${value.slice(0, start)}${spaced}${value.slice(end)}`
    const caret = start + spaced.length
    setValue(next)
    setDismissedMention(null)
    updateMention(next, caret)
    requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(caret, caret)
    })
  }

  // Enter sends; Cmd/Ctrl+Enter and Shift+Enter insert a newline (and let the field grow).
  // Shift+Tab in an empty input cycles Ask first, Allow edits and Full access, as in a terminal
  // agent; once something is typed, it moves focus back as everywhere else. A slash command being
  // typed runs on Enter instead of being sent.
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // While dictating, Enter finishes and Escape cancels from the input too, as from the bar.
    if (voice.isActive) {
      if (event.key === "Enter") voice.stop()
      else if (event.key === "Escape") voice.abort()
      else return
      event.preventDefault()
      return
    }
    // A token goes whole, with its object: Backspace after it, or Delete before it.
    if (
      (event.key === "Backspace" || event.key === "Delete") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      const el = event.currentTarget
      const token =
        el.selectionStart === el.selectionEnd
          ? mentionAtCaret(mentions, el.selectionStart, event.key)
          : null
      if (token) {
        event.preventDefault()
        const next = `${value.slice(0, token.start)}${value.slice(token.end)}`
        changeValue(next)
        updateMention(next, token.start)
        requestAnimationFrame(() => el.setSelectionRange(token.start, token.start))
        return
      }
    }
    if (
      event.key === "Tab" &&
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      value.length === 0 &&
      !pickerOpen &&
      approvalMode !== undefined &&
      onApprovalModeChange
    ) {
      event.preventDefault()
      changeApprovalMode(toggledApprovalMode(approvalMode))
      return
    }
    if (commandsOpen) {
      if (event.key === "Escape") {
        event.preventDefault()
        setDismissedCommand(value)
        return
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const direction = event.key === "ArrowDown" ? 1 : -1
        setActiveCommand(
          (current) => (current + direction + commandMatches.length) % commandMatches.length
        )
        return
      }
      if (
        (event.key === "Enter" || event.key === "Tab") &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault()
        const command = commandMatches[activeCommand % commandMatches.length]
        if (command) runCommand(command)
        return
      }
    }
    if (pickerOpen) {
      if (event.key === "Escape") {
        event.preventDefault()
        dismissMention()
        return
      }
      // Tab and Shift+Tab move through the object types the picker can keep to.
      if (event.key === "Tab" && mentionTypes.length > 0 && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        const choices = [null, ...mentionTypes.map((type) => type.id)]
        const at = choices.indexOf(mentionType)
        const direction = event.shiftKey ? -1 : 1
        changeMentionType(choices[(at + direction + choices.length) % choices.length] ?? null)
        return
      }
      if (contextResults.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault()
        const direction = event.key === "ArrowDown" ? 1 : -1
        setActiveContextResult(
          (current) => (current + direction + contextResults.length) % contextResults.length
        )
        return
      }
      if (
        canPickActive &&
        activeContext &&
        (event.key === "Enter" || event.key === "Tab") &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey
      ) {
        event.preventDefault()
        selectContextResult(activeContext)
        return
      }
      if (
        event.key === "Tab" ||
        (event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey)
      ) {
        // An open mention is incomplete UI syntax. Escape closes the picker when the user really
        // wants to keep literal @text in the message.
        event.preventDefault()
        return
      }
    }
    // While a turn runs, Enter sends as always: a steer into the reader's own answer, a queued message
    // behind another's. Tab queues a draft for the next turn instead, and the modifier sends it now.
    // An empty composer leaves Tab to move focus.
    if (running) {
      if (event.key === "Tab" && canSend && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        submit("queue")
        return
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        submit(steerable ? "send_now" : "queue")
        return
      }
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault()
        submit(steerable ? "steer" : "queue")
        return
      }
      return
    }
    if (event.key !== "Enter") return
    if (event.shiftKey) return
    event.preventDefault()
    if (event.metaKey || event.ctrlKey) {
      insertNewline()
      return
    }
    submit()
  }

  const compactOverlayHost = compact
    ? rootRef.current?.closest<HTMLElement>("[data-agent-panel]")
    : null

  const statusHint = uploading
    ? messages.uploadingAttachment
    : failedCount > 0
      ? messages.attachmentsFailed(failedCount)
      : (voice.error ?? hint)
  const statusIsError = !uploading && (failedCount > 0 || voice.error !== null)

  const hasDraft = value.trim().length > 0 || readyAttachments.length > 0
  // With a microphone, send appears once there is something to send; it waits there otherwise. A
  // command being typed is run, not sent.
  const showSend = (hasDraft && !commandsOpen) || pending || uploading || running || !dictation

  return (
    <div ref={rootRef} className={cn("relative bg-background px-4 pt-2 pb-3", className)}>
      {draggingFiles ? (
        compactOverlayHost ? (
          createPortal(<DropFilesOverlay compact />, compactOverlayHost)
        ) : (
          <DropFilesOverlay compact={compact} />
        )
      ) : null}
      <div className="mx-auto w-full max-w-[46rem]">
        {error ? (
          <Marker role="alert" className="mb-2 items-start text-destructive">
            <MarkerIcon>
              <AlertTriangle className="text-destructive" />
            </MarkerIcon>
            <MarkerContent>{error}</MarkerContent>
          </Marker>
        ) : null}
        <div className="relative">
          <ContextPicker
            open={pickerOpen}
            query={mentionQuery}
            loading={searching && (contextSearch.isFetching || searchedQuery !== mentionQuery)}
            empty={mentionEmpty}
            results={contextResults}
            activeIndex={activeContextResult}
            onActiveIndexChange={setActiveContextResult}
            onSelect={selectContextResult}
            types={mentionTypes}
            typeId={mentionType}
            onTypeChange={changeMentionType}
          />
          <ComposerCommandList
            open={commandsOpen}
            query={commandText ?? ""}
            commands={commandMatches}
            activeIndex={activeCommand % Math.max(commandMatches.length, 1)}
            onActiveIndexChange={setActiveCommand}
            onRun={runCommand}
          />
          {/*
            One row while the text has room beside the controls; once it doesn't, the text gets a row
            of its own and the controls sit under it. Attachments and context lead, on their own
            row.
          */}
          <div
            data-dragging={draggingFiles || undefined}
            data-expanded={expanded || undefined}
            // The composer focuses itself on arrival and after each answer; on a phone that raises
            // the keyboard only after a tap on it (TouchViewport).
            data-focus-on-tap=""
            className="group/composer @container/composer sixb-composer-surface relative isolate flex flex-wrap items-end gap-0.5 rounded-[30px] p-2.5 data-[expanded]:gap-y-1 data-[expanded]:rounded-[26px]"
          >
            {/*
              The text on one line, to tell when it stops fitting beside the controls: as wide as
              the draft or the placeholder, whichever is wider, so a box folded for its placeholder
              doesn't snap back into the row at the first letter typed.
            */}
            <span
              aria-hidden="true"
              className="pointer-events-none invisible absolute inset-0 overflow-hidden"
            >
              <span
                ref={sizerRef}
                data-composer-sizer=""
                className="absolute grid whitespace-pre px-2 text-[16px] tracking-[-0.012em]"
              >
                <span>{value}</span>
                <span>{placeholderText}</span>
              </span>
            </span>
            {chipEntries.length > 0 || attachments.length > 0 ? (
              // Its least width is no chip's whole name: a chip keeps to its share of the row
              // only once the row has a width, so without `min-w-0` a long name widens the row
              // past the composer instead of wrapping.
              <div className="order-first flex min-w-0 basis-full flex-wrap gap-1.5 px-0.5 pt-0.5 pb-1">
                <ContextChips entries={chipEntries} onRemove={removeContext} className="contents" />
                {attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.id}
                    attachment={attachment}
                    onRemove={() => removeAttachment(attachment.id)}
                  />
                ))}
              </div>
            ) : null}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="sr-only"
              onChange={(event) => handleFilesSelected(event.target.files)}
              disabled={!canAttachFiles}
              aria-hidden="true"
              tabIndex={-1}
            />
            {voice.isActive ? null : (
              <>
                <ComposerAddMenu
                  disabled={disabled}
                  onAddFiles={canAttachFiles ? () => fileInputRef.current?.click() : undefined}
                  onMention={() => insertAtCaret("@")}
                  onCommand={
                    value.length === 0 && availableCommands.length > 0
                      ? () => insertAtCaret("/")
                      : undefined
                  }
                />
                <span
                  ref={spacerRef}
                  data-composer-spacer=""
                  aria-hidden="true"
                  className="hidden flex-1 group-data-[expanded]/composer:block"
                />
              </>
            )}
            <Textarea
              ref={textareaRef}
              autoFocus={composerCanFocus({ disabled, pending })}
              value={value}
              onChange={(event) => {
                changeValue(event.target.value)
                if (voice.error) voice.reset()
                setDismissedMention(null)
                setActiveCommand(0)
                updateMention(event.target.value, event.target.selectionStart)
              }}
              onSelect={(event) =>
                updateMention(event.currentTarget.value, event.currentTarget.selectionStart)
              }
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onScroll={syncMentionLayer}
              disabled={disabled}
              readOnly={voice.isActive}
              rows={1}
              placeholder={placeholderText}
              aria-label={messages.message}
              className={cn(
                "max-h-[200px] min-h-10 min-w-0 flex-1 resize-none overflow-y-hidden rounded-none border-0 bg-transparent px-2 py-2 text-[16px] leading-6 tracking-[-0.012em] shadow-none placeholder:text-muted-foreground focus-visible:ring-0 md:text-[16px] dark:bg-transparent",
                "group-data-[expanded]/composer:order-[-1] group-data-[expanded]/composer:basis-full group-data-[expanded]/composer:px-2.5 group-data-[expanded]/composer:pt-1.5 group-data-[expanded]/composer:pb-1",
                // While dictating, the text being spoken into stays; an empty field makes way.
                voice.isActive && "read-only:text-muted-foreground",
                voice.isActive && value.trim().length === 0 && "hidden",
                drawsMentions && "text-transparent [caret-color:var(--foreground)]"
              )}
            />
            {drawsMentions ? (
              <div
                ref={mentionLayerRef}
                aria-hidden="true"
                data-composer-mentions=""
                className="pointer-events-none absolute -z-10 overflow-hidden [overflow-wrap:break-word] whitespace-pre-wrap text-foreground"
              >
                {inlineSegments(value, mentions).map((segment) =>
                  segment.mention ? (
                    <span key={segment.mention.start} className={INLINE_MENTION_CLASS_NAME}>
                      {segment.text}
                    </span>
                  ) : (
                    segment.text
                  )
                )}
                {/* A last empty line, which the field shows and a block of text would not. */}
                {value.endsWith("\n") ? "\u200b" : null}
              </div>
            ) : null}
            {voice.isActive ? (
              <DictationBar
                dictation={voice}
                buttonClassName={ICON_BUTTON_CLASS_NAME}
                doneClassName={SEND_BUTTON_CLASS_NAME}
              />
            ) : (
              <>
                {contextMeter ? <ContextMeter {...contextMeter} /> : null}
                <ComposerSettings
                  models={models}
                  selectedModel={selectedModel}
                  selectedReasoning={selectedReasoning}
                  modelsLoading={modelsLoading}
                  modelsError={modelsError}
                  onSelectModel={onSelectModel}
                  onSelectReasoning={onSelectReasoning}
                  onResetReasoning={onResetReasoning}
                  usingDefaultModel={usingDefaultModel}
                  onResetModelSelection={onResetModelSelection}
                  modelRouting={modelRouting}
                  approvalMode={showPermissions ? approvalMode : undefined}
                  onApprovalModeChange={showPermissions ? changeApprovalMode : undefined}
                  disabled={disabled || pending || running}
                />
                {dictation ? (
                  <DictationButton
                    dictation={voice}
                    disabled={disabled}
                    variant="ghost"
                    size="icon"
                    className={cn(
                      ICON_BUTTON_CLASS_NAME,
                      "bg-transparent shadow-none [&_svg]:size-5"
                    )}
                  />
                ) : null}
                {/* Stop while there is nothing to send; a draft turns it back into send. */}
                {running && onStop && !hasDraft ? (
                  <button
                    type="button"
                    onClick={onStop}
                    disabled={stopping}
                    aria-label={messages.stop}
                    className={SEND_BUTTON_CLASS_NAME}
                  >
                    {stopping ? (
                      <Spinner className="size-4" />
                    ) : (
                      <Square className="size-3 fill-current" />
                    )}
                  </button>
                ) : showSend ? (
                  <button
                    type="button"
                    onClick={() => submit()}
                    disabled={!canSend}
                    aria-label={messages.send}
                    // While an answer runs, where the message goes.
                    title={
                      running
                        ? deliveryOf("auto") === "steer"
                          ? messages.steer
                          : messages.queue
                        : undefined
                    }
                    className={SEND_BUTTON_CLASS_NAME}
                  >
                    {pending || uploading ? (
                      <Spinner className="size-4" />
                    ) : (
                      <ArrowUp className="size-[18px]" strokeWidth={2.4} />
                    )}
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>
        {newThreadPlace || newThreadControls ? (
          // Its height held from the first render: the composer doesn't move when the place arrives.
          <div
            data-slot="composer-place"
            className="mt-1.5 flex h-7 min-w-0 items-center gap-2 px-3.5"
          >
            {newThreadPlace && newThreadPlace !== "waiting" ? (
              <ComposerPlace place={newThreadPlace} disabled={disabled || pending} />
            ) : null}
            {newThreadControls ? (
              <div
                data-slot="composer-new-thread-controls"
                className="ml-auto flex min-w-0 items-center"
              >
                {newThreadControls}
              </div>
            ) : null}
          </div>
        ) : null}
        <span className="sr-only" aria-live="polite">
          {modeAnnouncement}
        </span>
        {statusHint ? (
          <p
            className={cn(
              "mt-2 truncate px-4 text-xs text-muted-foreground",
              statusIsError && "text-destructive"
            )}
            title={statusHint}
          >
            {statusHint}
          </p>
        ) : null}
      </div>
    </div>
  )
})

function DropFilesOverlay({ compact }: { readonly compact: boolean }) {
  const messages = useAgentMessages().composer
  return (
    <div
      className={cn(
        "pointer-events-none inset-0 z-50 flex items-center justify-center bg-background/70 px-6 backdrop-blur-[2px]",
        compact ? "absolute" : "fixed"
      )}
    >
      <div className="flex max-w-sm flex-col items-center rounded-3xl border border-border/80 bg-card/95 px-8 py-7 text-center shadow-2xl shadow-black/10">
        <div className="relative mb-4 flex size-20 items-center justify-center">
          <div className="absolute -left-2 top-3 flex size-11 rotate-[-10deg] items-center justify-center rounded-2xl bg-blue-500 text-white shadow-lg shadow-blue-500/20">
            <ImageIcon className="size-5" />
          </div>
          <div className="absolute -right-2 top-2 flex size-11 rotate-[10deg] items-center justify-center rounded-2xl bg-emerald-500 text-white shadow-lg shadow-emerald-500/20">
            <FileText className="size-5" />
          </div>
          <div className="relative flex size-14 items-center justify-center rounded-2xl bg-primary text-primary-foreground shadow-lg shadow-primary/25">
            <UploadCloud className="size-7" />
          </div>
        </div>
        <p className="text-xl font-semibold text-foreground">{messages.addFiles}</p>
        <p className="mt-1 text-sm text-muted-foreground">{messages.dropFiles}</p>
      </div>
    </div>
  )
}

function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: ComposerAttachment
  onRemove: () => void
}) {
  const agentMessages = useAgentMessages()
  const messages = agentMessages.composer
  const fileName = attachment.status === "ready" ? attachment.fileRef.fileName : attachment.fileName
  const mediaType =
    attachment.status === "ready" ? attachment.fileRef.mediaType : attachment.mediaType
  const Icon = fileIcon(fileName, mediaType)
  const status =
    attachment.status === "uploading"
      ? messages.uploading
      : attachment.status === "error"
        ? messages.uploadFailed
        : null

  return (
    <span
      className={cn(COMPOSER_CHIP_CLASS_NAME, "pr-1.5")}
      title={attachment.status === "error" ? messages.uploadError : fileName}
    >
      <span className={COMPOSER_CHIP_THUMB_CLASS_NAME}>
        {attachment.status === "uploading" ? (
          <Spinner className="size-3" />
        ) : (
          <Icon className="size-3" strokeWidth={2} aria-hidden="true" />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate">{fileName || agentMessages.files.file}</span>
      {status ? (
        <span
          className={cn(
            "shrink-0 text-xs text-muted-foreground",
            attachment.status === "error" && "text-destructive"
          )}
        >
          {status}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onRemove}
        aria-label={
          fileName ? messages.removeAttachment(fileName) : messages.removeUnnamedAttachment
        }
        className={COMPOSER_CHIP_REMOVE_CLASS_NAME}
      >
        <X className="size-[11px]" strokeWidth={2.6} />
      </button>
    </span>
  )
}

function fileIcon(fileName: string | undefined, mediaType: string | undefined) {
  const normalizedName = fileName?.toLowerCase() ?? ""
  const normalizedType = mediaType?.toLowerCase() ?? ""
  if (
    normalizedType.includes("spreadsheet") ||
    normalizedType.includes("csv") ||
    /\.(csv|tsv|xls|xlsx)$/i.test(normalizedName)
  ) {
    return Table2
  }
  if (
    normalizedType.startsWith("image/") ||
    /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(normalizedName)
  ) {
    return ImageIcon
  }
  if (
    normalizedType === "application/pdf" ||
    normalizedType.startsWith("text/") ||
    /\.(pdf|txt|md|json|yaml|yml)$/i.test(normalizedName)
  ) {
    return FileText
  }
  return FileIcon
}

function attachmentId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `attachment-${Date.now()}-${Math.random()}`
}

function mentionKey(candidate: AgentContextMention): string {
  return `${candidate.start}:${candidate.end}:${candidate.query}`
}

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files")
}

/** The files a paste carries; a browser that lists none may still hold them as items. */
function clipboardFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files)
  if (files.length > 0) return files

  return Array.from(data.items).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null
    return file ? [file] : []
  })
}

function contextLabel(label: string): { readonly label?: string } {
  const trimmed = label.trim()
  if (!trimmed) return {}
  return {
    label:
      trimmed.length > MAX_AGENT_CONTEXT_LABEL_LENGTH
        ? `${trimmed.slice(0, MAX_AGENT_CONTEXT_LABEL_LENGTH - 1).trimEnd()}…`
        : trimmed,
  }
}

/** A draft restored with its conversation keeps its words; the handed ones come after them, once. */
function withInsertedText(current: string, text: string): string {
  if (!current.trim()) return text
  if (!text || current.includes(text)) return current
  return `${current.trimEnd()}\n${text}`
}

function readInitialDraftText(store: ThreadStateStore, draftKey: string | undefined): string {
  return draftKey ? (store.readDraft(draftKey)?.text ?? "") : ""
}

function readInitialDraftAttachments(
  store: ThreadStateStore,
  draftKey: string | undefined
): ComposerAttachment[] {
  if (!draftKey) return []
  return (store.readDraft(draftKey)?.attachments ?? []).map((fileRef) => ({
    id: attachmentId(),
    status: "ready",
    fileRef,
  }))
}

function unlandedAttachments(
  unlanded: ReadonlyMap<string, UnlandedAttachment>,
  draftKey: string | undefined
): ComposerAttachment[] {
  return [...unlanded.values()].flatMap((entry) =>
    entry.draftKey === draftKey ? [entry.attachment] : []
  )
}

function readInitialDraftContext(
  store: ThreadStateStore,
  draftKey: string | undefined,
  ambientContext: readonly AgentContextInput[]
): AgentContextEntryInput[] {
  const explicit = draftKey ? (store.readDraft(draftKey)?.explicitContext ?? []) : []
  const explicitIds = new Set(explicit.map((entry) => agentContextIdentity(entry.context)))
  const ambient = ambientContext
    .filter((context) => !explicitIds.has(agentContextIdentity(context)))
    .map((context) => ({ context, origin: "ambient" as const }))
  return [...ambient, ...explicit]
}

function readyAttachmentFiles(attachments: readonly ComposerAttachment[]): AgentFileRef[] {
  return attachments.flatMap((item) => (item.status === "ready" ? [item.fileRef] : []))
}

function explicitEntries(entries: readonly AgentContextEntryInput[]): AgentContextEntryInput[] {
  return entries.filter((entry) => entry.origin === "explicit")
}
