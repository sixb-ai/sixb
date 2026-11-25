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
  it was taken for; the caller checks that they may.
- A vector leaves when its source fingerprint matches the row as read. A telemetry point leaves
  where the row holds its value.
- Members: everyone and every group. Why a member is suspended stays in production.
- Never read: history, runs, threads, activity, sessions, tokens, connections, sources and edits.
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

The manifest carries each type's definition fingerprints, the vector configurations, and the
projection feeding the type with the version production applied, and `lake.catalogVersion`, the
lake point the branch's slice was cut at. A new record kind, such as a projection's source rows,
comes with the next format version, which this one refuses.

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
- `checkTypeFits` compares each type with the branch's definition. A removed type, a changed
  primary or property, or a newly required property skips the type; a removed property or link is
  left out. Everything is reported per type.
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

A type fed by a projection is exported and imported as created objects. The manifest records its
projection, dataset, and the version and revisions production applied. A branch that reads the
dataset in place needs them to take the type's source rows over. Until then its projection cannot
run on the branch, and the import report names it.

## Branch namespaces

| Provider | A namespace is |
|---|---|
| PostgreSQL | the schema `<schema>_branch_<name>`, hashed past 63 bytes, its comment naming the branch |
| SQLite | `<path>/branches/<name>/storage.sqlite`, or a database in memory |
| In-memory | an instance of its own |

`branchNamespaces(storage)` refuses a provider without namespaces.
