# Snapshots

A snapshot is all of production at one moment, S, recorded as taken by one person: the objects
and links of every type, the latest value of each telemetry series, the vectors whose
configuration the target accepts, and every member. A branch starts from one: opening a branch takes
`can.manage(project.source)`, which trusts its holder with all of production's data, so the copy
is not narrowed to what they read.

```ts
const snapshot = exportSnapshot(hostSnapshotSource(production), { takenBy: person })

await writeSnapshotFile(path, snapshot)     // a laptop downloads this
```

`readSnapshotFile(path)` reads a file back, as the bytes of the stream itself.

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
and the importer checks it, so a cut or doubled stream never imports.

The manifest carries each type's definition fingerprints, the vector configurations, and the
projection feeding the type with the version production applied. `lake` is left for the lake slice
of the same moment. A new record kind, such as a projection's source rows, comes with the next
format version, which this one refuses.

## Projections

A type fed by a projection is exported as objects. The manifest records its projection, dataset,
and the version and revisions production applied. A branch
that reads the dataset in place needs them to take the type's source rows over.
