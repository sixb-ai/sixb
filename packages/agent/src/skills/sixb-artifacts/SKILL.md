---
name: sixb-artifacts
description: Make, revise or show a deliverable the user should keep (a report, table, deck, video or file) as an artifact. Each kind has its own format and tools.
---

# Artifacts

An artifact is a deliverable the user opens beside the conversation. It has a kind, a title, and
versions: the current one, which your changes go to, and those the user created, which stay
readable as they were. Publish one when the user asks for a report, a document, a table, or
a file, or when the answer is long-form work or data they will read, reuse, or share. When a few sentences answer
the question, answer in the chat.

## Kinds

| Kind | Publish it for | Read first |
| --- | --- | --- |
| `document` | A report, brief, memo, plan, or write-up: anything read top to bottom; designed, a proposal, contract, or letter in a business's own look | `document.md` |
| `sheet` | Tabular data the reader sorts, sums, charts, or downloads: metrics, lists, trackers, exports | `sheet.md` |
| `slides` | A deck to present: a review, a pitch, a plan for a meeting | `slides.md` |
| `page` | A small web app the reader works with: a calculator, a planner, a dashboard with filters | `page.md` |
| `canvas` | Work seen more than read, laid out in two dimensions: screens or frames side by side (a flow, a storyboard, variants, a moodboard), a brainstorm or retro of notes, a diagram | `canvas.md` |
| `video` | Moving pictures with sound: a teaser, a product demo, an explainer, a social clip, a reel or a short cut from the user's clips, a cut of an interview | `video.md` |
| `file` | One file in a format the user asked for (PDF, DOCX, XLSX, PPTX, CSV), or a binary | `file.md` |

To show or link to another artifact, such as a sheet's chart in a report, read `references.md`.
Data from the project's objects goes in a query, so the artifact stays live: read `queries.md`.

Prefer a `document` to a DOCX or PDF, a `sheet` to an XLSX or CSV file, and `slides` to a PPTX,
unless the user asked for that format: they render in the app, and the versions the user creates stay readable side by side. A report
with a table of a dozen rows is a document; data the reader works with is a sheet. Work made of
pictures, such as screens, shots, or posters, is a canvas even when notes come with it: the notes
go beside each picture.

## Publish

1. Write the artifact's files in a folder of its own, such as `work/q3-review/`.
2. Publish the folder with `sixb`, in `bash`:

   ```bash
   sixb artifacts publish work/q3-review --kind document --title "Q3 operations review"
   ```

   ```json
   {"id":"art_k3m9q2x7tp","address":"artifact:art_k3m9q2x7tp","kind":"document",
    "title":"Q3 operations review","version":1,"revision":1,"created":true,"warnings":[]}
   ```

3. An error means nothing was published. Fix what it names and publish again. If you cannot, tell
   the user the deliverable could not be published; never describe it as ready.
4. A deck, a page, a designed document, a canvas and a video are then opened in a browser and
   pictured: `check.pictures` is the folder and `check.look` says what each picture is. Look at them
   with `read` (Check, in the kind's guide). Fix what you see and what the `warnings` name, and
   publish the folder again.
5. In the reply, say in a sentence or two what you published and what stands out. Do not paste
   its content, a path, or its id as text: the user sees the artifact. To show a chart or a range
   of it in place, use its address (`references.md`). A figure you cite from live data is the one
   you read, and what the artifact shows moves on as the objects change, even at a created version:
   date it with when you read it, in the user's time zone ("As of Oct 23, 10:42, three invoices
   are overdue."). Say only what you did: never that you tried, compared or heard something you
   did not.

## Revise

The folder remembers its artifact: edit its files and publish it again, without a kind or an id.
Pass `--kind` again only for a different deliverable, from another folder. To start one from a copy
of this folder, delete the copy's `.sixb-artifact.json` first: it still names this artifact.

```bash
sixb artifacts publish work/q3-review
```

To change an artifact you have no folder of, or that was changed since you published it, pull it
first. An `<artifact_context>` in the user's message names the artifact they have open; this lists
those the conversation shares:

```bash
sixb artifacts list --thread "$SIXB_THREAD_ID"
sixb artifacts pull art_k3m9q2x7tp work/q3-review
```

In a new message, always pull before you edit, even an artifact you published yourself: the folder
you published from may be gone, and the user may have edited the artifact in the app. What the pull
says matters:

- `"edited": true`: it was last written outside this conversation, most often by a person in the
  app. Start from it as it is, and keep its changes in yours unless the user asks you to undo
  them; say what you built on when you reply.
- `"linked": true`: anyone with its link can view it, people outside the project among them, and
  each publish reaches them. Before you add something they should not read, such as names, figures
  or notes meant for the team, ask the user.
- `"access": "read"`: the user may only read it, so you cannot publish it.

Your changes go to the artifact's current version, which stays open. Only the user creates a
version, which freezes it: your next publish then opens a new one, and theirs stays as it was.

When someone else changed a document, a canvas or a video while you worked, publishing merges your
changes with theirs (`"merged": true`) and writes the result into your folder: keep editing it.
Any other kind is refused with `artifact_moved`: pull it into a new folder, make your changes
again there, and publish that one.

## Artifacts that objects hold

A project's object can hold an artifact in a property, such as a meeting's kick-off document,
written `{"type":"artifact","id":"art_k3m9q2x7tp"}`. Whoever reads the object reads it, and whoever
may edit the object may change it: pull it by that id, as above. Publishing it then shares it in
this conversation.

To attach one you published to an object, run the project's action that sets the property, with the
artifact's id in that shape. Say which object now holds it.

## Rules

- A version holds at most 500 files, 25 MB per file, and 250 MB in all. A `file` artifact's one
  file may be up to 2 GB, and so may each recording of a `video`, which holds up to 8 GB.
- A title is plain text of at most 200 characters that names the deliverable ("Q3 operations
  review"), not the request.
- Files and folders whose names start with a dot are not published.
- A sheet of the project's data is live, its rows read by a query, unless the user asked for a
  snapshot (`queries.md`).
- An artifact holds no secrets, credentials, or internal URLs.
