import {
  CLI_LIMITS,
  DEFAULT_LIST_ORDER,
  DEFAULT_OBJECT_ORDER_BY,
  DEFAULT_TELEMETRY_ORDER,
} from "../policies"

const HELP_INTRO = `Sixb CLI

Usage:
  sixb <command> [options]

API commands print JSON. In a terminal, login, profile, status, tokens, service-accounts, shares,
branches, and preview print summaries and tables instead; --json or SIXB_OUTPUT=json keeps JSON.
Help, version, and examples print text. Downloads write to --output and emit a JSON receipt.`

const DISCOVERY_COMMANDS = `Discovery:
  sixb status                         Check API connection, project, and runtime
  sixb project show                   Show project metadata
  sixb ontology list                  Compact visible type and relationship catalog
  sixb ontology get <type>            Inspect one object type, properties, links, and actions`

const API_COMMANDS = `Objects:
  sixb objects inspect <type> <id>    Inspect an object and its related graph in one command
  sixb objects list [options]         Browse materialized objects
  sixb objects get <type> <id>...     Exact lookup through opaque object references
  sixb objects get-by <type> <property> <value>
                                      The object holding a value of a unique property
  sixb objects search <text>          Search visible objects by id prefix and full text
  sixb objects search <text> --type <type>
                                      Semantic search through the type's vector profile
  sixb objects query --file <file|->  Execute query IR from JSON
  sixb objects count --file <file|->  Count a query without returning rows
  sixb objects exists --file <file|-> Test whether a query has a match
  sixb objects facets --file <file|-> Run a {query, facets} request
  sixb objects links <type> <id>      Read exact persisted links

Telemetry:
  sixb telemetry latest <type> <id> <property>
  sixb telemetry history <type> <id> <property> [options]
  sixb telemetry query --file <file|->

Actions and workflows:
  sixb actions list|get|request ...
  sixb action-runs list|get ...
  sixb workflows list|get|start ...
  sixb workflow-runs list|get|cancel|retry ...

Data:
  sixb datasets list|get|versions|rows ...
  sixb syncs list|get|run ...         Syncs you may run, each with its latest run
  sixb sync-runs list ...
  sixb pipelines list|get|run ...     Pipelines you may run, each with its latest run
  sixb pipeline-runs list|get ...
  sixb schedules run <schedule-id>    Run a cron schedule now
  sixb ontology retry-vectors <type>  Retry objects whose vector indexing failed

Files:
  sixb files upload|download ...

Members and access:
  sixb users search <text>            Find members by name or email
  sixb users list|get|groups ...
  sixb tokens list|create|revoke ...
  sixb service-accounts list|create|disable|tokens ...
  sixb shares list|create|revoke ...

Threads and memory:
  sixb threads list|get|messages|runs|approvals|search ...
  sixb memory get|pull|save ...

Artifacts:
  sixb artifacts publish <folder>     Publish a folder, new or changed, and check how it looks
  sixb artifacts pull <artifact-id> <folder>
                                      Download an artifact's files, to read or change
  sixb artifacts list|get|version|parts|check|freeze|delete ...
  sixb artifacts comments list <artifact-id>
                                      Open comments, as threads with where each is
  sixb artifacts comments resolve|reply ...
  sixb artifacts media <artifact-id> --path <file-path> ...
                                      A video's or sound's proxy, poster, cuts, transcript
  sixb artifacts export <artifact-id> --output <path.mp4>
                                      A video's MP4, rendered, then downloaded

Observability:
  sixb logs list ...
  sixb activity summary|visits|users ...
  sixb connectors accounts <connector-id>`

const USER_REFERENCE_NOTE = `A user parameter or property is {"type":"user","id":"<user-id>"}. Find the id with
\`sixb users search <name>\`. A group one is {"type":"group","id":"<group-id>"}: find the id with
\`sixb users groups\`.`

const HELP_FOOTER = `Run \`sixb <group> --help\` or \`sixb <group> <command> --help\` for exact arguments.
For query IR, run \`sixb objects query --help\` and \`sixb objects query --example list\`.`

// People's help only: the agent's prompt names the models a project lets it call, and how.
const MODEL_COMMANDS = `Models:
  sixb models list|get ...            The project's models and their prices
  sixb models text|image|video|speech|transcribe ...
                                      Make text, an image, a clip, speech or a transcript
  sixb models calls files <call-id>   Download what an earlier call made`

const BRANCH_COMMANDS = `Branches, next to production:
  sixb branches                       The branches next to production, and how each stands
  sixb branches delete [name]         Delete a branch, with every copy of production on it
  sixb preview [name]                 Open a branch's preview, signed in
  sixb use <branch>|production        Send instance commands to a branch, or back to production`

