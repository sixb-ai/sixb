# Artifacts

An artifact is a piece of finished work your project keeps: a report, a chart, a file someone
needs. Changes go to its current version until someone creates a version, which then never changes.
Each artifact has a page in your app where its owner reads it.

## Kinds

| Kind       | What it holds                                                           |
| ---------- | ----------------------------------------------------------------------- |
| `document` | A Markdown report in `document.md`, or designed HTML in `document.html` |
| `sheet`    | Tables of data, one CSV per sheet, with typed columns and their charts  |
| `slides`   | A deck: `index.html` with one `<section class="slide">` per slide       |
| `page`     | A web page: `index.html` and its scripts, styles, images, and data      |
| `canvas`   | An endless board of boards, sections, notes, shapes, and arrows         |
| `video`    | Timed HTML scenes over the footage, sound, and images they play         |
| `file`     | One file, shown or played as its type allows, or offered for download   |

## Publish an artifact

Store the files first, then publish them under their paths in the artifact:

File: `actions/publishQuarterlyReview.ts`

```ts
const markdown = await sixb.blobs.put({
  body: new TextEncoder().encode(report),
  fileName: "document.md",
  mediaType: "text/markdown",
})
const chart = await sixb.blobs.put({ body: png, fileName: "revenue.png", mediaType: "image/png" })

const { artifact } = await sixb.artifacts.create({
  kind: "document",
  title: "Q3 operating review",
  files: [
    { path: "document.md", file: markdown },
    { path: "figures/revenue.png", file: chart },
  ],
})
```

