import type { AgentRunDiagnosticCode } from "@sixb/core/storage"
import type { MessageTree } from "@sixb/ui/lib/i18n"

// Numbers inside messages follow the conventions of the catalog's language.
const number = (value: number) => value.toLocaleString("en")
const count = (value: number, one: string, many = `${one}s`) =>
  `${number(value)} ${value === 1 ? one : many}`

/** English plural of a humanized name, such as an object type id. */
function plural(noun: string): string {
  if (/(s|x|z|ch|sh)$/.test(noun)) return `${noun}es`
  if (/[^aeiou]y$/.test(noun)) return `${noun.slice(0, -1)}ies`
  return `${noun}s`
}

function lowercaseFirst(value: string): string {
  return value ? `${value[0]?.toLowerCase()}${value.slice(1)}` : value
}

function capitalize(value: string): string {
  return value ? `${value[0]?.toUpperCase()}${value.slice(1)}` : value
}

/**
 * Source catalog of the agent's components: every text the chat writes itself. Names,
 * descriptions, and other content from the project or the model are shown as they are.
 */
export const en = {
  surface: {
    title: "Assistant",
    open: "Open assistant",
    resize: "Resize assistant",
    collapse: "Collapse assistant",
    dock: "Move assistant to side panel",
    expand: "Expand conversation",
    backToApp: "Back to app",
  },
  chat: {
    agentUnavailable: "Agent unavailable",
    agentLoadFailed: "Could not load the agent.",
    agentNotConfigured:
      "Configure at least one language model and grant access to the project agent.",
    conversationUnavailable: "Conversation unavailable",
    conversationGone: "This conversation is no longer available.",
    placeholder: "Ask anything",
    loadingConversation: "Loading conversation…",
    messagesLoadFailed: "Could not load this conversation.",
    threadsLoadFailed: "Could not load threads.",
    sharedThreadsLoadFailed: "Could not load the threads shared with you.",
    sendFailed: "Couldn't send your message. Please try again.",
    editFailed: "Couldn't edit your message. Please try again.",
    editBusy: "An answer is still in progress. Stop it, then save your edit.",
    editBusyOther: "Someone else's answer is in progress. Save your edit when it finishes.",
    busy: "An answer is already in progress. Send yours when it finishes.",
    busyOther: "Someone else's message is being answered. Send yours when it finishes.",
    sandboxUnavailable: "Choose how the agent goes on before sending another message.",
    computerUnavailable:
      "This computer can't run the agent right now. Try again, or choose Cloud below.",
    retryFailed: "Couldn't retry this answer. Try again.",
    stopFailed: "Couldn't stop this answer. Try again.",
    removed: "You no longer take part in this thread.",
  },
  composer: {
    message: "Message",
    placeholder: "Send a message…",
    attachFiles: "Attach files",
    stop: "Stop generating",
    send: "Send message",
    uploadingAttachment: "Uploading attachment…",
    attachmentsFailed: (failed: number) => `${count(failed, "attachment")} failed to upload.`,
    uploading: "Uploading…",
    uploadFailed: "Upload failed",
    uploadError: "Could not upload attachment.",
    removeAttachment: (name: string) => `Remove ${name}`,
    removeUnnamedAttachment: "Remove attachment",
    addFiles: "Add files",
    dropFiles: "Drop any file here to attach it to the conversation.",
    dictationListening: "Listening…",
    dictationTranscribing: "Transcribing…",
    cancelDictation: "Cancel dictation",
    finishDictation: "Done",
    /** The `+` menu: what a message can carry besides its text. */
    add: "Add files and more",
    mention: "Mention a record",
    commands: "Commands",
    /** The messages waiting beside a running turn. */
    steerPending: "Adds to this answer",
    queuePending: "Sent once this answer ends",
    sendNowPending: "Sends now",
    waitingFile: "A file",
    steer: "Add to this answer",
    queue: "Send once this answer ends",
    sendNow: "Stop this answer and send now",
    withdraw: "Withdraw this message",
    messageActions: "Change this message",
    changeFailed: "Couldn't change this message. Try again.",
    withdrawFailed: "Couldn't withdraw this message. Try again.",
    notYourAnswer:
      "Only the person who asked for this answer can change or stop it. Yours goes after it.",
  },
  /** Slash commands, typed as the whole message: `/opus`, `/ask`. */
  commands: {
    list: "Commands",
    auto: "Let Auto pick the model",
    model: (name: string) => `Use ${name}`,
    modes: {
      manual: "Ask before every action",
      "accept-edits": "Allow edits without asking",
      auto: "Run everything without asking",
    },
  },
  /** The composer's one control for how the agent works: the model and the permissions. */
  settings: {
    title: "Model and permissions",
    chip: (summary: string) => `${summary}. Change model and permissions`,
    permissions: "Permissions",
  },
  files: {
    spreadsheet: "Spreadsheet",
    image: "Image",
    video: "Video",
    audio: "Audio",
    pdf: "PDF",
    markdown: "Markdown",
    text: "Text",
    file: "File",
    preview: (name: string) => `Preview ${name}`,
    open: (name: string) => `Open ${name}`,
    unknownSize: "Unknown size",
    bytes: "B",
    kilobytes: "KB",
    megabytes: "MB",
    gigabytes: "GB",
    terabytes: "TB",
  },
  context: {
    add: "Add context",
    /** The `@` picker before anything is typed, without object types to choose from. */
    search: "Search objects",
    /** The `@` picker's object types, and the choice of all of them. */
    types: "Object types",
    allTypes: "All",
    /** Before anything is typed: what the page shows, and what the reader picked lately. */
    onThisPage: "On this page",
    recent: "Recent",
    page: "Page",
    searching: "Searching…",
    empty: (query: string) => `No objects found for “${query}”`,
    remove: (label: string) => `Remove ${label} context`,
    /** A chip of comments: what shows them, and a comment the project cannot name the author of. */
    showComments: (label: string) => `Show ${label}`,
    someone: "Someone",
    replies: (count: number) => (count === 1 ? "1 reply" : `${count} replies`),
    /** A context entry with no readable name. */
    unnamed: "Context",
    /** An artifact's chip while its title loads, or when it cannot be read. */
    artifact: "Artifact",
  },
  models: {
    unavailable: "Models unavailable",
    defaultModel: "Default model",
    search: "Search models",
    list: "Models",
    empty: "No matching models.",
    details: (name: string) => `Details about ${name}`,
    contextWindow: "Context window",
    tokens: (tokens: number) => count(tokens, "token"),
    images: "Images",
    pdf: "PDF",
    audio: "Audio",
    video: "Video",
    tools: "Tools",
    reasoning: "Reasoning",
    via: (name: string) => `Via ${name}`,
    title: "Model",
    /** With tiers: the first choice of the model list. */
    auto: "Auto",
    autoRouting: "Best model for each message",
    autoStandard: (name: string) => `Sixb uses ${name}`,
  },
  reasoning: {
    thinking: "Thinking",
    reset: "Reset reasoning effort",
    useDefault: "Use model default",
    effort: "Reasoning effort",
    levels: {
      "provider-default": "Default",
      none: "None",
      minimal: "Minimal",
      low: "Low",
      medium: "Medium",
      high: "High",
      xhigh: "Extra high",
      max: "Max",
    },
    descriptions: {
      "provider-default": "The model decides how much to think",
      none: "Answer without extended reasoning",
      minimal: "Faster for straightforward work",
      low: "Quicker, lighter answers",
      medium: "Balances speed and care",
      high: "Slower, more careful answers",
      xhigh: "Very careful answers, slower still",
      max: "The most careful answers, and the slowest",
    },
  },
  threads: {
    running: (running: number) => `${number(running)} running`,
    /** A thread the agent is at work in, on the threads page. */
    working: "Working",
    title: "Threads",
    new: "New thread",
    search: "Search threads",
    clearSearch: "Clear search",
    searchLabel: (agent: string) => `Search ${agent} threads`,
    filter: "Filter threads",
    all: "All",
    archivedFilter: (archived: number) => `Archived ${number(archived)}`,
    archived: "Archived",
    messageCount: (messages: number) => count(messages, "message"),
    /** The button in a thread's header that opens the threads page. */
    open: "All threads",
    sharedFilter: (shared: number) =>
      shared > 0 ? `Shared with me ${number(shared)}` : "Shared with me",
    sharedEmpty: "Threads others share with you appear here.",
    today: "Today",
    yesterday: "Yesterday",
    thisWeek: "This week",
    older: "Older",
    loadMoreFailed: "Could not load more threads. Try again.",
    loading: "Loading…",
    loadMore: "Load more threads",
    empty: "No matching threads.",
    none: "Your threads with the agent appear here.",
    untitled: "Untitled thread",
  },
  time: {
    now: "now",
    minutes: (minutes: number) => `${minutes}m`,
    hours: (hours: number) => `${hours}h`,
    days: (days: number) => `${days}d`,
  },
  /** The meter beside the model: how much of its limit the conversation uses. */
  contextMeter: {
    title: "Context",
    label: (used: string, limit: string) => `Context: ${used} of ${limit} tokens`,
    condensing: "Condensing…",
    condensingLabel: "Condensing the conversation",
    limit: (limit: string) => `Earlier messages are condensed as it nears ${limit}\u00a0tokens.`,
    near: "Almost full: earlier messages will be condensed soon.",
    over: "Full: earlier messages are condensed before the next answer.",
    /** What the meter calls a model it cannot name. */
    thisModel: "This model",
    breakdown: "What the conversation uses",
    parts: {
      system: "Sixb instructions",
      instructions: "Project instructions",
      memory: "Memory",
      skills: "Skills",
      ontology: "Ontology",
      tools: "Tools",
      summary: "Summary of earlier messages",
      messages: "Messages",
      toolResults: "Tool results",
      files: "Files and images",
    },
    free: "Free space",
    reserved: "Kept for the answer",
    cached: "Read from cache",
    lastCondensed: "Last condensed",
    justNow: "just now",
    ago: (time: string) => `${time} ago`,
  },
  transcript: {
    editMessage: "Edit message",
    copyMessage: "Copy message",
    copiedMessage: "Copied",
    showMore: "Show more",
    showLess: "Show less",
    editInfo: "Editing this message restarts the conversation from here.",
    cancelEdit: "Cancel",
    saveEdit: "Save",
    condensed: "Condensed conversation",
    condensing: "Condensing earlier conversation…",
    condensingLabel: "Agent is condensing earlier conversation",
    /** The provider refused a request as too long: the turn condensed the conversation, then went on. */
    condensedFull: "Context was full — condensed and continued",
    condensingFull: "Context is full — condensing to continue…",
    working: "Agent is working",
    thinking: "Thinking",
    takingLonger: "Taking a little longer",
    stopped: "Stopped.",
    stoppedAtLimit: (limit: string) => `Paused at ${limit}.`,
    limitBeforeAnswer: (limit: string) =>
      `The response reached ${limit} before producing an answer.`,
    turnLimit: "the time limit",
    turnLimitOf: (amount: number, unit: "hour" | "minute" | "second") =>
      `the ${number(amount)}-${unit} turn limit`,
    continue: "Continue",
    continuing: "Continuing…",
    tryAgain: "Try again",
    retry: "Retry",
    retrying: "Retrying…",
    notStarted: "I couldn’t get a response started.",
    contextFull:
      "This conversation is too long for this model. Start a new thread, or pick a model with a larger context.",
    notFinished: "I couldn’t finish that response.",
    interrupted: "The response was interrupted before it finished.",
    reconnecting: "Connection lost — reconnecting…",
    reconnectingLabel: "Reconnecting to the agent stream",
  },
  /** Platform diagnostics, by their stable `code`; `unknown` covers codes added later. */
  diagnostics: {
    step_limit_reached:
      "I reached the step limit before producing a final answer. Ask me to continue and I can use the work above as context.",
    output_limit_reached:
      "I ran out of room before finishing this answer. Ask me to continue, or lower the reasoning level.",
    workspace_not_saved: "The files couldn’t be saved when this response ended.",
    unknown: "Something went wrong during this response.",
  } satisfies Record<AgentRunDiagnosticCode | "unknown", string>,
  activity: {
    /** Under a call whose output was saved as a file: it opens the whole output. */
    fullOutput: "Full output",
    /** The saved output's name in the viewer: `bash output.txt`. */
    savedOutputName: (tool: string, extension: string) => `${tool} output${extension}`,
    thinking: "Thinking",
    working: "Working",
    workingThroughIt: "Working through it",
    closerLook: "Taking a closer look",
    checkingDetails: "Checking the details",
    stillWorking: "Still working",
    still: (label: string) => `Still ${lowercaseFirst(label)}`,
    using: (tool: string) => `Using ${tool}`,
    messagingAgent: "Writing to a sub-agent",
    messagingNamedAgent: (key: string) => `Messaging ${key}`,
    toldAgent: (key: string, text: string) => `Told ${key}: ${text}`,
    toldAgentShort: (key: string) => `Told ${key}`,
    answeredAgent: (key: string, text: string) => `Answered ${key}: ${text}`,
    answeredAgentShort: (key: string) => `Answered ${key}`,
    agentAsks: (key: string, text: string) => `${key} asks: ${text}`,
    messageAgentFailed: (key: string) => `Could not message ${key}`,
    reasoning: "Reasoning",
    steps: (steps: number) => count(steps, "step"),
    latest: "Latest",
    searchFailedHint: "Web search failed. See work details.",
    noSources: "No sources found.",
    running: "running",
    input: "Input",
    output: "Output",
    details: "Details",
    toolFailed: "The tool call failed.",
  },
  /** The sub-agents the Agent delegated to, each a card in its reply. */
  delegation: {
    card: (title: string) => `Sub-agent: ${title}`,
    group: "Sub-agents of this reply",
    count: (agents: number) => count(agents, "sub-agent"),
    working: (agents: number) => `${number(agents)} working`,
    waitingOn: (agents: number, name: string) => `${number(agents)} waiting for ${name}`,
    waitingOthers: (agents: number) => `${number(agents)} waiting`,
    later: (agents: number) =>
      agents === 1 ? "1 continues later" : `${number(agents)} continue later`,
    done: (agents: number) => `${number(agents)} finished`,
    failed: (agents: number) => `${number(agents)} failed`,
    stopped: (agents: number) => `${number(agents)} stopped`,
    states: {
      starting: "Starting…",
      working: "Working…",
      asking: "Asking the agent",
      approval: "Waiting for your approval",
      approvalOther: (name: string) => `Waiting for ${name}'s approval`,
      approvalAnyone: "Waiting for approval",
      answer: "Waiting for your answer",
      answerAnyone: "Waiting for an answer",
      resume: "Decided · continues when the agent resumes",
      done: "Finished",
      failed: "Failed",
      stopped: "Stopped",
      stopping: "Stopping…",
      ended: {
        superseded: "Didn't continue · a new message moved on first",
        expired: "Didn't continue · the request expired",
        stopped: "Didn't continue · the reply was stopped",
        replaced: "Replaced by a newer sub-agent",
      },
      timeout: "Ran out of time",
      unknown: "Delegated",
    },
    /** A sub-agent's question its turn ended on while it held a call: the decision continued it. */
    noAnswer: "It went on without an answer, once the approval was decided.",
    close: "Close",
    viewRequest: "See its request below",
    stepsLater: "At work. Its steps show here once it finishes.",
    stop: "Stop",
    stopLabel: (title: string) => `Stop ${title}`,
    stopFailed: "Couldn't stop it. Try again.",
    made: "Files it made",
    given: "Files it was given",
    continued: {
      approval: "Continued after the decision",
      answer: "Continued with the answer",
    },
    noWork: "Nothing to show yet.",
    loadingWork: "Loading its work…",
    loadFailed: "Couldn't load its work.",
    elsewhere: "Its work is in the original conversation.",
    tiers: { light: "Fast", standard: "Balanced", heavy: "Thorough" },
    seconds: (seconds: number) => `${number(seconds)}s`,
    minutes: (minutes: number, seconds: number) =>
      seconds === 0 ? `${number(minutes)}m` : `${number(minutes)}m ${number(seconds)}s`,
    hours: (hours: number, minutes: number) => `${number(hours)}h ${number(minutes)}m`,
    delegating: (key: string) => `Delegating to ${key}`,
    delegated: (key: string) => `Delegated to ${key}`,
    delegatingCount: (agents: number) =>
      agents === 1 ? "Delegating to a sub-agent" : `Delegating to ${count(agents, "sub-agent")}`,
    spawnFailed: (key: string) => `Couldn't delegate to ${key}`,
    waitingFor: (key: string) => `Waiting for ${key}`,
    waitingForCount: (agents: number) => `Waiting for ${count(agents, "sub-agent")}`,
    heardFrom: (key: string) => `Heard back from ${key}`,
    heardFromCount: (agents: number) => `Heard back from ${count(agents, "sub-agent")}`,
    waitFailed: "Couldn't wait for the sub-agents",
    stoppingAgent: (key: string) => `Stopping ${key}`,
    stoppedAgent: (key: string) => `Stopped ${key}`,
    stopAgentFailed: (key: string) => `Couldn't stop ${key}`,
    askedAgent: (question: string) => `Asked the agent: ${question}`,
    /** The reply's line: the sub-agents by name, and how they stand. */
    line: {
      names: (names: readonly string[]) =>
        names.length <= 1
          ? (names[0] ?? "")
          : names.length <= 3
            ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
            : `${names.slice(0, 2).join(", ")} and ${number(names.length - 2)} others`,
      starting: (agents: number): string => (agents === 1 ? "is starting" : "are starting"),
      working: (agents: number): string => (agents === 1 ? "is working" : "are working"),
      asking: (agents: number): string =>
        agents === 1 ? "is asking the agent" : "are asking the agent",
      approval: (agents: number): string =>
        agents === 1 ? "needs your approval" : "need your approval",
      answer: (agents: number): string =>
        agents === 1 ? "has a question for you" : "have a question for you",
      waitingOn: (agents: number, name: string): string =>
        `${agents === 1 ? "is" : "are"} waiting for ${name}`,
      waiting: (agents: number): string => (agents === 1 ? "is waiting" : "are waiting"),
      later: (agents: number): string => (agents === 1 ? "continues later" : "continue later"),
      done: (_agents: number): string => "finished",
      failed: (_agents: number): string => "couldn't finish",
      stopped: (agents: number): string => (agents === 1 ? "was stopped" : "were stopped"),
    },
    /** The panel that lists a reply's sub-agents and opens each one's thread. */
    panel: (agents: number) => count(agents, "sub-agent"),
    back: "All sub-agents",
    task: "Its task",
    open: (names: string) => `Open ${names}`,
  },
  web: {
    searching: "Searching the web",
    searched: "Searched the web",
    searchFailed: "Web search failed",
    searchError: "The search could not be completed.",
    reviewingResults: "Reviewing web results",
    continuingAfterFailure: "Continuing after a web search failed",
    results: (results: number) => count(results, "result"),
    webPage: "web page",
    reading: (domain: string) => `Reading ${domain}`,
    /** A page read to answer a question about it. */
    asking: (domain: string) => `Asking ${domain}`,
    read: (domain: string) => `Read ${domain}`,
    reviewing: (domain: string) => `Reviewing ${domain}`,
    readFailed: (domain: string) => `Could not read ${domain}`,
    pageError: "The page could not be read.",
    redirectedTo: (domain: string) => `Redirected to ${domain}`,
    answerFailed: "No answer came back. Here is how the page begins.",
    /** Under an answer that reached its length limit. */
    answerTruncated: "The answer stopped at its length limit and may be incomplete.",
    /** Beside the size of a page that was too large to read whole. */
    truncated: "truncated",
    noPageText: "No page text was returned.",
    openPage: "Open page",
    newTab: " (opens in a new tab)",
    sources: "Web search sources",
    sourcesFound: (sources: number) => `${count(sources, "source")} found`,
    viewSource: (title: string, domain: string) => `View source: ${title} (${domain})`,
    closeSource: "Close source preview",
    openSource: "Open source",
    moreSources: (more: number) => `Show ${number(more)} more ${more === 1 ? "source" : "sources"}`,
    moreSourcesChip: (more: number) => `+${count(more, "source")}`,
  },
  /** The view_file tool, for a file the agent looked at (`name` may be empty). */
  modelMedia: {
    from: (names: string) => `From ${names}`,
    openImage: "Open image",
    play: "Play",
    pause: "Pause",
    expired: "This result is no longer available.",
    more: "Show more",
    less: "Show less",
  },
  viewFile: {
    title: (name: string) => `Viewed ${name || "a file"}`,
    running: (name: string) => `Viewing ${name || "a file"}`,
    failed: (name: string) => `Couldn't view ${name || "a file"}`,
    open: (name: string) => `Open ${name}`,
  },
  /** The Agent's questions to the user, from its `ask` tool. */
  questions: {
    card: (count: number): string =>
      count === 1 ? "The agent's question" : "The agent's questions",
    asked: "Asked you",
    /** For someone who reads the conversation but cannot answer in it. */
    waiting: "Waiting for an answer",
    running: "Asking you",
    send: "Send answer",
    sending: "Sending…",
    pickAny: "Pick any",
    typeAnswer: "Type an answer",
    typeOther: "Or type another answer",
    somethingElse: "Something else…",
    next: "Next question",
    back: "Previous question",
    step: (step: number, total: number): string => `Question ${step} of ${total}`,
    /** Close the question, to reply in the composer instead. */
    dismiss: "Reply in chat",
  },
  /** The edit tool, for a change to part of a file (`name` may be empty). */
  edit: {
    title: (name: string) => `Edited ${name || "a file"}`,
    running: (name: string) => `Editing ${name || "a file"}`,
    failed: (name: string) => `Couldn't edit ${name || "a file"}`,
  },
  /** The write tool, for a file created or replaced whole (`name` may be empty). */
  write: {
    created: (name: string) => `Created ${name || "a file"}`,
    replaced: (name: string) => `Rewrote ${name || "a file"}`,
    running: (name: string) => `Writing ${name || "a file"}`,
    failed: (name: string) => `Couldn't write ${name || "a file"}`,
    lines: (lines: number) => count(lines, "line"),
  },
  /** The read tool, for a file (`name` may be empty), a skill reference, or a skill guide. */
  read: {
    file: {
      title: (name: string) => `Read ${name || "a file"}`,
      running: (name: string) => `Reading ${name || "a file"}`,
      failed: (name: string) => `Couldn't read ${name || "a file"}`,
    },
    reference: {
      title: (name: string) => `Read the ${name} reference`,
      running: (name: string) => `Reading the ${name} reference`,
      failed: (name: string) => `Couldn't read the ${name} reference`,
    },
    guide: {
      title: (name: string) => `Read the ${name} guide`,
      running: (name: string) => `Reading the ${name} guide`,
      failed: (name: string) => `Couldn't read the ${name} guide`,
    },
    /** A file of the user's memory, or of the project's when `project`. */
    /** A folder the agent listed. */
    directory: {
      title: (name: string) => `Listed ${name || "a folder"}`,
      running: (name: string) => `Listing ${name || "a folder"}`,
      failed: (name: string) => `Couldn't list ${name || "a folder"}`,
    },
    entries: (entries: number) => count(entries, "entry", "entries"),
    memory: {
      title: (project: boolean): string => (project ? "Read project memory" : "Read memory"),
      running: (project: boolean): string =>
        project ? "Reading project memory" : "Reading memory",
      failed: (project: boolean): string =>
        project ? "Couldn't read project memory" : "Couldn't read memory",
    },
    error: "The file could not be read.",
    emptyFile: "This file is empty.",
    noContent: "No file content was returned.",
    empty: "empty",
    line: (line: number) => `line ${line}`,
    lines: (start: number, end: number) => `lines ${start}–${end}`,
    moreAvailable: (range: string) => `${range} · more available`,
  },
  /**
   * The glob and grep tools: files found by name, and text searched for in them. A search reads
   * as the shell's ("Searched files"), however it ran.
   */
  search: {
    found: (files: number) => (files === 0 ? "No files found" : `Found ${count(files, "file")}`),
    /** More files match than the ones listed. */
    foundMore: (files: number) => `Found ${number(files)}+ files`,
    looked: "Looked for files",
    looking: "Looking for files",
    lookFailed: "Couldn't look for files",
    /** `term` is the pattern, when it reads as words. */
    searchedFor: (term: string) => `Searched for “${term}”`,
    searched: "Searched files",
    searching: "Searching files",
    searchFailed: (term?: string) =>
      term ? `Couldn't search for “${term}”` : "Couldn't search files",
    /** A search in the user's memory, or in the project's when `project`. */
    memory: {
      title: (project: boolean): string =>
        project ? "Searched project memory" : "Searched memory",
      running: (project: boolean): string =>
        project ? "Searching project memory" : "Searching memory",
      failed: (project: boolean): string =>
        project ? "Couldn't search project memory" : "Couldn't search memory",
    },
    /** A search in the Agent's guides, or in one of them when it has a `name`. */
    guide: {
      title: (name: string) => (name ? `Searched the ${name} guide` : "Searched the guides"),
      running: (name: string) => (name ? `Searching the ${name} guide` : "Searching the guides"),
      failed: (name: string) =>
        name ? `Couldn't search the ${name} guide` : "Couldn't search the guides",
    },
    ontology: {
      title: "Searched the ontology",
      running: "Searching the ontology",
      failed: "Couldn't search the ontology",
    },
    term: (term: string) => `“${term}”`,
    files: (files: number) => (files === 0 ? "no files" : count(files, "file")),
    moreFiles: (files: number) => `${number(files)}+ files`,
    matches: (matches: number, files: number) =>
      `${count(matches, "match", "matches")} in ${count(files, "file")}`,
    moreMatches: (matches: number) => `${number(matches)}+ matches`,
    noMatches: "no matches",
    /** Under a file's lines, the ones it holds past them. */
    moreInFile: (matches: number) => `${count(matches, "more match", "more matches")} in this file`,
    noFiles: "No file matches this search.",
    noLines: "No line matches this search.",
    truncatedFiles: (files: number) => `Only the first ${number(files)} files are listed.`,
    truncatedMatches: (lines: number) =>
      `Only the first ${number(lines)} matching lines are shown. More files match.`,
    incomplete: "The search stopped before it looked everywhere, so some results may be missing.",
    error: "The search could not run.",
    /** Before the folder a search looked in. */
    in: (path: string) => `in ${path}`,
  },
  /** Headlines of the agent's shell commands: past tense when done, progressive while running. */
  bash: {
    preparing: "Preparing a command",
    /** Beside a command stopped at its timeout, which reads otherwise as a plain failure. */
    timedOut: (duration: string) => `timed out after ${duration}`,
    steps: {
      title: (steps: number) => `Ran ${count(steps, "step")}`,
      running: (steps: number) => `Running ${count(steps, "step")}`,
    },
    skillReference: {
      title: (name: string) => `Read the ${name} reference`,
      running: (name: string) => `Reading the ${name} reference`,
    },
    skillGuide: {
      title: (name: string) => `Read the ${name} guide`,
      running: (name: string) => `Reading the ${name} guide`,
    },
    skill: { title: "Read the skill guide", running: "Reading the skill guide" },
    writeFile: {
      title: (kind: string) => `Created ${kind}`,
      running: (kind: string) => `Creating ${kind}`,
    },
    fileKinds: {
      html: "an HTML file",
      json: "a JSON file",
      markdown: "a Markdown file",
      data: "a data file",
      file: "a file",
    },
    editFiles: { title: "Edited files", running: "Editing files" },
    searchFiles: { title: "Searched files", running: "Searching files" },
    runTests: { title: "Ran tests", running: "Running tests" },
    createFolder: { title: "Created a folder", running: "Creating a folder" },
    copyFiles: { title: "Copied files", running: "Copying files" },
    moveFiles: { title: "Moved files", running: "Moving files" },
    inspectFiles: { title: "Inspected files", running: "Inspecting files" },
    workspaceLocation: {
      title: "Checked the workspace location",
      running: "Checking the workspace location",
    },
    readFile: { title: "Read a file", running: "Reading a file" },
    command: { title: "Ran a command", running: "Running a command" },
    help: {
      title: (subject: string) => `Checked ${subject}`,
      running: (subject: string) => `Checking ${subject}`,
    },
    helpSubjects: {
      objects: "how to work with project data",
      ontology: "the project data model",
      telemetry: "how to work with telemetry",
      actions: "available actions",
      workflows: "available workflows",
      files: "how to work with files",
      project: "project information",
      other: "available project operations",
    },
    version: { title: "Checked the Sixb version", running: "Checking the Sixb version" },
    doctor: { title: "Checked the agent runtime", running: "Checking the agent runtime" },
    runContext: { title: "Read the run context", running: "Reading the run context" },
    history: {
      title: "Read the earlier conversation",
      running: "Reading the earlier conversation",
    },
    historyMessage: {
      title: (seq: string) => `Read message ${seq}`,
      running: (seq: string) => `Reading message ${seq}`,
    },
    historySearch: {
      title: "Searched your earlier conversations",
      running: "Searching your earlier conversations",
    },
    historyQuery: (text: string) => `“${text}”`,
    earlierConversation: {
      title: "Read an earlier conversation",
      running: "Reading an earlier conversation",
    },
    earlierMessage: {
      title: (seq: string) => `Read message ${seq} of an earlier conversation`,
      running: (seq: string) => `Reading message ${seq} of an earlier conversation`,
    },
    ontology: { title: "Explored the ontology", running: "Exploring the ontology" },
    objectType: {
      title: (type: string) => `Inspected the ${type || "object"} type`,
      running: (type: string) => `Inspecting the ${type || "object"} type`,
    },
    inspectObject: {
      title: (object: string) => `Inspected ${object || "object"}`,
      running: (object: string) => `Inspecting ${object || "object"}`,
    },
    queriedObjects: "Queried objects",
    foundObjects: (found: number, type: string) =>
      `Found ${count(found, type || "object", plural(type || "object"))}`,
    lookingUp: (type: string) => `Looking up ${plural(type || "object")}`,
    queryExample: { title: "Read a query example", running: "Reading a query example" },
    countObjects: {
      title: (type: string) => `Counted ${plural(type || "object")}`,
      running: (type: string) => `Counting ${plural(type || "object")}`,
    },
    exists: { title: "Checked for matches", running: "Checking for matches" },
    facets: { title: "Broke down the data", running: "Breaking down the data" },
    links: {
      title: (object: string) => `Read links for ${object || "an object"}`,
      running: (object: string) => `Reading links for ${object || "an object"}`,
    },
    latestTelemetry: {
      title: (property: string) => `Read latest ${property || "telemetry"}`,
      running: (property: string) => `Reading latest ${property || "telemetry"}`,
    },
    telemetryHistory: {
      title: (property: string) => `Read ${property || "telemetry"} history`,
      running: (property: string) => `Reading ${property || "telemetry"} history`,
    },
    telemetryQuery: { title: "Compared telemetry series", running: "Comparing telemetry series" },
    listActions: { title: "Listed available actions", running: "Listing available actions" },
    inspectAction: {
      title: (action: string) => `Inspected the ${action || "action"} action`,
      running: (action: string) => `Inspecting the ${action || "action"} action`,
    },
    heldForApproval: "Waiting for approval",
    requestAction: {
      title: (action: string) => `Ran the ${action || "requested"} action`,
      running: (action: string) => `Running the ${action || "requested"} action`,
    },
    actionRun: {
      checked: "Checked an action run",
      checking: "Checking the action run",
      succeeded: (action: string) => `${capitalize(action) || "Action"} succeeded`,
      failed: (action: string) => `${capitalize(action) || "Action"} failed`,
      /** On a branch: the run's writeback was simulated. */
      simulatedWriteback: "simulated writeback",
    },
    listActionRuns: { title: "Listed action runs", running: "Listing action runs" },
    listWorkflows: { title: "Listed workflows", running: "Listing workflows" },
    inspectWorkflow: {
      title: (workflow: string) => `Inspected the ${workflow || "workflow"} workflow`,
      running: (workflow: string) => `Inspecting the ${workflow || "workflow"} workflow`,
    },
    startWorkflow: {
      title: (workflow: string) => `Started the ${workflow || "requested"} workflow`,
      running: (workflow: string) => `Starting the ${workflow || "requested"} workflow`,
    },
    listWorkflowRuns: { title: "Listed workflow runs", running: "Listing workflow runs" },
    workflowRun: { title: "Checked a workflow run", running: "Checking a workflow run" },
    listDatasets: { title: "Listed datasets", running: "Listing datasets" },
    inspectDataset: {
      title: (dataset: string) => `Inspected the ${dataset || "requested"} dataset`,
      running: (dataset: string) => `Inspecting the ${dataset || "requested"} dataset`,
    },
    datasetVersions: {
      title: (dataset: string) => `Listed versions of the ${dataset || "requested"} dataset`,
      running: (dataset: string) => `Listing versions of the ${dataset || "requested"} dataset`,
    },
    datasetRows: {
      title: (dataset: string) => `Read rows of the ${dataset || "requested"} dataset`,
      running: (dataset: string) => `Reading rows of the ${dataset || "requested"} dataset`,
    },
    listSyncs: { title: "Listed syncs", running: "Listing syncs" },
    inspectSync: {
      title: (sync: string) => `Inspected the ${sync || "requested"} sync`,
      running: (sync: string) => `Inspecting the ${sync || "requested"} sync`,
    },
    listSyncRuns: { title: "Listed sync runs", running: "Listing sync runs" },
    listPipelines: { title: "Listed pipelines", running: "Listing pipelines" },
    inspectPipeline: {
      title: (pipeline: string) => `Inspected the ${pipeline || "requested"} pipeline`,
      running: (pipeline: string) => `Inspecting the ${pipeline || "requested"} pipeline`,
    },
    listPipelineRuns: { title: "Listed pipeline runs", running: "Listing pipeline runs" },
    pipelineRun: { title: "Checked a pipeline run", running: "Checking a pipeline run" },
    upload: { title: "Uploaded a file", running: "Uploading a file" },
    download: { title: "Downloaded a file", running: "Downloading a file" },
    checkArtifact: { title: "Checked an artifact", running: "Checking an artifact" },
    lookUpArtifacts: { title: "Looked up artifacts", running: "Looking up artifacts" },
    models: { title: "Checked the available models", running: "Checking the available models" },
    askModel: { title: "Asked another model", running: "Asking another model" },
    makeImage: {
      title: (images: number) => (images > 1 ? `Made ${number(images)} images` : "Made an image"),
      running: (images: number) =>
        images > 1 ? `Making ${number(images)} images` : "Making an image",
    },
    editImage: {
      title: (images: number) =>
        images > 1 ? `Made ${number(images)} versions of an image` : "Edited an image",
      running: (images: number) =>
        images > 1 ? `Making ${number(images)} versions of an image` : "Editing an image",
    },
    makeSpeech: { title: "Created a voice clip", running: "Creating a voice clip" },
    transcribe: { title: "Transcribed audio", running: "Transcribing audio" },
    reopenCall: { title: "Opened an earlier result", running: "Opening an earlier result" },
    project: { title: "Read project info", running: "Reading project info" },
    api: { title: "Called the Sixb API", running: "Calling the Sixb API" },
    sixbCommand: { title: "Ran a Sixb command", running: "Running a Sixb command" },
    /** Steps on the user's memory, or on the project's when `project`. */
    memorySave: {
      title: (project: boolean): string =>
        project ? "Saved to project memory" : "Saved to memory",
      running: (project: boolean): string =>
        project ? "Saving to project memory" : "Saving to memory",
    },
    memorySaveFailed: {
      title: (project: boolean): string =>
        project ? "Couldn't save to project memory" : "Couldn't save to memory",
      running: (project: boolean): string =>
        project ? "Saving to project memory" : "Saving to memory",
    },
    memoryConflict: {
      title: (project: boolean): string =>
        project ? "Found newer project memory to merge" : "Found newer memory to merge",
      running: (project: boolean): string =>
        project ? "Saving to project memory" : "Saving to memory",
    },
    memoryRead: {
      title: (project: boolean): string => (project ? "Read project memory" : "Read memory"),
      running: (project: boolean): string =>
        project ? "Reading project memory" : "Reading memory",
    },
    memoryEdit: {
      title: (project: boolean): string => (project ? "Updated project memory" : "Updated memory"),
      running: (project: boolean): string =>
        project ? "Updating project memory" : "Updating memory",
    },
    memoryPull: { title: "Checked memory", running: "Checking memory" },
    counts: {
      objectTypes: (types: number) => count(types, "object type"),
      objects: (objects: number) => count(objects, "object"),
      links: (links: number) => count(links, "link"),
      points: (points: number) => count(points, "point"),
      actions: (actions: number) => count(actions, "action"),
      runs: (runs: number) => count(runs, "run"),
      workflows: (workflows: number) => count(workflows, "workflow"),
      series: (series: number) => `${number(series)} series`,
      properties: (properties: number) => count(properties, "property", "properties"),
    },
    number: (value: number) => number(value),
    yes: "Yes",
    no: "No",
    queued: "queued",
    statuses: {
      queued: "queued",
      running: "running",
      succeeded: "succeeded",
      failed: "failed",
      cancelled: "cancelled",
    },
    moreLines: (lines: number) => `… ${count(lines, "more line", "more lines")}`,
  },
  /** Native views of shell command results. */
  results: {
    noMatchingObjects: "No matching objects.",
    noEarlierConversations: "No earlier conversation matched.",
    untitledConversation: "Untitled conversation",
    sharedConversation: "Shared",
    noBreakdown: "No breakdown available.",
    noReadings: "No readings.",
    noSeries: "No series returned.",
    series: (index: number) => `Series ${index}`,
    properties: "Properties",
    links: "Links",
    actions: "Actions",
    queuedAgo: (time: string) => `queued ${time}`,
    startedAgo: (time: string) => `started ${time}`,
    finishedAgo: (time: string) => `finished ${time}`,
    onSubject: (subject: string) => `on ${subject}`,
    actionFailed: "The action failed.",
    /** On a branch: the run's writeback was simulated. */
    writebackSimulated: "Simulated writeback",
    inputs: "Inputs",
    noOutput: "No output.",
    outputTruncated: "Output truncated.",
    noItems: "No items returned.",
    item: (index: number) => `Item ${index}`,
    low: (value: string) => `low ${value}`,
    high: (value: string) => `high ${value}`,
    showing: (shown: number, total: number) => `Showing ${number(shown)} of ${number(total)}`,
    results: (results: number) => count(results, "result"),
    moreAvailable: "more available",
    items: (items: number) => count(items, "item"),
    value: "value",
    command: "Command",
    output: "Output",
    error: "Error",
    details: "Details",
    viewRaw: "View raw",
    hideRaw: "Hide raw",
    commandFailed: "The command failed.",
  },
  artifacts: {
    dialogTitle: "Artifact",
    dialogDescription: "View an artifact or file from this conversation.",
    canvasDescription: "View an artifact or file while you keep using the assistant.",
    list: (total: number) =>
      total === 1
        ? "1 artifact in this conversation"
        : `${number(total)} artifacts in this conversation`,
    all: "All artifacts",
    /** A publish, by the title it names (`title` may be empty). */
    publishing: (title: string) => `Publishing ${title || "an artifact"}`,
    published: (title: string) => `Published ${title || "an artifact"}`,
    /** A publish whose command kept its result elsewhere: it does not say how it went. */
    publishRan: (title: string) => `Ran publish${title ? ` for ${title}` : ""}`,
    publishFailed: (title: string) => `Couldn't publish ${title || "an artifact"}`,
    /** A publish that changes an artifact that was there before. */
    updating: (title: string) => `Updating ${title || "an artifact"}`,
    updated: (title: string) => `Updated ${title || "an artifact"}`,
    updateFailed: (title: string) => `Couldn't update ${title || "an artifact"}`,
    /** A pull, which brings an artifact's files to the agent to read or change. */
    opening: (title: string) => `Opening ${title || "an artifact"}`,
    opened: (title: string) => `Opened ${title || "an artifact"}`,
    openFailed: (title: string) => `Couldn't open ${title || "an artifact"}`,
    /** A revised artifact whose structure stayed as it was: what changed is within it. */
    changed: "Updated",
    open: (title: string) => `Open ${title}`,
    /** Names the list of what one response published. */
    cards: "Published in this response",
    close: "Close",
    /** The panel's row of open artifacts, files and sub-agents, and its actions. */
    tabs: "Open artifacts",
    closeTab: (title: string) => `Close ${title}`,
    add: "Open another",
    inConversation: "In this conversation",
  },
  memory: {
    /** Closes a turn once per save, before what the save says the agent remembered. */
    saved: (project: boolean): string => (project ? "Saved to project memory" : "Saved to memory"),
  },
  sandbox: {
    title: "The agent was interrupted",
    description: "Its work stopped before it could be saved.",
    recreateFailed: "Couldn't start over. Reload the page and try again.",
    recreating: "Starting over…",
    startFresh: "Start over without the files",
    confirmTitle: "Start over without the files?",
    confirmDescription:
      "The agent will go on without the files it made in this conversation. Your messages and published attachments stay.",
    cancel: "Cancel",
    create: "Start over",
    ownerOnly: (owner: string) => `Only ${owner} can choose how this conversation goes on.`,
    resume: "Pick up where it left off",
    resuming: "Picking up…",
    resumeHint: "Its files are kept, but its last change may be unfinished.",
    resumeFailed:
      "Couldn't pick up where it left off. Reload the page and try again, or start over without the files.",
    answeredTitle: "What to do with the files",
    answeredDescription:
      "The answer above is complete. Go on with the files as they are, or start over without them.",
    keepFiles: "Go on with these files",
    keepingFiles: "Going on…",
  },
  /** A command the agent runs in the background, as its card and its calls read. */
  background: {
    card: (command: string) => `Background command: ${command}`,
    starting: "Starting in the background",
    running: "Running",
    waiting: "the agent waits for it",
    reading: "the agent reads it",
    stopping: "Stopping…",
    exited: (code: number) => (code === 0 ? "Exited · code 0" : `Failed · exit code ${code}`),
    stopped: "Stopped",
    stoppedWithTurn: "Stopped as its turn ended",
    stoppedWithSixb: "Stopped as sixb quit",
    unknown: "Last seen running",
    unreachable: "Last seen running · sixb is closed there",
    stop: "Stop",
    stopHint: "Stop it, and everything it started",
    stopFailed: "Could not stop it: it may have ended. Try again.",
    output: "Output",
    lines: (lines: number) => count(lines, "line"),
    earlierOutput: (path: string) => `Earlier output is in ${path}`,
    rows: {
      start: { title: "Started in the background", running: "Starting in the background" },
      read: { title: "Checked a background command", running: "Checking a background command" },
      wait: {
        title: "Waited for a background command",
        running: "Waiting for a background command",
      },
      stop: { title: "Stopped a background command", running: "Stopping a background command" },
    },
  },
  /** A conversation that runs on its owner's computer, as its owner sees it. */
  computer: {
    online: "available",
    offline: "not available",
    /** Its folder isn't open on its computer: nothing waits for it. */
    folderUnavailable: (folder: string, computer: string) =>
      `${folder} isn't available on ${computer} right now. Open Sixb there to continue, or continue in the cloud.`,
    /** Its folder isn't open on its computer, and a message waits for it. */
    messageWaiting: (folder: string, computer: string) =>
      `Your message is waiting for ${folder} on ${computer}. Open Sixb there, or continue in the cloud.`,
    noFolder:
      "This conversation has no folder yet. Choose one from the menu at the top, or continue in the cloud.",
    /** In a desktop app, about a conversation of this computer's. */
    offlineHere: (folder: string) =>
      `Messages from the app don't run in ${folder} on this computer yet.`,
    runHere: "Run them here",
    waitingFor: (computer: string) => `Waiting for ${computer}`,
    /** Where a new conversation runs, in a desktop app. */
    placeTitle: "Where this conversation runs",
    placeChip: (place: string, status: string | null) =>
      `Runs in ${place}${status ? `, ${status}` : ""}. Change where it runs`,
    noFolderChip: "No folder yet. Choose where this conversation runs",
    cloud: "Cloud",
    cloudDescription: "Runs even when your computers are off",
    thisComputer: "This computer",
    checkingComputers: "Checking connected computers…",
    noComputers:
      "None of your computers is connected. Open Sixb on one to move this conversation there.",
    offlineLabel: "Offline",
    offlineMenuHint: "Not available right now. Messages wait for it, or choose another place.",
    chooseFolder: "Choose a folder…",
    chooseFolderShort: "Choose a folder",
    forgetFolder: (folder: string) => `Stop running messages in ${folder}`,
    continueInCloud: "Continue in the cloud",
    moving: "Moving…",
    moveFailed: "Could not move it to the cloud. Try again.",
    moveSwitchFailed: "Could not switch where this conversation runs. Try again.",
    moveBusy:
      "A reply is in progress or waiting for approval. Stop it or answer the request, then try again.",
    moveWhileRunning: "A reply is in progress. Stop it or let it finish to move this conversation.",
    moveWhileApproval:
      "A request is waiting for approval. You can move this conversation once it's decided.",
    confirmTitle: "Run your waiting message in the cloud?",
    confirmDescription: (folder: string | null) =>
      folder
        ? `In the cloud, the agent won't see the files in ${folder}. You can move the conversation back once ${folder} is available again.`
        : "In the cloud, the agent won't see the computer's files. You can move the conversation back once it's available again.",
    confirmAction: "Run in the cloud",
    cancel: "Cancel",
    /** A folder on a computer, in running text. */
    placeOn: (folder: string, computer: string) => `${folder} on ${computer}`,
    cloudPlace: "the cloud",
    movedToCloud: (from: string | null) =>
      from
        ? `Moved to the cloud. The files in ${from} stay behind.`
        : "Moved to the cloud. The computer's files stay behind.",
    movedToFolder: (place: string) => `Moved to ${place}. The cloud's files stay behind.`,
    /** For someone the conversation is shared with, who isn't shown its folders. */
    movedToComputer: (owner: string | null) =>
      `Moved to ${owner ? `${owner}'s computer` : "the computer"}. The cloud's files stay behind.`,
    movedBetweenFolders: (folder: string, from: string) =>
      `Moved from ${from} to ${folder}. The files in ${from} stay behind.`,
    movedElsewhere: (place: string | null) =>
      `Moved to ${place ?? "another folder"}. Earlier files stay where they were.`,
    /** A fork's first turn, in a workspace of its own. */
    continuedIn: (place: string) =>
      `Continued in ${place}. The original conversation's files stay with it.`,
    /** A fork's first turn on a computer whose folder the reader isn't shown. */
    continuedOnComputer: (owner: string | null) =>
      `Continued on ${owner ? `${owner}'s computer` : "the computer"}. The original conversation's files stay with it.`,
  },
  /** A conversation its owner shares with other users of the project. */
  sharing: {
    share: "Share thread",
    shareShort: "Share",
    names: (names: readonly string[]) => names.join(", "),
    people: (people: number) => `${count(people, "person", "people")} in this thread`,
    shareTitle: "Share thread",
    peopleTitle: "People in this thread",
    description: "Everyone here reads the whole thread and asks the agent with their own access.",
    inThread: "In this thread",
    owner: "Owner",
    you: "You",
    remove: (name: string) => `Remove ${name}`,
    removeFailed: "Couldn't remove this person. Try again.",
    addLabel: "Add people",
    addPlaceholder: "Add people by name or email",
    addByEmail: "Add people by email",
    addMore: "Add more",
    addWithGroups: "Add people or groups",
    group: "Group",
    suggestions: "People",
    addEmail: (email: string) => `Add ${email}`,
    invalidEmail: "Enter an email address, such as colleague@example.com.",
    notFound: "No one in the project matches. Enter their email instead.",
    unstage: (name: string) => `Don't add ${name}`,
    warning:
      "They'll see the whole thread, now and later, including data the agent read with your access that they may not normally see.",
    confirm: (people: number) => `Share with ${count(people, "person", "people")}`,
    sharing: "Sharing…",
    shareRefused:
      "Couldn't add them: each must be an active member other than you, up to 50 people.",
    shareFailed: "Couldn't share this thread.",
    staged: "People to add",
    leave: "Leave thread",
    leaveTitle: "Leave this thread?",
    leaveDescription: (owner: string) =>
      `You will no longer see it or its new messages. ${owner} can add you again.`,
    leaveFailed: "Couldn't leave this thread. Try again.",
    cancel: "Cancel",
    close: "Close",
    sharedBy: (owner: string) => `${owner}'s thread`,
    /** A thread on its owner's computer: its other readers follow it, and write nothing in it. */
    onComputer: (owner: string) => `Runs on ${owner}'s computer: you can follow it here`,
    answering: (name: string) => `${name} is getting an answer…`,
    continueMine: "Continue in my own thread",
    continuing: "Copying…",
    continueHint: "A copy of the finished messages, just for you.",
    forkFailed: "Couldn't copy this thread. Try again.",
    sharedWith: (names: readonly string[]) =>
      names.length === 1
        ? `Shared with ${names[0]}`
        : names.length === 2
          ? `Shared with ${names[0]} and ${names[1]}`
          : `Shared with ${number(names.length)} people`,
    removed: (name: string) => `Removed ${name}`,
    left: "You left the thread",
    copied: "Copied to your threads",
  },
  /** What the agent may change without asking: the composer's permissions and Settings. */
  approvalModes: {
    title: "What can the agent do without asking?",
    changed: (mode: string) => `Permissions: ${mode}`,
    shortcut: "Shift+Tab in an empty message switches to the next mode",
    modes: {
      manual: {
        label: "Ask first",
        description: "Checks with you before each action or workflow.",
      },
      "accept-edits": {
        label: "Allow edits",
        description:
          "Changes your data on its own. Asks before reaching other systems or starting workflows.",
      },
      auto: {
        label: "Full access",
        description: "Runs every action and workflow without asking.",
      },
    },
    saveFailed: "Couldn't change what the agent may do. Try again.",
  },
  /** A call the agent made that waits for its requester's approval. */
  approvals: {
    card: (title: string) => `Approval request: ${title}`,
    waitingYou: "Waiting for your approval",
    waitingOther: (name: string) => `Waiting for ${name}`,
    onlyRequester: (name: string) => `Only ${name} can approve this: it runs with their access.`,
    approve: "Approve",
    approving: "Approving…",
    deny: "Deny",
    denying: "Denying…",
    alwaysAllow: "Always allow",
    /** "Always allow" on a call that reaches outside the app, which lets every such call run. */
    alwaysAllowAll: "Allow all from now on",
    alwaysAllowHint: (mode: string) => `Approves this, then sets this conversation to “${mode}”`,
    alwaysAllowAlso: (others: number) =>
      `Also approves ${count(others, "other request")} waiting in this reply.`,
    modeRaised: (mode: string) => `This conversation is now set to “${mode}”.`,
    approved: "Approved",
    running: "Running…",
    failed: "Approved, but it failed",
    notRun: "Approved, but it didn't run",
    authorityLost: "The sign-in that asked for it ended before it could run. Ask the agent again.",
    denied: "Denied",
    superseded: "Set aside",
    supersededDetail: "Didn't run: a newer message came first.",
    cancelled: "Stopped",
    cancelledDetail: "The answer was stopped. It didn't run.",
    expired: "Expired",
    expiredDetail: (days: number) => `Nobody decided within ${count(days, "day")}. It didn't run.`,
    askedForApproval: "Asked for approval",
    fromSubagent: (name: string) => `From ${name}`,
    effects: {
      ontology: "Only changes records in this app",
      writeback: "Also updates the system this record comes from",
      external: "Also acts outside this app",
      workflow: (name: string) => `Starts the ${name} workflow`,
      /** On a branch, where a writeback answers with a simulated reply. */
      simulated: "Its writeback is simulated on this branch: the real system isn't called",
    },
    noInput: "No details to review",
    stopWaiting: "Stop waiting",
    stoppingWaiting: "Stopping…",
    stopWaitingHint: "Sets aside every request this reply waits on. It won't continue.",
    stopFailed: "Couldn't stop waiting. Try again.",
    resume: {
      retrying: "The agent continues as soon as it can.",
      refused: "The agent couldn't continue. Send a message to pick up from here.",
    },
    failures: {
      expired: "This request expired before you decided. Ask the agent again.",
      decided: "This request was already decided.",
      failed: "Couldn't record your decision. Try again.",
    },
    composerPlaceholder: "Approve above, or reply instead",
    setsAside: (name: string) => `Sending now sets aside ${name}'s request waiting for approval.`,
    waitingThreads: (waiting: number) => `${count(waiting, "thread")} waiting for your approval`,
    threadWaiting: "Waiting for you",
  },
  /** Someone else's conversation, read with can.observe(agent.threads). */
  observed: {
    readOnly:
      "Read-only. You see everything the agent showed in this conversation, whatever your own permissions.",
    empty: "This conversation has no messages.",
    loadFailed: "Could not load this conversation.",
    responding: "The agent is answering. New messages appear when they are saved.",
  },
} satisfies MessageTree

export type AgentMessages = typeof en