const ACCOUNT_COMMANDS = `Account:
  sixb login <api-url>                Sign in to a Sixb instance and save it as a profile
  sixb logout                         Sign out of a saved profile
  sixb profile list|show|use ...      Saved profiles; --profile picks one for a command`

const PROJECT_COMMANDS_HELP = `Project commands, in a Sixb project:
  sixb dev                            Run the project locally, restarting as you edit
  sixb dev --branch [name]            Run it on your own copy of production's data
  sixb check                          Validate project configuration and health
  sixb typegen                        Generate the types of the ontology and user attributes
  sixb build                          Build the runtime and the app for production
  sixb run <script>                   Run a script against the project, here or in production
  sixb env init|pull|set|status       Keep the project's environment variables in one place
  sixb deploy                         Deploy the project described in sixb.deploy.ts
  sixb deploy --preview <branch>      Deploy a git branch's preview, on a copy of production
  sixb deploy check|status|logs ...   Check, inspect and follow a deployment
  sixb deploy restart|start|stop ...  Control its services
  sixb serve <role>                   Run a production role: web, orchestrator, agents,
                                      worker
  sixb db migrate|prepare             Manage runtime storage
  sixb lake check|cleanup|rejected    Inspect and maintain lake storage
  sixb desktop build                  Package the deployed app as a desktop app for this machine
  sixb desktop release                Build, sign and publish the desktop app for this system
  sixb desktop status                 Show which desktop app version the deployment serves

Agent on this computer:
  sixb connect                        Run messages from the web in folders on this computer`

/** Options shaping the compact CLI command map embedded in agent system prompts. */
export interface AgentCliCatalogOptions {
  /** Name the `sixb artifacts` group (conversations and subagents). Defaults to `true`. */
  readonly artifacts?: boolean
  /** Include checked-out project commands (`sixb dev`, `env pull`, `check`, `typegen`). */
  readonly workspace?: boolean
}

/**
 * Compact command map for agent system prompts: one line per command, `|` only between
 * alternatives, the groups an agent reaches for spelled out and the rest named, so every group
 * stays discoverable without the full help page on every turn. Skills name the commands they use.
 */
export function renderAgentCliCatalog(options: AgentCliCatalogOptions = {}): string {
  const otherGroups = [
    "schedules",
    "memory",
    ...(options.artifacts === false ? [] : ["artifacts"]),
    "logs",
    "activity",
    "connectors",
    "tokens",
    "service-accounts",
    "shares",
  ]
  return [
    "sixb status",
    "sixb project show",
    "sixb ontology list | get <type>",
    "sixb objects get <type> <id>... | get-by <type> <prop> <value> | inspect <type> <id> | list | links <type> <id>",
    "sixb objects search <text> [--type <type>]",
    "sixb objects query | count | exists | facets --file <file|->",
    "sixb telemetry latest <type> <id> <prop> | history <type> <id> <prop>",
    "sixb telemetry query --file <file|->",
    "sixb actions list | get <id> | request <id> [--subject <id>] --file -",
    "sixb workflows list | get <id> | start <id> [--file -]",
    "sixb action-runs, workflow-runs, datasets, syncs, sync-runs, pipelines, pipeline-runs, files, users, threads",
    `sixb ${otherGroups.join(", ")}`,
    "",
    "A query is JSON such as:",
    "",
    '{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"and","items":[{"op":"eq","propertyId":"status","value":"active"},{"op":"in","propertyId":"region","values":["east","west"]}]}}',
    "",
    "Run `sixb objects query --example list` for its other forms, and `sixb <group> --help` for a group's commands and flags. API commands print JSON.",
    ...(options.workspace === true
      ? [
          "In a checked-out Sixb project, `sixb dev`, `env pull`, `check` and `typegen` run the project's own pinned `sixb`.",
        ]
      : []),
  ].join("\n")
}

/** What `sixb --help` prints: every command, signing in and running a project included. */
export function renderHelp(): string {
  return [
    HELP_INTRO,
    ACCOUNT_COMMANDS,
    DISCOVERY_COMMANDS,
    API_COMMANDS,
    MODEL_COMMANDS,
    BRANCH_COMMANDS,
    USER_REFERENCE_NOTE,
    PROJECT_COMMANDS_HELP,
    HELP_FOOTER,
  ].join("\n\n")
}

const SEARCH_DETAILS = `Without --type, search matches primary-id prefixes and full-text fields across visible types.
With --type, the server embeds the text with the profile's model and ranks results by score,
a cosine similarity where higher is closer; a type with no vector profile is searched by its
full-text fields instead. \`sixb ontology list\` shows each type's vectorProfiles. To combine semantic search with filters, run
\`sixb objects query --example vector\`.`

