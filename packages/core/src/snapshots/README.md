# Snapshots

A snapshot is all of production at one moment, S, recorded as taken by one person: the objects
and links of every type, the latest value of each telemetry series, the vectors whose
configuration the target accepts, and every member. A branch starts from one: opening a branch takes
`can.manage(project.source)`, which trusts its holder with all of production's data, so the copy
is not narrowed to what they read.

```ts
const snapshot = exportSnapshot(hostSnapshotSource(production), { takenBy: person })

await writeSnapshotFile(path, snapshot)                          // a branch receives this
await importSnapshot({ snapshot, storage: branch, ontology })    // or into a namespace
```

Both sinks read the same bytes: `readSnapshotFile(path)` reads a file back, and
`spoolSnapshot(snapshot, directory)` puts a file between production and a slow consumer, so the
read closes at export speed.

## Export

| Step | Where |
|---|---|
| `readSnapshot` opens one consistent read with N views | each provider |
| Manifest, members, then each type, or each range of a large one, on whichever view is free | `export.ts` `takeSnapshot` |
| Each page: objects, their outgoing links, latest points, vectors | `readSnapshotPage`, `exportPage` |

- **Production reads itself.** Every page goes through `readSnapshotPage` on an unrestricted
  `AuthorizedObjectReader`, the kernel operation `ontology.exportSnapshot`: no grant, view
  condition or marking narrows it, so rows pass through unredacted. `takenBy` only records whom
  it was taken for; the caller checks that they may (`branches/copy.ts`: `can.manage(project.source)`).
- A vector leaves when its source fingerprint matches the row as read. A telemetry point leaves
  where the row holds its value.
- Members: everyone and every group. Why a member is suspended stays in production.
- Never read: history, runs, threads, activity, sessions, tokens and connections; sources and edits
  only for a projection-fed type that travels as its source (below).
- Keyset pages in primary id order, without totals, never `OFFSET`. The next page is read while
  the current one is encoded, and a page's reads never overlap another's on its view.
- A provider may split a large type into ranges (`readRanges`): PostgreSQL takes bounds from the
  partition's statistics, moved onto objects of the snapshot. A range starts at a page token and
  ends with an object, which the next range starts after.
- The frame queue holds `2 × concurrency` frames, so a slow consumer slows the readers. The
  duration cap (`maxDurationMs`, 30 min by default) wakes and stops them, and the provider closes
  its read only once every view has settled. PostgreSQL bounds the read on the server too:
  `transaction_timeout` on 17 and later, statement and idle timeouts before.

## Format

`format.ts`: an 8-byte signature ending in the format's version, then frames of
`[u32 length][u8 codec][JSON record]`, zstd by default, 512 MB at most: a page that would not fit
is written in halves. Objects are columnar per page. The `end` record counts what the stream holds,
and the importer checks it, with nothing after it, before the provider commits: a cut, doubled or
extended stream never imports.

The manifest carries each type's primary property and shape, the vector configurations, and the
projection feeding the type with the version production applied, and `lake.catalogVersion`, the
lake point the branch's slice was cut at. Version 2 adds a projection's source roots and the edits
over its type. Version 3 replaces the definition fingerprints with the shape production's objects
fit (`ontology/type-shapes.ts`): the row production recorded, read at S with the migrations it
settled, or its code's, `unrecorded`, when it recorded none. `withheld` names the keys
production's objects hold that its code no longer declares, and only that: production reads only
declared properties, so no value travels and none is counted. They are found before the
consistent read opens, so no view waits on the scan; a commit refuses an undeclared key, so none
appears meanwhile. A recorded shape names the candidates, each probed; a type never recorded is
scanned for its keys alone (`listHeldPropertyKeys`, one SQL pass). A reader takes versions 2 and
3, and refuses any other.

## Lake slice

With `lake: { path, branch, onSlice }`, the export cuts the branch's lake slice too, every
dataset at S, recorded for `takenBy` (`datasets/lake-slices.ts`). The lake's point is taken
inside the consistent read, right after S: every version an object was derived from was committed
before the read began, so the point is at or after it, and a commit landing meanwhile is in
neither. The cut runs beside the type reads;
`onSlice` receives the slice and its first token before the `end` record. A snapshot that fails
deletes its slice, which would otherwise hold production's files for two weeks, and so does a cut
whose token cannot be issued. Once the stream has ended, the export is done: an import that fails
then deletes the slice through its caller (`dropLakeSlice`).

## Import