In an [action](../actions/overview.md#use-an-artifact), `sixb.artifacts` acts as whoever requested
the run, so the artifact belongs to them.

A version holds at most 500 files: 25 MiB each and 250 MiB in all, except a `file` artifact,
whose one file may reach 2 GiB, such as a recording, and a `video`, whose files may reach 2 GiB
each and 8 GiB in all. Every file counts at its full size, also one an earlier version holds
already.

`sixb.artifacts.update(artifact.id, input)` replaces the current version's content. An update
checks the whole version first: a document's images must be files in that version or another
artifact's address, so it reads the same wherever it opens.

Pass `baseRevision`, the revision your change was made from, when someone else may change it in
between. If it changed since, the update fails with `artifact_moved` (409 over HTTP), naming the
revision and who last wrote it, rather than replace changes you never saw:

```ts
await sixb.artifacts.update(artifact.id, { ...input, baseRevision: artifact.revision })
```

A canvas, a document or a video is edited by several people at once, so an update to one is merged
instead. Your changes since `baseRevision` are applied, item by item and line by line, to what it
holds now, and the result says `merged: true`. Where you and someone else set the same value, such
as an item's position, yours wins; words you both typed in the same text are both kept. Pass
`baseFiles`, the files of `baseRevision`, so it always merges: without them, it still fails with
`artifact_moved` when Sixb no longer holds that revision.

From outside the server, use `POST /api/artifacts` and `PUT /api/artifacts/{artifactId}/content`
with files uploaded through `POST /api/files`, or staged past 25 MiB, as `sixb files upload` does
([Files](../server/overview.md#files)).

### Publish from the command line

`sixb artifacts publish` publishes a folder, or one file, from your computer. The files are the ones
each kind describes below:

```bash
sixb artifacts publish work/q3-review --kind document --title "Q3 operating review"
```

To change an artifact, download it, edit the files, and publish the folder again:

```bash
sixb artifacts pull art_k3m9q2x7tp work/q3-review
sixb artifacts publish work/q3-review
```

- Both print JSON: the artifact's id, version and revision, and a publish's `warnings`, each with
  what to fix.
- The folder remembers its artifact in `.sixb-artifact.json`, so publishing it again updates that
  artifact. Delete that file to publish the folder, or a copy of it, as a new one.
- Files and folders whose names start with a dot are not published.
- When someone else changed the artifact since, your changes to a document, a canvas or a video are
  merged with theirs, and the folder gets the result. Any other kind is refused: pull the artifact
  into another folder, and make your changes there.
- `pull` refuses to replace changes you have not published, unless you pass `--discard`.
- A single file has no folder to remember its artifact. Update it with `--id`, and `--revision`, the
  one its publish printed.

#### Check what a reader sees

After it publishes, `sixb` opens the artifact in a headless browser, as its reader would, and adds
what is wrong to `warnings`: text past a slide's edge, cut off or hard to read, a broken image, a
script error. `check` in the result says where it left pictures to look at:

| Kind | Pictures |
| --- | --- |
| Slides | Each slide |
| Page, or a [designed document](#design-a-document) | At a desktop's width and at a phone's |
| Canvas | Each board, and `overview.png`, the canvas as it opens |
| Video | Frames of each scene |

```bash
sixb artifacts check art_k3m9q2x7tp              # the latest version, without publishing
sixb artifacts publish work/q3-review --no-check # publish only
```

- It needs Node.js and [Playwright](https://playwright.dev) with its Chromium: install Playwright in
  the folder you run `sixb` from, or set `SIXB_PLAYWRIGHT` to where it is. A video also needs
  [HyperFrames](https://hyperframes.heygen.com) on your `PATH`. Without them the artifact is
  published all the same, and `check` says what is missing.
- Its [queries](#declare-a-query) run as you, so it draws the rows you can read.
- Sheets, Markdown documents and files are drawn by the app, and need no check.

### Videos and sounds

Every video and sound file you publish, in any kind of artifact, gets what makes it cheap to show
and to read, derived once for every file that holds the same bytes:

| Part         | What it is                                                                 |
| ------------ | -------------------------------------------------------------------------- |
| `probe`      | Its length, size, rotation, frame rate, codecs, and whether it has sound   |
| `proxy`      | H.264 at most 720p, a keyframe every half second: plays and scrubs at once |
| `poster`     | A JPEG of a representative moment, not a black first frame                 |
| `filmstrip`  | Thumbnails at a regular interval, in one JPEG                              |
| `waveform`   | The sound's peaks, 50 a second                                             |
| `cuts`       | Where the picture cuts to another shot                                     |
| `transcript` | What is said, timed by word or by sentence as the project's model times it |

```ts
const media = await sixb.artifacts.media(artifactId, { path: "launch.mov" })
media?.parts.poster // { status: "ready", file, atMs: 1520 }, or "pending" while it is derived
```

- The app shows the poster on cards and plays the proxy; **Download** still gives the original. A
  deck or a page plays its clips as they are.
- Each part is `ready`, `pending`, or `unavailable` or `failed` with a `reason`. An `unavailable`
  part with `lacks` waits for the project: `sandboxes`, `sandbox_tools` (FFmpeg) or
  `transcription_model`. Ask with `{ retry: true }` (`?retry=true` over HTTP) to derive each failed
  or lacking part again; a transcript is asked for on its own once the project has a
  [transcription model](../models/configuration.md#audio-transcription).
- The [`render` worker](../cli/overview.md) derives them in a sandbox of the project with FFmpeg,
  as the Sixb agent image has it, from media up to 30 minutes long. A project without a sandbox
  provider derives nothing.
- The transcript is billed to the project's model budget, under no one person's limits.
- Over HTTP, `GET /api/artifacts/{id}/versions/{version}/media?path=` answers each part with the
  URL of its file.

## Versions and restore points

- The latest version is **open**: each update, from your code, the Agent, or a save in the app,
  replaces it.
- **Creating a version** freezes it: it never changes again, and the next change opens the next
  one. Creating it twice changes nothing.
- Every change counts in the artifact's `revision`, which only grows. Content read at one revision
  stays that revision's.
- The artifact keeps **restore points** of what it held before, at the moments below: its last 50.
- Restoring a version or a restore point writes it back as a change, which can itself be undone.

```text
a restore point is kept before
  an Agent turn's first change
  a restore
  the first edit by anyone else after the Agent's, or after 30 minutes without a change
  an edit when the last point is an hour old
  a save over someone else's, for a sheet, slides, a page or a file
```

The changes that follow in the same turn, or the same stretch of edits, keep none. So when someone
edits while a turn is still writing, the turn's next change keeps no point of what they wrote.

A restore point is named by `r` and the revision it holds, next to the version numbers, and is read
as a version is:

```text
/artifacts/{id}?v=2      version 2
/artifacts/{id}?v=r12    what it held at revision 12
```

| To | SDK | HTTP |
| --- | --- | --- |
| Create a version | `sixb.artifacts.freeze(id)` | `POST /api/artifacts/{id}/freeze` |
| List restore points | `sixb.artifacts.listRestorePoints(id)` | `GET /api/artifacts/{id}/restore-points` |
| Read one | `sixb.artifacts.getVersion(id, "r12")` | `GET /api/artifacts/{id}/versions/r12` |
| Restore one | `sixb.artifacts.restore(id, "r12")` | `POST /api/artifacts/{id}/versions/r12/restore` |
| Restore a version | `sixb.artifacts.restore(id, 2)` | `POST /api/artifacts/{id}/versions/2/restore` |

Every route of a version takes a restore point too: its files, its queries, its PDF. A sheet or a
page that reads live data shows today's, in the layout it had. A restore point no longer kept
answers `404` with `restore_point_not_found`.

Whoever may change an artifact may create its versions and restore it; the Agent does neither.
Each change sends `artifact.updated` to whoever reads the artifact, over the
[events websocket](../websockets/overview.md).

### Look back and restore

In the app, **History** lists what an artifact holds now, its restore points, and the versions
created, newest first. It opens from the header of the artifact's page, and from **More** beside a
conversation. Choose an entry to look at it: the artifact opens as it was, read-only, in its usual
place, with a bar over it.

```text
Before the agent's turn  1:58 PM                    Back to current   Restore
```

- **Back to current** shows what it holds now. Looking changes nothing.
- **Restore** makes what you see the current content, and offers **Undo**. If someone changed the
  artifact while you were looking, it stops and says so.
- A sheet, page, or document with queries shows today's data, and the bar says so.
- A page starts from the data you keep in it now. What you change there is not saved.

Whoever only reads the artifact sees the current content and the versions created. A link
copied while you look at the past opens it.

## The Agent publishes

In a conversation, the Agent publishes what you ask it to make, such as a report, a brief, a table
of data, or a file in a format you name, as an artifact. Under the reply, each one is a row with a
small picture of it. The first one a reply publishes opens beside the conversation as soon as it is
published, while the Agent is still working. If you are reading another artifact there, it waits in
a tab of its own, marked with a dot. On a phone, where it would open over the conversation, it waits
in its row instead.

Ask for a change and the Agent updates the same artifact: its current version, until you create one.
Its row under the reply says what changed, such as a sheet or section added, and its
[history](#look-back-and-restore) holds what it was before. The conversation's header lists every
artifact it published.

A cancelled reply keeps what it already published. Retrying a reply that failed takes back what it
changed, along with what it said: an artifact only the reply changed goes back to its restore
point, and one it created is removed. One anyone else changed meanwhile, even between two of the
reply's writes, or whose version someone created, keeps every change. One it created that someone
else commented on stays too, with its comments.

The Agent publishes with `sixb artifacts publish`, as you do from
[the command line](#publish-from-the-command-line), and looks at what it published before it
answers. It learns the formats from a built-in skill, `sixb-artifacts`.

A file one of your tools returns stays with that tool's step in the conversation. The Agent
publishes it when it is what you asked for.

## Edit in the app

A Markdown document is typed into as it opens, like a page of notes: whoever may change it clicks
and types, with no **Edit** to press. A canvas is the same: its latest version opens edited, its
Undo and Redo in the header. On a phone or a tablet, tap the words of a Markdown document to type
there; scrolling, opening a link, or checking a to-do leaves the keyboard down. Sheets,
[designed documents](#design-a-document), and videos are edited where they open: press **Edit** on
the latest version.

A sheet is edited as a draft. The header becomes a draft bar with Undo, Redo, Discard, and
**Save**. Saving replaces the current version with your draft; **Create version** keeps it as a
numbered version in the [history](#look-back-and-restore). ⌘S saves, and leaving with changes asks first. If someone
changed the sheet while you were editing, the save stops and says so: open what they saved, or save
yours over it.

A document, a canvas, or a video is edited live, with everyone who has it open: there is no draft
to save.
Your changes are saved as you make them, and everyone's are merged. See [Edit live](#edit-live).

| In a Markdown document | |
| --- | --- |
| Write | Click anywhere and type. `#`, `-`, `1.`, `[]`, `>`, ` ``` ` and `---` at the start of a line make a heading, a list, a to-do, a quote, code, or a divider |
| `/` | On any line: text, headings, lists, to-dos, a quote, a callout, a warning, code, a table, an image, a divider, found by typing their name |
| Blocks | The handle beside a block adds one below, drags it, and turns it into another kind, duplicates, moves, or deletes it; ⌘D duplicates, ⌥⇧↑ and ⌥⇧↓ move |
| Words | Select them for bold, italic, strikethrough, code, or a link (⌘K); ⌘Z and ⇧⌘Z undo and redo your own changes |
| Images | Paste, drop, or choose one from `/`: it is added to the document under `images/`; type its caption under it |
| Paste | Markdown pasted as text becomes its blocks; what you copy is Markdown |
| Together | Everyone editing sees the others' carets and selections, named, in their colors |

It reads as it always did: its first heading is the title and the paragraph after it the lede, in
one centered column, with embedded artifacts in place. What it does not edit, front matter, a
footnote, raw HTML, or a list mixing to-dos and plain items, is kept as written. Once someone
edits it, `document.md` is written as the editor writes Markdown (`-` bullets, `*emphasis*`, `#`
headings), and an Agent's later changes merge with theirs whichever way it writes them.

| In a sheet | |
| --- | --- |
| Cells | Type on a cell, or press Enter, F2, or double-click: Enter and Tab commit, Esc puts it back. Values are read in your locale: `12%`, `$1,200`, `23/11/2026`, `4.5M` |
| Rows | Insert above or below and delete from a row's menu; ⌘D fills down; a paste grows the sheet |
| Columns | Insert, rename, delete, and set the type, format, total, description, or formula from a column's menu |
| Undo | ⌘Z and ⇧⌘Z, every change in the draft |

| In a canvas | |
| --- | --- |
| Tools | The toolbar at the canvas's foot: Select (V) and Hand (H), which pans wherever you press, as holding Space does; the zoom in its top corner. On a touch screen, a canvas you may change opens with the Hand |
| Items | Drag to move, snapped to 8 pixels; resize from the handles; Delete removes; ⌘D duplicates; the arrows nudge. A running board's page takes your clicks as it does for a reader: press the board by its name or just outside its edge to select and move it |
| Boards | Open one over the canvas and press its **Edit** to change what its page shows: see [Edit what a page shows](#edit-what-a-page-shows) |
| Add | A note, text, shape, or section from the toolbar, in the middle of the view; double-click or Enter to type in one |
| Arrows | Drag from the dot on an item's side to another item; select one to set its line's style and label |
| Style | A note's or a shape's color, a text's size, a shape's form, for everything selected, from the bar just above it |

| In a designed document | |
| --- | --- |
| Write | Click anywhere and type. Enter starts a paragraph, or the next item of a list; an empty item ends the list |
| `/` | Text, headings, lists, a quote, a table, an image, a divider, or a page break, made as the page makes its own: a new heading or table looks like the others |
| Blocks | The handle beside a block adds one below, drags it, and turns it into another kind, duplicates, moves, or deletes it; ⌘D duplicates, ⌥⇧↑ and ⌥⇧↓ move |
| Words | Select them for bold, italic, strikethrough, code, or a link (⌘K); ⌘Z and ⇧⌘Z undo and redo your own changes |
| Tables | Type in a cell; Tab and ⇧Tab move to the next and the one before |
| Images | Paste, drop, or choose one from `/`: it is added to the document under `images/` |
| Together | Everyone editing sees the others' carets and selections, named, in their colors |
| View | One sheet while you edit, page breaks marked; its pages again once your changes are saved |

It stays in its own design: what you type is styled by the document's stylesheets, and keys never
merge two parts of its layout, a section into the one before it or a cell into the next. Its HTML
changes only where you edit: the rest is written back exactly as it was. A field of
[live data](#show-live-data-in-a-document), a repeated row, or markup the editor does not model, such as an SVG, is
kept as written and moves as a whole. A document whose HTML the editor cannot hold as blocks, one
with no `<body>` tag or with markup after `</body>`, is edited word by word instead, as a board is,
until a change makes it one it can.

### Edit a video

The picture plays the latest save; the timeline under it changes as you edit.

| In a video | |
| --- | --- |
| Timeline | The whole video as one film: every clip on picture, text and sound tracks where it plays, over the video's soundtrack. Drag a clip anywhere, across chapters too, and an edge to trim: a clip past its chapter's end goes on in the next, as many as it needs, and only the last chapter grows. A start is never trimmed before its chapter's. A clip that goes on is one clip, drawn as one block across the chapter's edge, or tied by a faint line where its parts lie on different rows: any part of it selects it, drags it, deletes, splits or sets its sound, and it trims at its two ends. On the picture and text tracks, what shows in front lies on the upper row. Edges snap to the playhead, the marks, every edge, the chapters' and the footage's cuts (Shift: free). ⌘-click (Ctrl-click on Windows and Linux) adds a clip to the selection or takes it out, and ⌘-drag selects every clip the rectangle touches; dragging one selected clip moves them all, and S and ⌫ act on all of them, each as one undo step. A clip longer than its recording is hatched from where the file ends |
| Chapters | The video's scenes, on a slim bar above the tracks, with a faint line across them where each starts; the one under the playhead is underlined. Click one to edit it in the Inspector, drag to reorder, or ⌥← ⌥→; drag its end to change its length; double-click to rename; its menu, or a right click, duplicates, moves or deletes. Chained chapters follow, with the voice-over and the poster in them; two that overlap show their crossfade between them. A clip moved into another chapter keeps its look, and the clips already there keep theirs; an animation its old chapter's script gave it stays there, one the new chapter gives clips like it plays on it, and the editor says so once |
| Close gaps | Off by default, so a trim or a delete leaves room for another clip. On, trimming or deleting a clip closes the gap, and its chapter's end follows: an end pulled longer lengthens its chapter rather than go on in the next. Kept in your browser |
| Keys | Space or K, J and L (1 s), ← → (a frame, a second with Shift), ↑ ↓ (edit points), I and O (marks), S (split at the playhead), ⌫ (delete, or cut between the marks), ⌘A (select every clip), Esc (clear the selection), ⌘D (duplicate the chapter), ⌘Z ⇧⌘Z; Ctrl in place of ⌘ on Windows and Linux |
| Words | Click words in the paused picture to retype them where they show |
| Inspector | A chapter's name, length and words on screen; a clip's start in the video and length, placed as a drag places it, where it starts in its file, volume, fades and words; for several clips, how many, with Split and Delete |
| Transcript | A recording's words, the one being said lit as it plays. Select words and press Delete to cut them; **Remove silences** and **Remove filler words** show what they cut first. A transcript timed by sentence cuts whole sentences: for single words, use a [model that times each word](../models/configuration.md#audio-transcription) |
| Add media | Drop videos, sounds or pictures on the tracks to place them where you drop them. Dropped elsewhere in the editor, or added with **Add media**, they join the chapter selected, else the one under the playhead, at the playhead |
| Offline | Your edits are kept, and saved when you reconnect; the header says so |
| Phone | Reorder chapters, change their length, retype their words and delete clips |

Each edit changes the fewest attributes and words it can in `index.html` or a scene's file, and is
refused when it would leave something that is not a video. Motion a scene's script writes keeps its
own times.

On the canvas you arrange the boards, and the Agent writes what they show. The next time the Agent
works on the artifact, it starts from the latest version and keeps your changes.

## Edit live

A document, Markdown or designed, a canvas, or a video is edited by everyone at once over
`/ws/artifacts`.
Each person sees the others' changes as they make them, and who else is there.

- Whoever may change the artifact edits it; whoever may only read it watches.
- Changes are written to the current version about 1.5 seconds after the last one, at most every
  10 seconds while someone keeps editing, and when the last editor leaves. Each write is a normal
  change, by the last person who edited, and sends `artifact.updated`.
- What the Agent or anyone else publishes meanwhile is merged into what people are editing, and
  their unsaved changes stay. While an Agent turn changes boards or scenes, everyone sees which
  ones.
- Everyone sees the others' changes and presence at once, whichever server they are connected
  to. Someone who reconnects after editing offline gets their changes merged in.
- A write that fails is reported and tried again, for as long as the server runs; the changes stay
  meanwhile. Changes the server could never save, because it stopped first, are reported to
  [`onError`](../logging/overview.md#report-failures) as `artifact.live_write.failed`.

`@sixb/core/artifacts/live` holds the document and the socket's messages for a client to build
on, `@sixb/core/artifacts/live/protocol` the messages alone, without Yjs, and
`@sixb/client/artifact-live` the socket. The [WebSockets](../websockets/overview.md#live-artifacts)
page lists the messages.

### Edit what a page shows

A canvas's boards are edited in place. A board's HTML stays yours to write. What its source holds
can also be changed in place: words, pictures, and inline styles.

- Each element in a board's source has an address, its path from the `<body>`, such as
  `body>main:0>h1:0`. What a script builds, such as a chart drawn from live data, has none and
  can't be edited in place.
- An element can be a block of text, which you type into, keeping the bold or the link around the
  rest. It can also be an image, whose picture and description change, or anything else.
- Every element takes `color`, `background`, `background-color`, `font-size`, `font-weight`,
  `text-align`, `padding`, `gap` and `border-radius` in its inline style.
- Edits go to everyone editing the canvas at once, and merge with what the Agent writes.

| `@sixb/core/artifacts/live` | |
| --- | --- |
| `boardElements(source)` | Every static element: its address, kind, source range, and first words |
| `setBoardText`, `setBoardImage`, `setBoardStyle` | An edit, as changes to the source |
| `mergeBoardText(source, address, base, typed)` | Typed words, merged with changes since `base` |
| `applyBoardEditToText(text, edit)` | Makes it in the board's `Y.Text` |
| `boardFramePatches(before, after)` | What a frame showing `before` patches to show `after` |

A board's frame link serves it for editing with `?sixb-edit`. The frame's `edit` request then
turns editing on, and takes `edit.patch`. With `typing: false`, picking an element types nothing
into it, as when the reader picks what to comment on.

- Transfer a `MessagePort` with the first `edit` request after the frame loads. The frame reports
  `edit.hover`, `edit.select` (with where the reader clicked) and `edit.text` through that port
  alone, and `zoom`: a pinch, ⌘-scroll, or ⌘ +, − and 0 over the page, which the browser then
  doesn't zoom. A frame with no port leaves zooming to the browser.
- The board's scripts can't post on the port: the frame takes it before they run, and they never
  see the request that hands it over. The frame reports only the reader's own clicks and keys.
- They can still rewrite what an element holds, so take `edit.text` only for the element the
  reader picked, and stop taking it once `boardFramePatches` returns null.

## Comment on an artifact

Whoever reads an artifact reads its comments and adds their own. A comment on a canvas can be about
a board, or an element of one; a comment on a video, about an instant (`at`, in milliseconds), its
scene, and a `point` on the frame. Within a scene, the instant is kept as an `offset` into it, so
the comment follows the scene when a later version moves it; `placeVideoComment` places it in a
version. Its author, or anyone who may change the artifact, resolves or deletes it; only its author
edits its words. Replies go one level deep. A copy of the artifact, such as a forked
conversation's, keeps no comments.

```ts
const { comments } = sixb.artifacts

const comment = await comments.create(artifact.id, {
  body: "Make the title warmer.",
  anchor: { board: "welcome", element: "body>main:0>h1:0", label: "Welcome back" },
})
await comments.create(artifact.id, { body: "Done.", parentId: comment.id })

await comments.update(artifact.id, comment.id, { body: "Make the title warmer, and shorter." })
await comments.resolve(artifact.id, comment.id)
```

| To | `sixb.artifacts.comments` | HTTP |
| --- | --- | --- |
| List | `list(id)` | `GET /api/artifacts/{id}/comments` |
| Read one | `getById(id, commentId)` | |
| Add, or reply | `create(id, input)` | `POST /api/artifacts/{id}/comments` |
| Edit its words | `update(id, commentId, { body })` | `PATCH /api/artifacts/{id}/comments/{commentId}` |
| Resolve | `resolve(id, commentId)` | `POST /api/artifacts/{id}/comments/{commentId}/resolve` |
| Open again | `reopen(id, commentId)` | The same, with `{ "resolved": false }` |
| Delete, with its replies | `delete(id, commentId)` | `DELETE /api/artifacts/{id}/comments/{commentId}` |

- An anchor records the revision its author saw, and the element's first words. These still name
  the element once it is gone. Its `point` places the comment's pin on the board, as fractions of
  the board's width and height.
- Each comment names its author in `authorName`, as their profile does, or `null` for someone the
  project no longer knows. One the Agent wrote for its author has `origin`, its run and
  conversation, and is not edited.
- An edited comment has `editedAt`, when its words last changed.
- A visitor of a [link to the artifact](#share-a-link), or of a
  [shared link](../auth/shared-access.md#share-an-objects-artifacts) to an object that holds it,
  comments as a guest: `author.type` is `guest` and `authorName` the name they gave. Only someone
  who may change the artifact resolves or deletes a guest's comment, and nobody edits it.
- A guest reads only the threads started by a guest of the same link, with every reply in them,
  yours included. Threads your team starts stay internal: to a guest, they do not exist.
- Each change sends `artifact.commented` to whoever reads its thread. In a guest's thread, it
  names the link as `shareGrantId`.
- An artifact holds at most 1,000 comments, each up to 4,000 characters; guests write at most 200
  of them.
- `quoteArtifactComment(comment)` from `@sixb/core/artifacts` writes a comment as the Agent reads
  it, with where it is and its id, for a message that asks the Agent to act on it. The Agent then
  resolves each comment it addressed, and replies to the ones it can't, with
  `sixb artifacts comments`.

## Write a document

A document is Markdown with tables, footnotes, and task lists. A few conventions shape its page:

- The first `#` heading is the title, and the paragraph after it is the lede.
- `## ` and `### ` headings are its sections, which a link can open at.
- A quote that starts with `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, or `[!CAUTION]`
  becomes a callout.
- An image with a title alone in its paragraph becomes a figure, and the title becomes its
  caption: `![Revenue by region](figures/revenue.png "Revenue by region, Q3")`.
- Table columns of figures align right.

### Design a document

When a document should look like your business's own, such as a proposal, a contract, or a letter,
write it as HTML in `document.html` with its own stylesheets, fonts, and images beside it. It
renders exactly as they say, on white paper. An `@page` rule with a size gives it pages:

```text
proposal/
├── document.html
├── design.css        @page { size: letter; margin: 0.75in 0.85in; }
├── fonts/brand.woff2
└── images/logo.svg
```

- It shows as the pages it prints on. On a phone, where those would be too small to read, it is one
  sheet whose text wraps to the screen, with a gap where each page breaks.
- Pages break where its CSS says: `break-before: page` starts a new page, and `break-inside: avoid`
  keeps a block whole.
- It may hold any markup that lays out text, tables, figures, and pictures, styled by any CSS.
  Nothing in it runs: publishing refuses scripts, `on…` handlers, `<iframe>`, `<form>`, and
  `<base>`.
- Its images are files in the artifact or another artifact's, and its stylesheets are files in the
  artifact or on a CDN such as Google Fonts.
- Its headings form its outline and the sections an address names, as a Markdown document's do.
- Its words are [edited in place](#edit-in-the-app) in the app, live, by everyone at once.
- A version holds everything it shows: to share a design between documents, keep it in a
  [skill](../models/tools-and-authorization.md#add-a-skill) and copy its files into each one.

### Show live data in a document

A designed document an object [holds](#hold-an-artifact-in-an-object), such as a contract's
proposal, shows that object's values and its [queries'](#declare-a-query) rows as each reader reads
them. Name the object's type, then mark each value, with the text it shows until it is read:

```html
<head><meta name="sixb:object-type" content="Contract"></head>
<h1 data-sixb-field="client.name">Example Landscaping</h1>
<span data-sixb-field="fee" data-format="money" data-currency-field="currency">$4,000</span>
<tr data-sixb-each="query:past-work">
  <td data-sixb-field="title">Phase 1</td>
  <td data-sixb-field="signedAt" data-format="date">March 2, 2026</td>
</tr>
```

| Markup | Shows |
| --- | --- |
| `data-sixb-field="number"` | A property of the object that holds it |
| `data-sixb-field="client.name"` | A property of what one of its links reaches |
| `data-sixb-field="scope.services[job-flow].amount"` | A list's item, by its `id` |
| `data-sixb-each="milestones"` | The element once per item of a list or a link; fields inside read the item |
| `data-sixb-each="query:past-work"` | The element once per row of `queries/past-work.json` |
| `data-sixb-field="query:past-work.total"` | How many rows the query matched |
| `data-sixb-each="query:by-status.facets.status"` | The element once per facet value; fields `value` and `count` |
| `data-format="money"`, `number`, `percent`, `date` | Formatted for `<html lang>`; `money` takes `data-currency="USD"` or `data-currency-field` |

- The object is the one of that type that holds the document, as the reader reads it. When none
  does, as with a template, or several do, its fields keep their written text, and so does
  anything the reader can't read. A value they are not cleared for shows `•••`.
- A query can start from that object: `{ "kind": "traverse", "input": { "kind": "holder" }, … }`.
- Values update as the objects change. While its words are edited in place, it shows the written
  text, and fields take no typing.
- Publishing warns `field_unknown` for a field that reads nothing the type holds, and refuses a
  document whose author can't read the type.
- [Creating a version](#versions-and-restore-points) writes the values in, as whoever creates it
  reads them: everyone who reads or prints that version sees those values, including ones they
  could not read live. Its fields stay marked, so the next version shows live data again, with
  those values as its written text. A repeated element is written once per item, and its copies,
  one after the other, read as one.
- An open version's PDF shows the values whoever asks reads.
- Fields can't go on `<style>`, `<title>`, `<textarea>` and other elements whose text isn't markup.
- `sixb.artifacts.query(id, "holder")` reads the object, with what the links its fields read
  through reach.
- A document computes nothing: a total or an instalment is a property the object keeps.

### Print a document to PDF

A designed document downloads as a PDF: **Download** › **PDF** in the app. It prints in Chromium,
on the paper its `@page` rule sets, with its backgrounds, once its fonts and images have loaded.
Its `document.html` is not offered: without its stylesheets and pictures, it would not look like
the document.

```ts
const pdf = await sixb.artifacts.pdf(artifactId) // { status: "printing" }, then:
// { status: "ready", file: FileRef, pages: 6 }
```

- The first ask prints it, which takes a few seconds: ask again until it is `ready`. Over HTTP,
  `POST /api/artifacts/{id}/versions/{version}/pdf` answers the same, and `GET` on the same path
  downloads it.
- The [worker](../cli/overview.md#production-services) prints it in a sandbox of the project, whose
  image needs Node.js and Playwright's Chromium, as the Sixb agent image has. A sandbox without a
  browser is a failure that says so.
- A PDF is kept for what the version prints: a version restored or frozen as it was finds it, and
  a change to any of its files prints it anew.
- When it could not be printed, asking answers `{ status: "failed", reason }` until you ask with
  `{ retry: true }` (`?retry=true` over HTTP), which prints it again.
- A project without a [sandbox provider](../sandboxes/overview.md) prints nothing: asking fails
  with `pdf_unavailable`, and the app offers no download.
- Write the rules a phone lays it out by as `@media screen and (max-width: …)`: paper as narrow as A5
  would match a rule without `screen` when printed.

## Write a sheet

A sheet is `workbook.json` and one CSV per sheet under `sheets/`. The CSV holds raw values; the
workbook says how to read them:

```json
{
  "sheets": [
    {
      "name": "Regions",
      "frozenColumns": 1,
      "columns": {
        "Visits": "number",
        "Within SLA": { "type": "percent", "decimals": 1 },
        "Change": { "type": "percent", "decimals": 1, "signed": true },
        "Parts cost": { "type": "currency", "compact": true }
      },
      "descriptions": { "Within SLA": "Priority calls restored inside the agreed time." },
      "totals": { "Visits": "sum", "Within SLA": "average", "Parts cost": "sum" }
    }
  ],
  "charts": [{ "name": "sla", "type": "bar", "sheet": "Regions", "x": "Region", "y": "Within SLA" }]
}
```

```text
sheets/Regions.csv
Region,Visits,Within SLA,Change,Parts cost
North,1284,0.961,0.042,182400
Central,962,0.934,-0.013,141950
```

- A column is `text` unless the workbook gives it a type: `number`, `currency`, `percent` (written
  as a fraction, `0.961`), `date` (`2026-09-30`), `link` (a full `https://` or `http://` address),
  `image` (the path of an image file in the artifact), `boolean` (`true` or `false`, shown as a
  checkbox), or `tag` (a label shown as a chip, colored by `tones`: `positive`, `warning`,
  `negative`, `neutral`, or `chart-1` to `chart-5`).
- `highlight` shades a numeric column by value across the whole column: `bars`, a `scale` from
  light to dark, or `diverging` colors either side of zero.
- Values are formatted in the reader's locale, so write them without symbols or separators.
  `compact` shows a number or currency as `$182K` or `1.2M`; `signed` puts `+` on positive
  numbers, currencies, and percents.
- `totals` pins a row under the sheet with a column's `sum`, `average`, `min`, `max`, or `count`
  of the rows the reader sees, so a filter changes it; the first column without a total says
  "Total". Leave total rows out of the CSV. `descriptions` explain a column on its header, in at
  most 300 characters.
- A column with a `formula` computes each row from the others, as an Excel table's columns do:
  `"Margin": { "type": "percent", "formula": "([@Revenue]-[@Cost])/[@Revenue]" }`. `[@Name]` is
  this row's value, `[Name]` the whole column inside `SUM`, `AVERAGE`, `MIN`, `MAX`, or `COUNT`, and
  `IF`, `IFERROR`, `AND`, `OR`, `NOT`, `ISBLANK`, `ROUND`, `ABS`, `LEN`, `LOWER`, `UPPER`,
  `CONCAT`, `YEAR`, `MONTH`, and `DAYS` are there too. The CSV names the column and leaves its
  values empty. Publishing refuses a formula naming a column the sheet lacks, columns that compute
  from each other, and a result the column's type can't show, and warns of rows that compute to
  `#DIV/0!` or `#VALUE!`. The `.xlsx` keeps each cell's formula.
- `frozenRows` (default 1, the header) and `frozenColumns` (default 0) stay in view while the
  sheet scrolls; `widths` sets columns' widths in pixels.
- A chart is a `bar`, `line`, `area`, `pie`, or `scatter` chart of up to five `y` columns against
  an `x` column. Its `name` is its address, so keep it across versions and rename it by its
  `title`. Bar and area charts can be `stacked`; a pie has one `y` column and at most five rows.
  A bar chart's `line` columns draw over its bars, on a right axis when their type differs; a
  scatter places a point per row by two numbers; and `aggregate` charts raw rows by their `x`
  value: the `sum` or `average` of `y`, or the `count` of rows.

Publishing reads every typed cell and every chart against its sheet and refuses the version with
the file, row, and column to fix. A sheet holds at most 200 columns and 100,000 rows, and a
workbook 20 sheets and 10 charts.

A sheet opens as a workbook: the name box and the active cell's value above the grid, where typing
a cell or range such as `B4` or `A1:D12` in the name box goes there, and the sheet tabs with the
selection's figures below it. Each column's menu sorts by it, filters it, fits it to its values, freezes the columns up to it, or
hides it; these arrange the reader's view and change nothing in the artifact. A text or link column
filters by a checklist of its values, a number or date column by a condition such as greater than
or between, and the status bar counts the rows the filters keep. Readers fit a column by
double-clicking its edge too, select cells, rows,
or columns to see their sum, average, min, max, and count, read a cell's whole value above the
grid, find values with ⌘F or Ctrl+F, copy cells as a table that pastes into other spreadsheets, and
download each sheet as CSV or the whole workbook as an `.xlsx` file, with its column formats, frozen
panes, widths, links, checkboxes as booleans, highlights as conditional formats, and totals as
`SUBTOTAL` formulas. A CSV or TSV `file` artifact opens in the same grid.

### Live rows

A sheet can read its rows from one of the version's [queries](#declare-a-query) instead of a CSV,
so each reader sees the project's objects as they are when they open it:

```json
{
  "name": "Overdue",
  "query": "overdue",
  "columns": {
    "Invoice": { "from": "number" },
    "Customer": { "from": "customer.name" },
    "Amount": { "from": "amount", "type": "currency" },
    "Due": { "from": "dueDate" }
  },
  "totals": { "Amount": "sum" }
}
```

- `query` names `queries/<name>.json`, a query of rows; the sheet has no `sheets/<name>.csv`.
- Its columns are those `columns` lists, in order. Each shows a property in `from`, or
  `<link>.<property>` of a link the query expands, or computes with a `formula`.
- Without `type`, a column takes its property's: numbers, dates, booleans, an enum as a tag, the
  rest as text. Formats, totals, charts, and downloads work as on any sheet.
- A value the reader is not cleared for shows locked, as does a formula, total, or chart over it; a
  download leaves it empty. The sheet names the columns the reader lacks permission to see and
  tells them to ask an admin of the project. It shows up to 10,000 rows and says when there were
  more.
- A live sheet is read-only in the app. A document, deck, or canvas that shows its range or chart
  shows each reader their rows.
- Its rows follow the objects: when one the query reads is created, changed, deleted, or linked,
  the open sheet reads them again, about a second later.

## Write slides

A deck is `index.html` with one `<section class="slide">` per 1280×720 slide, and the CSS and
images it loads beside it by relative path. Sixb adds a kit and a small runtime to the page: they
scale the slides to fit, number them, apply your app's theme and dark mode, and give the reader
previous and next, an overview of every slide, and present, where the slide fills the page.

```html
<section class="slide title">
  <p class="eyebrow">Q3 2026</p>
  <h1>Restorations within SLA reached 94%</h1>
  <p>Up from 88% in Q2</p>
</section>
<section class="slide stat">
  <h2>Revenue grew 9.6%</h2>
  <div class="value">$2.14M</div>
  <div class="label">Service revenue, Q3</div>
  <p class="source">Field service records</p>
</section>
```

- A slide picks a layout by class: `title`, `section`, `stat`, `split`, `chart`, `table`, `quote`,
  or `image`. `.eyebrow` sits above a heading and `.source` at a slide's foot.
- The kit reads your theme's tokens as CSS variables (`--foreground`, `--primary`, `--chart-1` to
  `--chart-5`, `--font-sans`, …). A deck's own CSS overrides the kit and the theme.
- Slides open in a sandboxed frame from a short-lived link. A deck runs its own scripts, but it
  can't read the app's cookies or call the API as the reader, and it loads only its own files and a
  few public CDNs (jsDelivr, cdnjs, unpkg, and Google Fonts). It opens no windows and never leaves
  its frame: a link to a web page opens in a new tab when the reader follows it.
- A link to another artifact (`<a href="artifact:…">`) opens it where the reader is.
  `<sixb-embed src="artifact:…#chart=revenue">` shows another artifact on a slide: a chart, a
  range, a section, or a slide of another deck, drawn by the app over the slide at the size the
  deck gives the box, as documents show it. `<img src="artifact:…/figure.png">` shows an image
  file of another artifact, and `<video>`, `<audio>`, and `<source>` play its video and sound
  files the same way, a `<video>`'s `poster` and a `<track>`'s captions too. Each shows only what
  its reader can open; anything else is an empty box. Thumbnails and the overview show each box
  empty, with its `title`.
- `?part=4` opens a deck at slide 4, and `![…](artifact:…#4)` shows that slide in a document.
- [The check](#check-what-a-reader-sees) warns of each slide with content past its edge or over the
  footer, overlapping or cut off text, text under 18px or under WCAG AA contrast in light or dark
  mode (only the mode a deck's `theme.json` pins, with its tokens), or a broken image.

## Write a page

A page is `index.html` and the files it loads beside it by relative path: scripts, styles, images,
and data as JSON. Use one for what reads best as a small web app: a dashboard, a calculator, a
planner, an interactive explainer. It opens in the same sandboxed frame as slides, filling the
viewer and scrolling as a page does.

```text
fleet-planner/
├── index.html
├── app.js
├── style.css
└── data/units.json
```

```html
<!doctype html>
<html lang="en">
  <head>
    <title>Fleet planner</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main>
      <p class="eyebrow">Q4 2026</p>
      <h1>Fleet planner</h1>
      <p class="lede">Crews and vans needed for next quarter's service visits.</p>
      <div class="grid">
        <div class="card stat"><div class="label">Visits</div><div class="value">1,284</div></div>
      </div>
    </main>
    <script src="app.js"></script>
  </body>
</html>
```

- Sixb adds a kit and the runtime to the page, as it does to a deck. The kit makes plain HTML look
  finished in your app's theme: `<main>` is a centered column, and headings, tables, forms, and
  buttons are drawn like the app's. A page picks a few components by class: `.eyebrow`, `.lede`,
  `.card`, `.grid`, `.row`, `.stat` (with `.label`, `.value`, `.delta`), `.tag`, `.callout`,
  `.note`, and `.table-scroll`.
  The page's own CSS overrides the kit and the theme, and text takes the colour the page gives
  its body: a page with its own light background reads the same in dark mode.
- The page's `<title>`, else its first `<h1>`, names it in cards and lists.
- A page runs its own scripts, with the same limits as a deck: it can't read the app's cookies or
  call the API itself, and it loads only its own files and a few public CDNs (jsDelivr, cdnjs,
  unpkg, and Google Fonts). Data that isn't your project's, such as figures you were given, goes
  in JSON files published beside it, read with `fetch`. A chart drawn on a canvas redraws on the
  window's `sixb:theme` event, which fires when the app sends its theme, light or dark.
- `window.sixb.query(name)` reads one of the version's [queries](#declare-a-query) as the reader,
  with their rights, so the page shows your objects as they are when it opens:

  ```js
  const { objects, total, truncated } = await sixb.query("overdue")
  ```

  - It resolves to what `GET /api/artifacts/{artifactId}/versions/{version}/queries/{name}`
    returns: rows as `POST /api/objects/query` returns them, or `{ kind: "facets", total, facets }`.
    A query the reader can't run, or one the version doesn't hold, rejects with the API's error.
  - A value the reader isn't cleared for is missing from a row's `properties` and listed in its
    `redactions`. Show it as locked, as a live sheet does, and lock any total that reads it.
  - A query takes no parameters: the page filters and sorts its rows. Decks and canvas boards read
    queries the same way.
  - When the objects a query reads change, the app reads it again and fires `sixb:query` on the
    window, with the query's name in `detail.name`, for each query the page read. Read it again
    and draw:

    ```js
    addEventListener("sixb:query", (event) => {
      if (event.detail.name === "overdue") load()
    })
    ```
- `window.sixb.state` keeps JSON values for each reader, across the page's versions, so a
  planner opens where they left it: `await sixb.state.set("inputs", { rate: 450 })`, then
  `get`, `delete`, and `keys`. Each reader gets 100 keys, 64 KB a value, and 1 MB in all. A
  page has no other storage. *Reset page data* in the viewer's menu clears a reader's values,
  and on the server `sixb.artifacts.state(id)` reads and writes the caller's.
- A link to another artifact (`<a href="artifact:…">`) opens it where the reader is, and
  `<sixb-embed src="artifact:…#chart=revenue">` shows one on the page, as it does on a slide: the
  app draws the artifact over the box and keeps it there as the page scrolls.
- [The check](#check-what-a-reader-sees) loads a page at 1280px and at a phone's 390px, and warns of
  content past the screen's right edge, overlapping or cut off text, text under 12px, a control
  under 24px, low contrast, a broken image, or a script error.

## Write a canvas

A canvas is `canvas.json`, listing its items on an endless board, with the HTML files its boards
show beside it. Use one for what reads best laid out side by side: several screens of a flow, a
brainstorm or a retro, a diagram, a mood board.

```json
{
  "items": [
    { "id": "first-run", "type": "section", "x": 0, "y": -120, "w": 1020, "h": 964, "title": "First run" },
    { "id": "welcome", "type": "board", "file": "boards/welcome.html", "x": 0, "y": 0, "w": 390, "h": 844, "title": "Welcome" },
    { "id": "region", "type": "board", "file": "boards/region.html", "x": 630, "y": 0, "w": 390, "h": 844 },
    { "id": "next", "type": "arrow", "from": "welcome", "to": "region", "label": "Get started" },
    { "id": "ask", "type": "note", "x": 630, "y": 1010, "w": 300, "text": "Skip this screen with GPS?" },
    { "id": "title", "type": "text", "x": 0, "y": -300, "text": "Field app onboarding", "size": "xl" },
    { "id": "paid", "type": "shape", "shape": "diamond", "x": 1100, "y": 1010, "w": 200, "h": 140, "text": "Paid?" },
    { "id": "sla", "type": "embed", "src": "artifact:art_k3m9q2x7tp#chart=sla-trend", "x": 1500, "y": 0, "w": 640, "h": 400 }
  ]
}
```

| Item      | Is                                                                                   |
| --------- | ------------------------------------------------------------------------------------ |
| `board`   | An HTML file of the canvas, shown as a page `w` by `h`: a screen, a mockup, a poster |
| `section` | A group's heading, drawn at the top left of the region it names                      |
| `note`    | A sticky note of plain text that grows to hold it; `tone` picks its color            |
| `text`    | A label or a heading, `size` `s`, `m`, `l`, `xl`, or `xxl` (120 px, a title)          |
| `shape`   | A `rect`, `ellipse`, or `diamond`, with optional text                                |
| `arrow`   | From one item, or a point `{ "x", "y" }`, to another, with an optional `label`, `dashed` |
| `embed`   | Another artifact, or a part of one, at a size                                        |

- Each item has an `id` of lowercase letters, digits, and hyphens, and sits at `x` and `y` in
  pixels. Items draw in the order listed, and a canvas opens fitted to everything.
- Boards are pages: Sixb adds the page kit and runtime to each, and boards may share CSS and
  images beside them (`boards/shared.css`).
- `artifact:…#welcome` opens the canvas zoomed to that board or section; a document embeds a board
  with `![Welcome](artifact:…#welcome)`. A canvas holds at most 1,000 items and
  100 boards; sizes run from 40 to 8,000 pixels and positions within ±100,000.

Readers drag or scroll to pan, pinch or ⌘-scroll to zoom, fit everything with the controls, and
press the zoom to go to 100%. Boards and embeds run live once the view shows them at half their
size, or 360 pixels wide while a board has no preview yet, up to 8 at once, and keep running as
the reader zooms out. Double-click a board, press Enter on it, or press the button by its name to
open it: it opens at its own size and answers like a page, ← and → step through the boards in
order, and Esc goes back to the canvas. In an opened board, a button or a `#` link whose words are
the label of an arrow leaving it opens the board the arrow points to.

To link to one board or section, press the link button by its name. The link opens the canvas zoomed
to it, with it selected. Copied from an opened board, it opens that board full screen. The link
follows the item when it is moved or renamed; once the item is deleted, the whole canvas opens.

The page's address follows too: it names the board or section you select, or the board you open. A
click beside it, or Esc, lets go of it, and the address is the whole canvas's again.

A running board is a page the reader uses in place, without opening it:

- Clicks, typing, and selecting text reach the page. The wheel pans the canvas unless the page
  scrolls under the pointer; on a touch screen a tap reaches the page and a drag pans. Pinches,
  ⌘-scroll, and ⌘ +, − and 0 zoom the canvas, and Space held drags it from anywhere.
- A button or a `#` link whose words are the label of an arrow leaving the board glides the canvas
  to the board the arrow points to.
- While the canvas is edited or a comment placed, boards take no clicks: dragging over one pans.

An opened board zooms as the canvas does, and its page takes the size the reader wants:

- It opens whole; a page taller than wide opens fitted to its width and scrolls, like a document.
- The zoom bar, a pinch or ⌘-scroll over the page, ⌘ +, − and 0, and a double-click beside it
  zoom the board, never the browser.
- Its right edge, bottom edge, and corner resize the page for the reader alone: it is laid out
  again at that size, a responsive mockup reflowing at a phone's width. Edges snap to the board's
  size, the full page, and common screens; Alt drags freely. The **Size** menu offers the same.
- A common screen's width carries to the boards the reader steps to, each at its own height or
  full page, so a flow is walked at a phone's width. **Back to board size** ends it.
- Nothing is saved. Whoever may change the canvas can press **Keep this size**: it starts
  editing if needed, the board takes that size on the canvas as resizing it there does, and Undo
  puts it back.

Publishing warns of boards that overlap and of notes or text on a board.
[The check](#check-what-a-reader-sees) opens each board at its own size, and warns of what it warns
of on a page.

Each board also gets a preview: a picture of it in light and dark, or in the mode `theme.json`
pins, shown in place of the board until it runs, in the reader's mode. Each comes in two sizes:
`full`, a PNG of the board at its own size, and `small`, a WebP at most 480 pixels wide, shown
while the board is drawn small. While it is rendered, the board shows its outline, or its last
preview when it changed, and the viewer shows the new one as soon as it is ready.

- The [`render` worker](../cli/overview.md) pictures them in a blank sandbox of the project, which
  reaches only the CDNs a board may load from, however the version was published: by the Agent,
  in the app, or over the API. Without sandboxes, boards have no preview. The worker waits until
  the canvas has not been written for 15 seconds, so a canvas edited live is pictured once, as it
  is when people pause.
- A preview is named by what the board shows: its HTML, the files it can load, and its size, in
  its canvas. Moving a board keeps its preview, whoever saves the canvas; resizing it or changing
  what it loads renders a new one. A board kept as it was keeps the picture it was first given.
- A board whose page does not load whole, a file or a font that fails, gets no preview and shows
  its outline: a broken picture would stay.
- A board that reads a query is pictured with the data its publisher could read when they
  published it, which everyone who can open the canvas then sees in its preview; publishing warns
  of it. In a canvas with queries, a change someone else saves renders the previews again,
  with their data, and a copy of the canvas, such as a forked conversation's, gets none of them.
- `GET /api/artifacts/{artifactId}/versions/{version}/boards/{board}/preview?theme=dark&size=small`
  serves one to whoever reads the version, and reading or publishing a version says which boards'
  previews are `ready`, `pending`, or `none`.

## Write a video

A video is a [HyperFrames](https://hyperframes.heygen.com) project. Its `index.html`,
the root composition, hosts one scene per `<template>` file, and each scene is HTML and CSS over
the footage, sound, and images it plays.

```text
index.html          the root composition: the frame's size, and a host per scene
scenes/<id>.html    a scene: one <template> holding its composition
media/<name>        the footage, sound, and images the scenes play
```

```html
<!-- index.html, in its <body> -->
<div data-composition-id="main" data-width="1920" data-height="1080" data-fps="30">
  <div data-composition-id="intro" data-composition-src="scenes/intro.html"
       data-start="0" data-duration="4" data-label="Opening"></div>
  <div data-composition-id="demo" data-composition-src="scenes/demo.html"
       data-start="intro" data-duration="12"></div>
</div>
```

```html
<!-- scenes/demo.html -->
<template>
  <div data-composition-id="demo" data-width="1920" data-height="1080">
    <video src="media/demo.mp4" muted playsinline></video>
  </div>
</template>
```

- A scene's `data-start` is a number of seconds, another scene's id, to start when that one ends,
  or `intro + 0.5` and `intro - 0.5`, to start that much later or sooner. `data-duration` is its
  length, and `data-label` its name as a chapter.
- A root that plays something itself, such as a soundtrack, gives its own `data-duration`. No
  scene ends a frame or more after a root's `data-duration`.
- The root's `data-poster="2.5"` names the instant, in seconds, the video shows before it plays,
  on its card and in the player. Without one, it shows the middle of its first scene, before the
  next one comes in.
- A scene file's composition has its host's `data-composition-id`, the scene's id in addresses
  and comments. Every file a scene plays or nests is one of the version's; one it plays may also
  be another artifact's, by its address.
- `artifact:…#demo` opens the video at a scene, and `artifact:…#t=12.5` at an instant.
- A video holds at most 200 scenes and plays at most 10 minutes. Its frame is at most 3,840 pixels
  a side, in even numbers, at 24, 25, 30, or 60 frames a second, 30 by default. Each HTML file
  is at most 1 MiB, and a version holds at most 50 video and sound files.

The app plays a video as HyperFrames does, in a sandboxed frame, with the runtime release the
agent image renders with (0.9.68):

- Its scenes are its chapters, on the timeline and beside the player.
- A comment is placed on the paused frame, at any instant: it keeps its scene, how far into it,
  and the point clicked. Once a scene is cut or moved, its comments move with it; one on a scene
  that is gone says so.
- Keys: Space or K, J and L (10 s), ← and → (5 s, a frame with Shift while paused), `,` and `.`
  (a frame), Home, End, M (mute), F (fullscreen), C (comment).
- Settings › Copy link gives a link that opens the video at the instant shown.

People [edit a video](#edit-a-video) in the app, live.

The Agent makes videos and revises them, from what it records of your app in its sandbox, the
footage and sound you give it, and what your models make:

- Its copy of a video holds the scenes, not the recordings: it edits footage from the transcript,
  the cuts and a proxy. The clips you attach go in as you sent them, never copied into its
  sandbox, and an update keeps every recording its scenes still play without uploading it again.
- Each publish is checked with HyperFrames on the files the export renders, for what breaks, and
  the Agent looks at a contact sheet of every scene's start, middle and end before it says the
  video is ready. A sandbox whose network leaves out the font and script CDNs checks without them,
  and says so.
- It acts on comments left at an instant, then resolves or answers them.
- Style, pacing and formats belong in your project's instructions or skills: the framework sets
  none.

### Export a video

A video downloads as an MP4, H.264 and AAC, rendered in the project's sandboxes:

```ts
const mp4 = await sixb.artifacts.video(artifactId) // { status: "rendering", progress }, then:
// { status: "ready", file: FileRef, durationMs: 20000, sizeBytes: 31457280 }
```

- The first ask renders it: ask again every few seconds until it is `ready`. `progress` says how
  many of its segments are done, one per scene and one for the sound, then that they are being
  joined. `{ render: false }` (`?render=false`) reads where it stands without asking:
  `{ status: "idle" }` until someone asks for it. If an export's job was lost, it can say
  `rendering` until someone asks again: `{ render: true }`, or the app watching the export, does.
  Over HTTP, `POST /api/artifacts/{id}/versions/{version}/video` answers the same, and
  `GET` on the same path downloads it. From a terminal:
  `sixb artifacts export <id> --output film.mp4`.
- An [action](../actions/overview.md#use-an-artifact) takes the MP4's `file` from
  `sixb.artifacts.video()` to store it in an object, as its requester reads it.
- Each scene renders on its own and is kept: a version that changes one scene renders that scene
  again, and the scenes it overlaps, and reuses the others. The sound is mixed once for the whole
  video, so music that runs across a cut plays on unbroken.
- How long it takes depends on what the scenes show. 20 seconds of 1080p footage under blurred
  halos, glass cards and moving particles, in four scenes, take about 22 seconds with each scene
  in its own 4-vCPU sandbox, and 87 seconds one scene after the other; editing one scene then
  takes about 21 seconds. A scene of titles takes a few seconds more than it lasts.
- Blur and `backdrop-filter` cost the most: Chromium draws them without a GPU.
- A scene that fades in over the one before renders about twice slower than one that starts on a
  cut, as it renders with the end of the scene before.
- The [`render` worker](../cli/overview.md) renders it in sandboxes whose image has HyperFrames and
  FFmpeg, as the Sixb agent image has them, with at least 3 GB of memory for its fast capture.
  Each worker renders two segments at once; more workers render more.
- When it could not be rendered, asking answers `{ status: "failed", reason }`, which names the
  scene, until you ask with `{ retry: true }` (`?retry=true`), which renders what failed again.
  With `lacks: "sandbox_tools"`, the sandboxes have no HyperFrames, or another release: a retry
  fails the same until their image has it. The app then says export is not available.
- A project without a [sandbox provider](../sandboxes/overview.md) renders nothing: asking fails
  with `video_unavailable`.
- Each scene also gets a still, a picture of its chapter's middle, a few seconds after the video is
  published: `GET /api/artifacts/{id}/versions/{version}/scenes/{scene}/still`. The video's poster,
  `GET …/versions/{version}/poster`, is the instant its root's `data-poster` names, or the first
  scene's still: the frame the player opens on.

## Declare a query

A sheet, a page, a deck, a canvas, or a designed document can hold queries over your objects
rather than a copy of them. Each is a file `queries/<name>.json` holding what `sixb objects query
--file` runs, and each reader runs it with their own rights: they get the objects they can view,
without the marked properties they are not cleared for.

File: `queries/overdue.json`

```json
{
  "kind": "limit",
  "limit": 200,
  "input": {
    "kind": "filter",
    "input": { "kind": "start", "objectTypeId": "Invoice" },
    "predicate": { "op": "eq", "propertyId": "status", "value": "overdue" }
  }
}
```

- A file may also hold `{ "query": … }`, or `{ "query": …, "facets": [{ "propertyId": "status",
  "limit": 10 }] }` to count rows by value, as `sixb objects facets --file` takes it.
- Publishing runs each query once as its author and refuses one they could not run, naming the
  file and where in it. `page`, `vector`, and `rerank` are refused: Sixb pages the result, and a
  search would bill every reader who opens the artifact. A Markdown document holds no queries; a
  [designed one](#show-live-data-in-a-document) does.
- A query returns only what its author can read: one that would return a marked property they
  are not cleared for, on its rows or on an object an `expand` attaches, or member profiles they
  may not view, is refused. Use a `project` node to leave those properties out.
- A version holds up to 20 queries of 64 KB each. A query returns up to 10,000 rows, and
  `truncated` says when there were more.
- A sheet shows a query's rows as its [live rows](#live-rows), and a page, a deck, or a canvas
  board reads one with `sixb.query("overdue")` (see [Write a page](#write-a-page)). What an open
  artifact shows is read again when the objects its queries read change.
- The header of a version with queries says **Live**, with the time its data was last read, and
  **Refresh** reads every query again. An embed of live data says so under it.
- `sixb.artifacts.query(id, "overdue")` runs one as the caller, as does
  `GET /api/artifacts/{artifactId}/versions/{version}/queries/{name}`. Its `schema` gives the type
  of each property its rows and the links it expands hold, as the caller may view them. A query the
  ontology no longer admits fails with `query_invalid` (409 over HTTP).

From server code, pass query builders as `queries`; each is stored as its file:

```ts
const invoices = sixb.objects(Invoice).query()

await sixb.artifacts.create({
  kind: "page",
  title: "Overdue invoices",
  files: [{ path: "index.html", file: html }],
  queries: {
    overdue: invoices.where((invoice) => invoice.p.status.eq("overdue")).limit(200),
    statuses: { query: invoices, facets: [{ property: Invoice.p.status, limit: 10 }] },
  },
})
```

## Reference another artifact

A document, a sheet, a deck, a page, or an agent's reply can show another artifact, or a part of
it, by its address. A report that shows a sheet's chart stays current when the sheet changes. A
reply pins a created version it describes (`@2`), so that what it shows matches its words; an
address without a version follows the latest one.

```text
artifact:<id>[@<version>][/<file>][#<part>]
```

| Address                                       | Points at                                   |
| --------------------------------------------- | ------------------------------------------- |
| `artifact:art_k3m9q2x7tp`                     | The artifact, at its latest version         |
| `artifact:art_k3m9q2x7tp@2`                   | Version 2, created, which never changes     |
| `artifact:art_k3m9q2x7tp/figures/revenue.svg` | A file inside it                            |
| `artifact:art_k3m9q2x7tp#Regions`             | A sheet                                     |
| `artifact:art_k3m9q2x7tp#Regions!A1:D5`       | A range of a sheet; row 1 is its header row |
| `artifact:art_k3m9q2x7tp#chart=revenue`       | A chart in a workbook                       |
| `artifact:art_k3m9q2x7tp#methodology`         | A document's section, by its heading's slug |
| `artifact:art_k3m9q2x7tp#demo`                | A video's scene                             |
| `artifact:art_k3m9q2x7tp#t=12.5`              | An instant of a video, in seconds           |

In Markdown, an image alone in its paragraph shows the target in place, with the image's alt text
as its caption; a link opens it:

```md
![Revenue by quarter](artifact:art_k3m9q2x7tp#chart=revenue)

The [regional numbers](artifact:art_k3m9q2x7tp#Regions) explain the gap.
```

A range shows as a table formatted the way its sheet formats it, a chart as the chart, a section as
its text, an image file as the image, a video or sound file as a player, a deck as its first slide,
a page live, as tall as it lays out up to 800px and then scrolling, and any other whole artifact as
a card. Under each, a line names the source and whether it follows the latest version or a fixed
one. Something shown inside a shown artifact appears as a link. In a sheet, a `link` or `image`
column cell can hold an address.

Publishing resolves every address in a version against what its author can read, and refuses one
that names nothing, saying what the target has instead, and one pinned to a version still open.
When a change renames or removes something another artifact shows, it publishes with a warning
naming that artifact. A reader who can't open a target sees it as unavailable.

## Hold an artifact in an object

An object can hold an artifact, such as the canvas a meeting is prepared in, in a
[`ref.artifact()` property](../ontology/properties.md#reference-an-artifact):

```ts
await sixb.objects(Meeting).upsert({
  properties: { id: "meeting-1", kickoffDoc: artifactRef(artifact.id) },
})
```

A writer can only give an object an artifact they can change. The artifact stays when the object
is deleted.

Whoever reads the object reads the artifact, and whoever may also edit the object changes it:

| | Reads the object | Also has `can.edit` on its type |
| --- | --- | --- |
| Read every version, comment, follow it live | ✓ | ✓ |
| Change it, create versions, restore it, keep page data with `sixb.state` | – | ✓ |
| Delete it | – | – |

- The reader must see the object and the property: a
  [view condition](../auth/authorization.md#grant-only-some-objects) that hides the object, or a
  [marking](../auth/markings.md) they are not cleared for, hides the artifact too.
- Access tokens reach it the same way, and so does a
  [shared link](../auth/shared-access.md#share-an-objects-artifacts) to the object, which reads
  it, follows it live, and comments as a guest.
- `/artifacts` does not list it: it opens from the object. `sixb.artifacts.holders(id)`, or
  `GET /api/artifacts/{artifactId}/holders`, lists the objects that hold it among those you read,
  with their titles.
- When the agent changes it for someone who may edit the object, the conversation shares it from
  then on.

## Open an artifact

Every artifact has a page at `/artifacts/{artifactId}` that fills the window, over your app's
navigation. Add `?v=2` for a version and `?part=revenue` to open at a document's section, a
sheet (`?part=Regions`), a chart (`?part=chart=sla`), or a canvas's board or section
(`?part=welcome`). `?part=welcome&open=1` opens the board itself, over its canvas.

In an agent conversation, artifacts open beside the chat, each in its own tab, and so do the files
and artifacts they link to. **+** opens another of the conversation's artifacts. Switch tabs without
losing your place, or changes you have not saved; closing a tab with unsaved changes asks first.
Closing the panel keeps its tabs, when it has several, for the next time you open something, and
reloading the page brings them back as they were. On a phone, an artifact fills the screen: its title
opens the list of tabs, and the back arrow returns to the chat.

`/artifacts` lists every artifact you can open, most recently updated first, each with a preview
of its latest version: a sheet's first chart, a document's title and lede, a deck's first slide,
an image. Filter it by kind with `?kind=document`, `sheet`, `slides`, or `file`; the list API
takes the same `kind`. The user menu, search (⌘K), and a conversation's artifact menu link to it.

The link button in an artifact's header copies a link to its page, and the one beside a heading a
link to that section. A link to the latest version keeps following the artifact as it changes; a
link copied from an earlier version stays on it.

An artifact belongs to its owner. Server code that runs as the system, outside any user's request,
reaches every artifact in the project.

## Share an artifact

An artifact is its owner's until they share it. Four things share one:

| Shared through | Who reaches it | What they may do |
| --- | --- | --- |
| [Its owner](#share-with-people), from its page | the people, groups, or project they add | editors change it, viewers read it |
| [A link](#share-a-link) | anyone holding it | read its latest version |
| [A conversation](#shared-in-a-conversation) the agent published it in | everyone who reads the conversation | participants change it, observers read it |
| [An object](#hold-an-artifact-in-an-object) that holds it | whoever reads the object | those who may edit the object change it |

Each reader gets the most any of these gives them. `sixb.artifacts.sharing(id)` lists them all for
the artifact's page: its owner, whom they shared it with, its links, and the conversations and
objects the caller reads that reach it. It answers `null` for an artifact the caller cannot read.

### Share with people

The Share button in an artifact's header lets its owner add people by name or email, their
groups, and everyone in the project, each as a viewer or an editor. Everyone else who reads the
artifact opens the same dialog to see who has access, and to copy the artifact page's link, which
opens for those people only. Your code does the same:

```ts
await sixb.artifacts.share(artifact.id, [
  { principal: { type: "user", email: "ava@example.com" }, role: "editor" },
  { principal: { type: "group", id: "finance" }, role: "viewer" },
  { principal: { type: "project" }, role: "viewer" },
])

await sixb.artifacts.unshare(artifact.id, { type: "group", id: "finance" })
```

| | Owner | Editor | Viewer |
| --- | --- | --- | --- |
| Read every version, comment | ✓ | ✓ | ✓ |
| Change it, create versions, restore it | ✓ | ✓ | – |
| Share it, make links, delete it | ✓ | – | – |

- What others shared with you is under Shared with you in `/artifacts`, and
  `sixb.artifacts.list({ sharedWithMe: true })` lists it (`GET /api/artifacts?sharedWithMe=true`).
- Sharing with someone again replaces their role. Removing them applies at their next request.
- Only its owner shares it: anyone else who reads it is refused with 403 `not_allowed`, and
  someone it isn't shared with with 403 `not_shared`. An unknown or suspended user, an unknown
  group, or the owner themselves is refused with 400 `invalid_share`.
- Every credential reaches what is shared this way, an access token included, as it reaches what
  its principal owns.
- The agent revises an artifact shared with you as an editor in any conversation, which then
  shares it too.

| To | HTTP |
| --- | --- |
| List whom it is shared with, its links, conversations, and objects | `GET /api/artifacts/{id}/sharing` |
| Share it, or change a role | `POST /api/artifacts/{id}/sharing/people` with `{ entries }` |
| Stop sharing it | `DELETE /api/artifacts/{id}/sharing/people?type=group&id=finance` |

### Share a link

Its owner turns on "Anyone with the link" in the Share dialog, under General access, and copies
the link. Whoever opens
it reads the artifact without signing in. It needs no [Share definition](../auth/shared-access.md)
and no role: any owner may share their own artifact this way. From a custom app:

```ts
import { createArtifactLink, revokeArtifactLink } from "@sixb/client"

const { data } = await createArtifactLink({ path: { artifactId }, throwOnError: true })
data.link.url // https://share.northline.com/Xk3f9aB2qLm7Rt4vW8yZ1c

await revokeArtifactLink({ path: { linkId: data.link.id }, throwOnError: true })
```

`url` is the link to send: your app's origin, `/s/`, and the link's secret, or the secret at the
root of your [share domain](../auth/shared-access.md#open-links-on-a-domain-of-their-own) when
you set one. Add `?part=` to it, as to the artifact's page, to open at one part; the link still
gives access to the whole artifact. Whoever may change the artifact can copy it again at any time: `sharing` lists each
link with its `url` for them. Resetting the link revokes it and makes a new one, so the old
address stops opening. In server code, `sixb.artifacts.links.create(id)` returns the link with its
`secret`, and `sixb.artifacts.links.revoke(linkId)` revokes it.

| To | HTTP |
| --- | --- |
| Make a link | `POST /api/artifacts/{id}/links`, 201 with `{ link }` |
| Revoke it | `POST /api/artifacts/links/{linkId}/revoke`, or 404 `link_not_found` |

- **It follows the latest version.** Every change, the agent's included, reaches the guest live,
  as it reaches your team. Nothing needs sharing again.
- **Only the latest.** A guest has no history: what you take out of the
  artifact is gone from their view too. A frame a deck or page opened in keeps showing its version
  until it expires, within an hour.
- **Whoever changes it knows.** While a link is on, a globe shows on Share for everyone who may
  change it, and `sharing` lists the link for them. The agent is told before it writes to it.
- **Guests read none of your data.** A live sheet's rows, a page's queries, and a designed
  document's fields show to a guest as they do to someone who may not read that data. Everything
  else is the artifact's own content and shows in full, including a designed document's version
  once it is created: it keeps the values it showed then.
- **Guests comment** under a name they give, in threads only guests of the same link read, with
  your team's replies, as they do on [an object's artifact](../auth/shared-access.md#share-an-objects-artifacts).
- **It lasts until it is revoked.** Revoking it closes a guest's live connection within seconds.
  It stops opening, and Share stops showing it, once its owner leaves the project; deleting the
  artifact revokes it. A page left hidden signs its guest out after the inactivity window, as any
  shared link does; opening the link again lets them back in.

### Shared in a conversation

When the agent publishes an artifact in a conversation, the conversation shares it: everyone who
reads the conversation reads the artifact, at its latest version, whatever published it.

| | Owner | [Participant](../models/overview.md#share-a-conversation) | [Observer](../apps/activity.md#read-a-conversation) |
| --- | --- | --- | --- |
| Read every version, list the conversation's artifacts | ✓ | ✓ | ✓ |
| Change it, create versions, restore it, keep page data with `sixb.state` | ✓ | ✓ | – |
| Delete it | ✓ | – | – |

- A change saved by anyone who can update it is seen by every reader of every conversation that
  shares the artifact. Its author is whoever saved it; the artifact stays its owner's.
- The agent revises someone else's artifact only in a conversation that already shares it, or
  when an object you may edit holds it. When it revises one you may change this way, or one of
  yours, in a conversation, that conversation shares it from then on, with its history.
- Retrying a turn takes back what it changed: an artifact it put back is no longer shared in a
  conversation only that turn shared it in. One someone changed since stays, and stays shared.
- The owner's other artifacts stay private. An embed or link to one is refused with 403
  `not_shared` for whoever cannot read it, so a page can say it is not shared in this
  conversation; an unknown id is a 404. The difference tells anyone whether an id exists, never
  what it holds.
- An observer's page runs, but keeps nothing: its `sixb.state` values last as long as the tab.
- Only a signed-in session reaches what a conversation shares: an access token reaches its own
  artifacts, and those an object it reads holds.
- `sixb.artifacts.access(id)` says what the caller may do: `owner`, `update`, `read`, or `none`.

To reopen the conversation about an artifact, on any device, list those about it:

```ts
const threads = await sixb.agent.threads.listForArtifact(artifactId)
```

- It lists the conversations you own or take part in, most recently updated first: each one the
  agent wrote the artifact from, and each one a message sent it to with `agentContext.artifact(id)`,
  even before the agent changed it. One you do not read is left out.
- Sending an artifact as context shares nothing: someone in the conversation who does not read the
  artifact still does not.
- It answers `null` for an artifact you cannot read. Over HTTP,
  `GET /api/artifacts/{artifactId}/threads` answers `{ threads }`, or 403 `not_shared` and 404.
- In a React app, `listArtifactThreadsOptions` from `@sixb/client/hooks` reads it with
  `useQuery`. Pass a thread's `id` to `AgentPanel`'s `threadId` to open it.

## Theme an artifact

Artifacts use your app's theme, including dark mode. To style artifacts apart from the rest of
the app, scope token overrides in `app/globals.css`:

```css
[data-sixb-artifact] {
  --font-serif: "Source Serif 4", serif;
}
```

A document, a sheet, a deck, or a canvas can carry its own `theme.json` at its root to pin a mode or override
tokens:

```json
{ "mode": "light", "tokens": { "--primary": "#0f766e", "--radius": "6px" } }
```

It can set colors (`--background`, `--foreground`, `--border`, `--chart-1` to `--chart-5`, and
`--card`, `--muted`, `--primary`, and `--accent` with their `-foreground` pairs), fonts
(`--font-sans`, `--font-serif`, `--font-mono`), and `--radius`. A `file` artifact holds one file,
so a `theme.json` there is that file, not a theme.

A canvas's `theme.json` styles its boards and embeds, and their previews. The canvas they lie on,
its notes, text and arrows, stays in the reader's mode and your app's colors, so a canvas of light
screens shows them on a dark canvas in dark mode.