export const SEARCH_HELP = `Usage:
  sixb objects search <text> [--limit <1-${CLI_LIMITS.search.maximum}>]
  sixb objects search <text> --type <object-type> [--vector-profile <name>] [--limit <1-${CLI_LIMITS.search.maximum}>]

--limit defaults to ${CLI_LIMITS.search.default}. --vector-profile is required when the type declares several
profiles.

${SEARCH_DETAILS}`

export const GET_BY_HELP = `Usage:
  sixb objects get-by <object-type> <property> <value> [--json]

Prints the object of exactly <object-type> holding <value> for a property marked unique in its
ontology doc, or null when no visible object holds it. Values match exactly, case included.
The value is a string; with --json it is parsed as JSON, for an integer (42) or a user
reference ({"type":"user","id":"usr_1"}).`

export const OBJECTS_HELP = `Usage:
  sixb objects inspect <object-type> <primary-id> [options]
  sixb objects list [options]
  sixb objects get <object-type> <primary-id>...
  sixb objects get-by <object-type> <property> <value> [--json]
  sixb objects search <text> [--type <object-type> [--vector-profile <name>]] [--limit <n>]
  sixb objects query --file <path|-> [--include-total|--no-total]
  sixb objects query --example <name>
  sixb objects count --file <path|->
  sixb objects exists --file <path|->
  sixb objects facets --file <path|->
  sixb objects facets --example
  sixb objects links <object-type> <primary-id> [options]

List options:
  --type <id>                         Exact ontology object type id
  --limit <1-${CLI_LIMITS.list.maximum}>                    Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                        Non-negative; defaults to 0
  --order-by createdAt|updatedAt|primaryId  Defaults to ${DEFAULT_OBJECT_ORDER_BY}
  --order asc|desc                    Defaults to ${DEFAULT_LIST_ORDER}
  --id-prefix <value>                 Primary-id prefix
  --id-suffix <value>                 Primary-id suffix
  --created-after|--created-before <RFC3339>
  --updated-after|--updated-before <RFC3339>

Search options:
  --limit <1-${CLI_LIMITS.search.maximum}>                      Defaults to ${CLI_LIMITS.search.default}
  --type <id>                         Semantic search through this type's vector profile
  --vector-profile <name>             Required when the type declares several profiles

Links options:
  --link <link-id>
  --direction outgoing|incoming|both  Defaults to both
  --page-size <1-${CLI_LIMITS.linkPage.maximum}>                Defaults to ${CLI_LIMITS.linkPage.default}
  --page-token <token>                Continue an edge page
  --include-objects                   Include selected and current-page endpoint objects

Inspect options:
  --depth <0-${CLI_LIMITS.inspect.depth.maximum}>                       Defaults to ${CLI_LIMITS.inspect.depth.default}; use 0 for only the object
  --max-objects <1-${CLI_LIMITS.inspect.objects.maximum}>               Defaults to ${CLI_LIMITS.inspect.objects.default}
  --max-links <1-${CLI_LIMITS.inspect.links.maximum}>                 Defaults to ${CLI_LIMITS.inspect.links.default}
  --full                              Include timestamps and encountered type definitions

Use \`objects get\` first when context provides an exact object reference. Use \`objects inspect\`
only when related objects are needed; it follows both relationship directions to depth 2 by
default and returns a bounded graph.
Inspect omits materialization timestamps and ontology definitions by default. Use \`--full\` when
storage timestamps, declared links, or available actions are needed.

${SEARCH_DETAILS}

\`objects get\` uses a refs query without identity URL paths. Opaque ids containing :, /, #, ?, or
% are safe. Identifiers are case-sensitive.`