- Members are written first, in a transaction of their own, and kept by a load taken again.
- **The branch decides as a deploy would, on the copy's data.**

  | Step | What |
  |---|---|
  | Before the load | `checkTypeFits` (`definitions.ts`) runs the gate's `classifyTypeChanges` on production's shape and the branch's code and migrations. Only what can't be stored skips the type: a removed type, a changed primary, a type production was migrating, conflicting steps. A removal nothing migrates is left out of the objects; the keys and links a pending step moves load, so the step runs |
  | The load | Counts the objects that held each left-out key, and those of a removed type or a changed primary: the gate's own finding, a deploy would refuse it (`refusedByDeploy`, a skip's `findings`). A withheld key is said to be held, with no count |
  | After it | Production's shapes and settled migrations are recorded (not for an `unrecorded` type, nor a version 2 snapshot: the gate's baseline pass reads the copy, as a first deploy does). Then `checkTypeShapes` in `check` mode, with the unique dry run worded as findings (`uniqueDuplicates`, so `applyTypeShapes` doesn't run it again), and withheld keys `unseen`: the copy holds none of their values, so their changes are listed as not checked (`unchecked`). The baseline pass of a type production never recorded reads the copy, which doesn't hold them. The properties a projection feeds on a type copied as created objects are `unseenValues` (see Projections) |
  | A type it refuses | `unloadSnapshot` empties the load, as a failed one is emptied, only while its commit is the project's only one, and the copy loads again from `snapshot()` without it, skipped (`unfit`) with the gate's lines and counts. The second read must be the same copy (`takenAt`) and refuse nothing more. Only this path reads the copy twice |
  | Then | `applyTypeShapes`, as a deploy after its checks: the run, unique values, the shapes. A fill or a convert whose plan refuses objects (`ValuePlanError`) wrote nothing: its types are refused with the plan's lines, and the copy loads again without them |

  A version 2 snapshot has no shapes: every key loads, so a pending rename still finds the old
  key, and a type its data doesn't fit is refused like any other.
- `loadSnapshot` writes one base commit, the kernel operation `ontology.loadSnapshot`, with no
  outbox row: nothing reacts. Its ontology revision is the branch's. It is all or nothing.
- Each object is created by an edit (`create` override), each link by an edge or slot override, so
  later edits on the branch resolve as they do in production.
- Unique values are claimed and marked prepared for properties unique in production too; a
  property only the branch made unique is left to the branch's own preparation, which refuses
  duplicates. Artifact refs are derived from the values. Vectors are kept when the branch's profile
  has the same configuration.
- SQLite and in-memory load in one transaction; SQLite drops the indexes of the tables it fills,
  inserts many rows a statement, builds the indexes again, then runs `ANALYZE`.
- PostgreSQL loads only into a branch namespace, one load at a time (an advisory lock):
  1. one transaction writes the commit and marks the schema `loading` in its comment;
  2. six lanes, a connection and a transaction each, truncate their tables (empty for every
     project), drop their secondary indexes, `COPY … FREEZE` their rows (binary for vectors, into
     each type's partition for objects), build the indexes again and run `ANALYZE`;
  3. the lanes commit in turn, the last one clearing the mark.

  A failure rolls back the open lanes and empties what any committed. A crash between two commits
  leaves the mark, and the namespace refuses to open until it is dropped. Frozen rows are visible
  to all at once, so counts use index-only scans right after the load.

## Projections

A type a projection feeds travels as its projection's source when a branch can continue it:

| Condition | Checked |
|---|---|
| The export cuts a lake slice, so the branch reads the dataset in place | `travellingSources` |
| The projection applied a version, and no other projection of the dataset applied another | " |
| No link projection feeds links from the type: their source does not travel, so the branch could not tell them from the type's own | " |
| The slice holds the dataset at that version (`pinned`), or the export fails | `writeLakeSlice` |
| The branch's projection of the same id still feeds the type from that dataset, and the branch drops none of its properties or links | `import.ts` `sourceTravel` |

Then the manifest carries the active source's identity (version, revisions), and the stream its
live roots (`sourceRoots`, in root key order) and the edits over the type and the links from it
(`edits`), each paged by key inside the consistent read. Every edit over an object travels, a
masked one (superseded under `mostRecent`) included. A link edit travels with the object it
reaches, which was exported or belongs to a type that travels as its source, whose roots hold even
objects an edit deleted. A cleared slot's anchor is such an object too, or the clear stays in
production. The import writes the source as active as of the base commit, its roots and
assertions, the objects without a creating edit, their links without one, and production's edits
as they are. The branch's projection then reads the changes from that version to the branch's
(`prepareIncrementalReplacement`) and updates only what changed; when its revisions differ from
production's, it reads the dataset in full, as anywhere.

Otherwise the type travels as created objects, and the manifest and the import report say why
(`notReprojectable`): its projection cannot update them on the branch.

Each object is then one `create` edit, which flattens the projection's values into edits. A deploy
reads only edits for a value's fit and for a missing required value, and leaves the projection's
values to the projection. So the properties production's projection feeds (`propertyIds`, from its
definition; for an older snapshot, the branch's projection of the same id, or else every property
but the primary), and those the branch's projections feed, are `unseenValues`: a change of their
values or of whether they are required is listed as not checked, never refused. Their keys are
still read: a removal or a rename is decided and runs as for any property.

The branch's fills and converts still run on them, so the copy fits its code where they can: an
object one of them fails on keeps its value, and is listed as not checked too (`onUncheckedValue`).
A value the branch's schema refuses with no convert declared stays as it is: a write to its object
fails on the branch until a convert exists, and a required one nothing fills stays missing. The
limit: a real edit production holds over one of those values is flattened like the rest, so the
branch can't check it either.

## Branch namespaces

| Provider | A namespace is |
|---|---|
| PostgreSQL | the schema `<schema>_branch_<name>`, hashed past 63 bytes, its comment naming the branch |
| SQLite | `<path>/branches/<name>/storage.sqlite`, or a database in memory |
| In-memory | an instance of its own |

A hosted branch never uses one in production's database: production gives it a database and a
role of its own on its instance ([`branches/README.md`](../branches/README.md)), and its runtime
loads its copy there (`PostgresStorage({ branch })`). Namespaces (`createBranchNamespace`) serve
tests only: no runtime creates one.

`branchNamespaces(storage)` refuses a provider without namespaces.