export const QUERY_HELP = `Usage:
  sixb objects query --file <path|-> [--include-total|--no-total]
  sixb objects query --example <name>
  sixb objects query --example list

Input is a query node. A full {"query": ...} request is also accepted.

Query nodes compose through input:
  start     {"kind":"start","objectTypeId":"Type","includeSubtypes":false}
  refs      {"kind":"refs","refs":[{"objectTypeId":"Type","primaryId":"opaque:id"}]}
  filter    {"kind":"filter","input":<query>,"predicate":<predicate>}
  text      {"kind":"text","input":<query>,"query":"words","fields":["name"]}
  traverse  {"kind":"traverse","input":<query>,"linkId":"link","direction":"outgoing"}
  set       {"kind":"set","op":"union","inputs":[<query>,<query>]}  op: union, intersect, subtract
  sort      {"kind":"sort","input":<query>,"fields":[{"kind":"property","propertyId":"name","direction":"asc"}]}
  limit     {"kind":"limit","input":<query>,"limit":${CLI_LIMITS.list.default}}
  page      {"kind":"page","input":<query>,"pageSize":${CLI_LIMITS.list.default},"pageToken":"from nextPageToken"}
  project   {"kind":"project","input":<query>,"properties":["name","status"]}
  expand    {"kind":"expand","input":<query>,"expansions":[{"linkId":"link","direction":"outgoing","limit":5}],"users":["assignee"]}
  vector    {"kind":"vector","input":<start|filter>,"vector":"text","profile":"name","k":10}
  rerank    {"kind":"rerank","input":<vector>,"model":{"provider":"provider","modelId":"model"}}

Predicates use op, not kind:
  {"op":"and","items":[<predicate>,<predicate>]}  or: same shape
  {"op":"not","item":<predicate>}
  {"op":"eq","propertyId":"status","value":"open"}  neq, lt, lte, gt, gte: same shape
  {"op":"in","propertyId":"status","values":["open","blocked"]}
  {"op":"exists","propertyId":"dueDate","value":true}
  {"op":"contains","propertyId":"tags","value":"urgent"}
  {"op":"eq","propertyId":"assignee","value":{"type":"currentUser"}}  the caller, on a user reference: neq, in, contains too
  {"op":"in","propertyId":"team","values":[{"type":"currentGroups"}]}  the caller's groups, on a group reference
  {"op":"contains","propertyId":"sharedWith","value":{"type":"currentGroups"}}  the same, on a list of them

Every field shown is required except includeSubtypes, fields, pageToken, properties, a sort
direction, an expansion's limit, and users. Sort by relevance after text or vector with
{"kind":"relevance"}. Wrap the outermost node in project to return only the properties you need.

An expand's users, or an expansion's, lists user-reference properties: each row then carries the
members' profiles under users (id, email, displayName, avatarUrl, status, attributes). Without
access to the member directory, users is empty.

Traversal and expansion directions are outgoing or incoming. For incoming relationships, the link
is declared on the child/source type; add sourceObjectTypeId when needed to disambiguate it.

Never guess property or link ids: run \`sixb ontology get <type>\` (in the agent sandbox, read
the type's file under $SIXB_ONTOLOGY_DIR). Use refs for exact
identities. Put limits and pages inside the query tree.

Vector profile names are the keys of the type's search.vectors. Vector input is a start node,
optionally under filters; k bounds the ranked matches and results carry a score.`

export const GROUP_HELP = {
  status: "Usage: sixb status [--json]",
  threads: `Usage:
  sixb threads list [--limit <1-${CLI_LIMITS.list.maximum}>] [--offset <n>]
  sixb threads get [thread-id]
  sixb threads messages [thread-id] [--offset <n>] [--limit <1-${CLI_LIMITS.history.maximum}>] [--seq <n>] [--json]
  sixb threads runs [thread-id]
  sixb threads approvals [thread-id]
  sixb threads search <text> [--since <date>] [--until <date>] [--limit <1-${CLI_LIMITS.historySearch.maximum}>]

When [thread-id] is omitted, SIXB_THREAD_ID is used.

\`threads messages\` prints the conversation as text, oldest first, including turns summarized
when it was compacted: what was said, files sent, and each tool call with its result. A page
holds ${CLI_LIMITS.history.default} messages by default and cuts long text; pass \`--seq <n>\` to print one message
whole, or \`--json\` for raw JSON. A thread id reads another of the user's conversations the same way.

\`threads search\` finds the user's earlier conversations by meaning, the closest first, each
with its best turns and the command that reads each; ${CLI_LIMITS.historySearch.default} by default. --since and
--until take a timestamp with its offset, or a date: a day in the user's time zone
($SIXB_TIME_ZONE, UTC without it), --since from its start and --until through its end.`,
  memory: `Usage:
  sixb memory get <repo>
  sixb memory pull [repo] [--dir <path>]
  sixb memory save <repo> -m <message> [--dir <path>]

<repo> is user or project. --dir defaults to $SIXB_MEMORY_DIR.

A save is rejected for files another conversation changed since they were loaded. Their
current contents are written next to yours as <file>.theirs: merge each into its file, delete
it, then save again. Changes others made to other files are brought in by save and pull.`,
  project: "Usage: sixb project show",
  ontology: `Usage:
  sixb ontology list [--full]
  sixb ontology get <object-type>
  sixb ontology retry-vectors <object-type> [--code <failure-code>]

\`ontology retry-vectors\` sends objects whose automatic vector indexing failed to the embedding
model again, within a minute, and prints how many: all of them, or only those that failed with the
code, such as vector.rate_limited.`,
  telemetry: `Usage:
  sixb telemetry latest <object-type> <primary-id> <property-id>
  sixb telemetry history <object-type> <primary-id> <property-id> [options]
  sixb telemetry query --file <path|->

History options:
  --from <RFC3339>
  --to <RFC3339>
  --limit <1-${CLI_LIMITS.telemetryHistory.maximum}>                  Defaults to ${CLI_LIMITS.telemetryHistory.default}
  --order <asc|desc>                  Timestamp order; defaults to ${DEFAULT_TELEMETRY_ORDER}`,
  actions: `Usage:
  sixb actions list [--type <object-type>]
  sixb actions get <action-id>
  sixb actions request <action-id> [--subject <id> [--type <object-type>]] [--file <path|->] [--run-id <id>]
                                  [--writeback <json> | --fail <message>]

\`actions get\` includes inputSchema, the exact JSON shape accepted by the Action. The JSON file
contains that parameter object; use - to read standard input. \`actions request\` runs the Action
and prints its finished run, with its status and any error. It waits at most 25 seconds: a run that
takes longer keeps running, and the error names the run to read with \`action-runs get\`. A request
that waits for the user's approval prints \`"status": "awaiting_approval"\` and exits with code 4.

--subject names the object the Action acts on, in the Action's type; --type names its subtype when
it has one. On a branch, --writeback answers the Action's writeback with that JSON reply, and
--fail fails it with that message, instead of the Action's \`.simulate()\`.`,
  "action-runs": `Usage:
  sixb action-runs list [options]
  sixb action-runs get <run-id>

List options:
  --action <action-id>
  --type <object-type>
  --id <primary-id>
  --status succeeded|failed
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  files: `Usage:
  sixb files upload <local-path> [--logical-path <path>] [--media-type <type>]
  sixb files download object <type> <id> --path <json-pointer> --output <local-path>
  sixb files download action-run|workflow-run <run-id> --path <json-pointer> --output <local-path>
  sixb files download artifact <artifact-id> <version> --path <file-path> --output <local-path>
  sixb files download url <content-url> --output <local-path>

\`upload\` prints the file's reference as JSON. A file past 25 MB, up to 2 GB, is sent in stages
from disk and checked against its SHA-256; on a terminal, stderr shows how far it is.`,
  workflows: `Usage:
  sixb workflows list
  sixb workflows get <workflow-id>
  sixb workflows start <workflow-id> [--file <path|->] [--run-id <id>]
                                   [--writeback <step>=<json>]... [--fail <step>=<message>]...

The JSON file contains the workflow input object. Use - to read standard input. A start that waits
for the user's approval prints \`"status": "awaiting_approval"\` and exits with code 4.

On a branch, --writeback answers the writeback of the Action a step requests with that JSON reply,
and --fail fails it with that message, instead of the Action's \`.simulate()\`. Repeat them for
several steps; name a child workflow's step through its own, such as \`remind.sendEmail\`.`,
  users: `Usage:
  sixb users list [options]
  sixb users search <text> [options]
  sixb users get <user-id|email>
  sixb users groups

Options:
  --status pending|active|suspended|all
                                      Defaults to pending and active
  --group <group-id>                  Only the members of this group
  --limit <1-${CLI_LIMITS.users.maximum}>                     Defaults to ${CLI_LIMITS.users.default}
  --offset <n>                        Non-negative; defaults to 0

\`users search\` matches part of a display name or email, ignoring case; \`users get\` takes an
exact email, ignoring case, and finds suspended members too. Each member is
{"id","email","displayName","avatarUrl","status","attributes"}: a pending one was added but has not
signed in yet, and attributes hold what the project knows about them, such as a job title or a
manager. A user parameter takes {"type":"user","id":"<id>"}, pending members included. \`users
groups\` lists the groups the project defines, as {"id","label","description"}; a group parameter
takes {"type":"group","id":"<id>"}. Reading members and groups requires can.view(project.users).`,
  artifacts: `Usage:
  sixb artifacts publish <folder|file> --kind <kind> --title <title>
  sixb artifacts publish <folder> [--title <title>]
  sixb artifacts publish <folder|file> --id <artifact-id> --revision <n> [--title <title>]
      [--attach <path>=<attachment-key>]... [--no-check]
  sixb artifacts pull <artifact-id> <folder> [--discard]
  sixb artifacts check <artifact-id> [--version <n|latest>]
  sixb artifacts list [--thread <thread-id>] [--limit <n>] [--offset <n>]
  sixb artifacts get <artifact-id>
  sixb artifacts version <artifact-id> <version>
  sixb artifacts parts <artifact-id> [--version <n|latest>]
  sixb artifacts freeze <artifact-id>
  sixb artifacts delete <artifact-id>
  sixb artifacts comments list <artifact-id> [--status open|resolved|all]
  sixb artifacts comments resolve <artifact-id> <comment-id> [--reopen]
  sixb artifacts comments reply <artifact-id> <comment-id> <text>|--file <path|->
  sixb artifacts export <artifact-id> [--version <n|latest>] [--retry] [--output <path.mp4>]
  sixb artifacts media <artifact-id> --path <file-path> [--version <n|latest>] [--retry]
  sixb artifacts media <artifact-id> --path <file-path> --part <part> --output <local-path>

\`publish\` makes a new artifact from --kind (document, sheet, slides, page, canvas, video or file)
and --title, and prints its id, address, version, revision and {"warnings"} to fix. The folder
remembers its artifact in .sixb-artifact.json: publish it again to update that artifact, whose files
the folder's replace. To publish a copy of the folder as a new artifact, delete that file from it
first. Files and folders whose names start with a dot are not published. When someone else changed
the artifact since, your changes to a document, a canvas or a video are merged, and the folder gets
the result; any other kind is refused with artifact_moved. A file on its own has no folder to
remember it: update it with --id, and --revision, the one it was made from. --attach adds a file of
an Agent's conversation as Sixb holds it, by its key in $SIXB_ATTACHMENTS.

What it published is then checked: opened in a headless browser as its reader sees it. "check" says
where the pictures are and what each one is, and the warnings name what a reader would find wrong.
It needs Node.js and Playwright, and HyperFrames for a video; without them, or with --no-check, the
artifact is published all the same. A video's check may take four minutes. \`check\` does it alone, for
any version you can read.

\`pull\` downloads an artifact's latest version into a new folder, or brings one that holds it up to
date. It refuses to lose changes you have not published, unless --discard says so. A video's
recordings stay in Sixb, listed under "recordings": publishing the folder keeps those its scenes
play. "linked" says that anyone with a link may view it, and "edited" that it was last written
outside this conversation.

\`parts\` lists what an address can name in it, such as a heading, a chart or a slide, each with its
address to link to or embed.

\`comments list\` prints {"threads"}, open ones by default: each comment with its anchor (board, element
address and label on a canvas; at, in milliseconds, and scene on a video; revision), its body,
authorName and its replies. A message quoting comments
names each one's id as \`comment <id>\`. Resolve a comment once the change it asks for is made;
reply to one to say why it is not. Reading takes access to the artifact; resolving, the right to
change it or being the comment's author.

\`export\` asks for a video's MP4 and prints {"status"}: ready, rendering with {"progress"} (its
segments ready of all of them), or failed with its reason; --retry renders what failed anew.
With --output it waits while the video renders, then downloads the MP4 there. Each scene renders
once and is kept, so a version that changes one scene renders only that one again.

\`media\` prints what is derived of a video or a sound in the version: {"parts"}, each ready,
pending, unavailable or failed with its reason: probe, proxy, poster, filmstrip, waveform, cuts
and transcript. --retry derives each failed part anew. --part proxy|poster|filmstrip|waveform|
transcript downloads that part's file once it is ready: a proxy is a 720p H.264 copy to look at
footage with, never to publish in the original's place.`,
  models: `Usage:
  sixb models list [--kind language|image|video|speech|transcription]
  sixb models get <model> [--kind <kind>]
  sixb models text "<prompt>"|--file <path|-> [--model <tier|model>] [--instructions <text>]
                   [--max-output-tokens <n>] [--reasoning <level>]
  sixb models image "<prompt>" --output <path> [--model <model>] [--n <n>]
                    [--size <size>] [--aspect-ratio <ratio>] [--quality <q>] [--style <s>]
                    [--seed <n>] [--image <file>]...
  sixb models video "<prompt>" --output <path> [--model <model>] [--duration <seconds>]
                    [--resolution <WxH>] [--aspect-ratio <ratio>] [--audio|--no-audio]
                    [--first-frame <file>] [--last-frame <file>] [--reference <file>]...
                    [--n <n>] [--seed <n>] [--no-wait]
  sixb models video --call <call-id> --output <path> [--no-wait]
  sixb models speech "<text>" --output <path> [--model <model>] [--voice <voice>]
                     [--format mp3|wav|ogg|aac|flac] [--instructions <text>]
                     [--speed <n>] [--language <code>]
  sixb models transcribe <file> [--model <model>]
  sixb models calls files <call-id> [--output <path>]

<model> is a model id, or provider:model-id when two providers share one; without --model, the
kind's default answers. \`list\` shows each model's kind, default, description and price; \`get\`
adds the sizes, voices and other options a request can use. Prices are in USD.

\`text\` also takes a tier (light, standard or heavy) for --model, and reads a long prompt from
--file: a path, or - for standard input. \`transcribe\` prints the text, and its words and segments,
each timed in milliseconds, when the model times them.

--output is a file, numbered when a call returns several, or a directory ending in /. The
extension follows the file's type, and the result lists the paths written. --image uploads a
reference image; repeat it for several. \`calls files\` lists a past call's files, or downloads
them again.

\`video\` takes minutes: it starts the video, waits for it and downloads it. The video keeps
generating if the command stops; \`--call <call-id>\` picks it up again, and \`--no-wait\` prints
where it stands and returns. --first-frame and --last-frame are the images the clip starts from
and ends on; --reference shows a character, object or style, and repeats.`,
  "workflow-runs": `Usage:
  sixb workflow-runs list [options]
  sixb workflow-runs get <run-id>
  sixb workflow-runs cancel <run-id>
  sixb workflow-runs retry <run-id>

List options:
  --workflow <workflow-id>
  --status queued|running|waiting|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  datasets: `Usage:
  sixb datasets list
  sixb datasets get <dataset-id>
  sixb datasets versions <dataset-id> [--limit <1-${CLI_LIMITS.datasetVersions.maximum}>]
  sixb datasets rows <dataset-id> [options]

Rows options:
  --version <version-id>        Defaults to the latest version
  --columns <a,b,...>           Defaults to every column
  --limit <1-${CLI_LIMITS.datasetRows.maximum}>              Defaults to ${CLI_LIMITS.datasetRows.default}
  --offset <n>                  Non-negative; defaults to 0

\`list\` and \`get\` show a dataset's schema, its latest version, and the syncs and pipelines you
may run that read or write it. \`versions\` lists the newest first. \`rows\` leaves out the
columns your clearances do not cover and names them under redactions.`,
  syncs: `Usage:
  sixb syncs list
  sixb syncs get <sync-id>
  sixb syncs run <sync-id> [--file <path|->]

Lists, inspects, or triggers syncs you may run. \`sixb sync-runs list\` shows the history.`,
  "sync-runs": `Usage:
  sixb sync-runs list [options]

List options:
  --sync <sync-id>
  --dataset <dataset-id>
  --status queued|running|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}`,
  pipelines: `Usage:
  sixb pipelines list
  sixb pipelines get <pipeline-id>
  sixb pipelines run <pipeline-id>

Lists, inspects, or triggers pipelines you may run. \`sixb pipeline-runs\` shows the history and
each run's steps.`,
  schedules: `Usage:
  sixb schedules run <schedule-id>

Runs a cron schedule now, as its next occurrence would: the syncs, pipelines and workflows it starts
run as on any occurrence, not as you. It takes managing the project's source and the right to run
each of them. On a branch, where no cron schedule runs on its own clock, this is how one runs; one
that starts a sync is refused there.`,
  "pipeline-runs": `Usage:
  sixb pipeline-runs list [options]
  sixb pipeline-runs get <run-id>

List options:
  --pipeline <pipeline-id>
  --status queued|running|succeeded|failed|cancelled
  --started-after|--started-before <RFC3339>
  --limit <1-${CLI_LIMITS.list.maximum}>              Defaults to ${CLI_LIMITS.list.default}
  --offset <n>                  Non-negative; defaults to 0
  --order <asc|desc>            Started-time order; defaults to ${DEFAULT_LIST_ORDER}

\`get\` includes the run's steps.`,
  tokens: `Usage:
  sixb tokens list [--json]
  sixb tokens create <name> [--expires-in <duration>|--expires-at <iso>] [--group <id>]... [--json]
  sixb tokens revoke <token-id> [--json]

Manage personal access tokens. Creating a token requires a signed-in session (\`sixb login\`).`,
  "service-accounts": `Usage:
  sixb service-accounts list [--json]
  sixb service-accounts create <name> [--id <id>] [--description <text>] [--group <id>]... [--json]
  sixb service-accounts disable <service-account-id> [--json]
  sixb service-accounts tokens list <service-account-id> [--json]
  sixb service-accounts tokens create <service-account-id> <name> [--expires-in <duration>|--expires-at <iso>] [--group <id>]... [--json]
  sixb service-accounts tokens revoke <service-account-id> <token-id> [--json]

Manage service accounts and their access tokens.`,
  branches: `Usage:
  sixb branches [--json]
  sixb branches delete [name] [--yes] [--json]

The branches next to production, as you see them, with their copies of production's data: how old
each one is, whose it is, and what runs on it. \`sixb dev --branch\` runs a branch on your computer,
on a copy of your own; \`sixb deploy --preview <branch>\` deploys its preview, on another.

\`delete\` drops the branch: everyone's copies, and what its deployed preview runs on. It asks
first; --yes answers for you. A name defaults to the current git branch. A copy of yours that nobody
ran for 7 days is deleted on its own.`,
  preview: `Usage:
  sixb preview [name] [--local] [--json]

Signs you into a branch's deployed preview through production, and opens it in your browser. With
--local, it opens the branch as \`sixb dev --branch\` runs it on this computer. The link lets one
browser in, once, within a minute: where no browser opens, it is printed instead. A name defaults to
the current git branch.`,
  use: `Usage:
  sixb use [<branch>|production] [--profile <name>] [--json]

Sends the profile's instance commands (\`sixb objects\`, \`sixb actions\`…) to a branch's deployed
preview, as you, until \`sixb use production\`. Alone, it says where they go now. The
choice is the profile's, never git's. While \`sixb dev --branch\` runs the branch on this
computer, they go to it there.`,
  shares: `Usage:
  sixb shares list [--definition <id>] [--primary-id <id>] [--json]
  sixb shares create --file <path|-> [--json]
  sixb shares revoke <grant-id> [--json]

List, create, and revoke shared-access grants.`,
  logs: `Usage:
  sixb logs list [--limit <n>] [--level <level>] [--service <name>] [--search <text>] [--from <RFC3339>] [--to <RFC3339>]`,
  activity: `Usage:
  sixb activity summary [--from <RFC3339>] [--to <RFC3339>]
  sixb activity visits [--from <RFC3339>] [--to <RFC3339>] [--limit <n>]
  sixb activity users [--from <RFC3339>] [--to <RFC3339>] [--limit <n>]`,
  connectors: `Usage:
  sixb connectors accounts <connector-id>`,
} as const

export const QUERY_EXAMPLES: Readonly<Record<string, string>> = {
  exact:
    '{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]}',
  filter: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"eq","propertyId":"status","value":"active"}},"limit":${CLI_LIMITS.list.default}}`,
  text: `{"kind":"limit","input":{"kind":"text","input":{"kind":"start","objectTypeId":"Customer"},"query":"acme","fields":["name"]},"limit":${CLI_LIMITS.list.default}}`,
  and: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"and","items":[{"op":"eq","propertyId":"status","value":"active"},{"op":"gte","propertyId":"createdAt","value":"2026-01-01T00:00:00Z"}]}},"limit":${CLI_LIMITS.list.default}}`,
  not: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"not","item":{"op":"eq","propertyId":"status","value":"churned"}}},"limit":${CLI_LIMITS.list.default}}`,
  in: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"in","propertyId":"status","values":["active","trial"]}},"limit":${CLI_LIMITS.list.default}}`,
  exists: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Customer"},"predicate":{"op":"exists","propertyId":"accountManager","value":false}},"limit":${CLI_LIMITS.list.default}}`,
  mine: `{"kind":"limit","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Task"},"predicate":{"op":"eq","propertyId":"assignee","value":{"type":"currentUser"}}},"limit":${CLI_LIMITS.list.default}}`,
  project: `{"kind":"project","input":{"kind":"limit","input":{"kind":"start","objectTypeId":"Customer"},"limit":${CLI_LIMITS.list.default}},"properties":["name","status"]}`,
  incoming:
    '{"kind":"traverse","input":{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]},"linkId":"issue","direction":"incoming","sourceObjectTypeId":"RepositoryComment"}',
  expand: `{"kind":"expand","input":{"kind":"refs","refs":[{"objectTypeId":"RepositoryIssue","primaryId":"github:issue:owner/repo#297"}]},"expansions":[{"linkId":"issue","direction":"incoming","sourceObjectTypeId":"RepositoryComment","limit":${CLI_LIMITS.list.default}}]}`,
  users: `{"kind":"expand","input":{"kind":"limit","input":{"kind":"start","objectTypeId":"Task"},"limit":${CLI_LIMITS.list.default}},"expansions":[],"users":["assignee"]}`,
  sort: `{"kind":"limit","input":{"kind":"sort","input":{"kind":"start","objectTypeId":"Customer"},"fields":[{"kind":"property","propertyId":"name","direction":"asc"}]},"limit":${CLI_LIMITS.list.default}}`,
  page: `{"kind":"page","input":{"kind":"start","objectTypeId":"Customer"},"pageSize":${CLI_LIMITS.list.default}}`,
  vector: `{"kind":"vector","input":{"kind":"filter","input":{"kind":"start","objectTypeId":"Product"},"predicate":{"op":"eq","propertyId":"status","value":"active"}},"vector":"waterproof trail shoes","profile":"content","k":${CLI_LIMITS.search.default}}`,
}

export const FACETS_EXAMPLE =
  '{"query":{"kind":"start","objectTypeId":"WorkOrder"},"facets":[{"propertyId":"status","limit":10}]}'
