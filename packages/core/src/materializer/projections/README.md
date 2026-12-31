# Projection sources

A projection run brings its source, what the projection asserts, to one dataset version. It does so
in commits of about a thousand rows, and each commit is complete: objects, links, unique values and
events change together. Where the objects of a commit have more links than it should hold, those
left come right after them, or go before them. Other readers and writers see the version come in
commit by commit.

```text
entries of the dataset version
  -> one root per entry, with the hash of what it asserts
  -> roots whose hash the source already holds are skipped, unread        (a read of the whole version)
  -> chunk: lock, read what its roots decide, plan, write, commit         (a few chunks side by side)
  -> roots the version no longer holds
  -> entries that waited for a value or a place another root held
  -> closing commit: the source holds the version
```

## What the source says

`ontology_sources` holds one record per projection: the dataset version and the revisions the source
holds whole, and `applying` while a run is in the middle of a version.

| Step | Commit | The record |
| --- | --- | --- |
| `opens` | the first of a run that takes several | `applying` names the run and each version the source now holds part of |
| `continues` | any in between | unchanged, so chunks commit side by side |
| `closes` | the last, or the only one | the version and revisions of the run; `applying` is cleared |

A projection can fail version after version, each run changing part of the source. `applying` names
the twenty latest versions, which the lake keeps and whose markings protect the objects, and says
that there were earlier ones (`earlierVersions`). The lake lets those go, and readers need every
marking until a run finishes, since nothing says what the objects still hold of them.

Commits that move the record expect the commit that moved it last (`lastCommitId`). In-between ones
expect the source to be `applying` their run.

## Why a run can stop anywhere

No position is stored. A chunk decides from the state it locks, so a root that already is what the
version says changes nothing and writes nothing. The next attempt reads its entries again from the
start, and what earlier commits applied costs a comparison of hashes, or of one chunk's state. The
order of the entries does not matter, so nothing has to keep it between two attempts.

What a run may read depends on the record (`mayReadChanges`):

- A source that is whole, under a definition that asserts the same, only needs the dataset's changes
  since its version.
- A run that stopped reads those changes again: every root it touched is among them.
- Any other run reads the whole version. What another run left part of is not in its changes, so it
  compares every root, and deletes those the version does not hold.

## What starts a run again

An attempt that fails is tried again by the same run, until it gives up or the failure is one that
trying again cannot change. The run then ends `failed`, and its source stays as its commits left it.
Three things bring that source to a whole version, whatever run left it half applied:

- **The dataset's next version.** Its run reads all of it and closes the source.
- **The project's start.** It asks for the latest version of every projection's dataset
  (`maintenance/passes/projections-pass.ts`). If the run of that version failed, or the source was
  moved since by a run of other code, another run of the same version is queued, with its number in
  its id (`projections/run-id.ts`). So a release that is rolled back finds its objects again.
- **A person.** `projections.runs.retry` (`projections/run-retry.ts`) queues another run of the version
  the latest run was for, when it failed or was cancelled. It is the only way back from a cancel for a
  dataset that does not change: a start leaves alone what someone stopped.

A start asks once for each projection, so a version that cannot apply costs one run per start. A
run that is queued or running is never doubled.

## Entries that wait

Chunks do not follow the order values move in, so an entry can find what it needs still held by
another root of the same source:

- **A unique value.** A gives `x` to B while taking `y` from it.
- **The place of a cardinality-one link.** In one commit when the version drops the root that holds
  it: the chunk takes that deletion with it (`displace`). Otherwise the entry waits.

Such an entry leaves its chunk, which commits without it, and is set aside (`set-aside.ts`). Once the
version is read, the entries left are tied into groups and applied holder first. The run applies
earlier those whose holders it is already past, each time what waits doubles. An entry still blocked
when nothing else can move is a conflict of the data, and the run fails naming both objects.

Entries that take from each other in a circle go in one commit, which holds the locks of all of them
and loads them all. So a circle of more than `projectionCircleRows` objects, or heavier than
`projectionCircleBytes`, is refused: the error names the property, how many objects there are, and
how to make the change in two versions. A chain has no such limit, however long: each of its commits
frees what the next one takes.

A version can set nearly all its rows aside: one that shifts a rank by one, read from the wrong end,
frees nothing before its last row. Past `projectionSpillBytes` the entries go to a file
(`spill-file.ts`), and memory keeps who waits for whom. The file is the process's alone, in the
system's temporary directory (`temporary-files.ts`). Its name is removed as soon as it is open, so
it ends with the process at the latest.

## Objects with many links

An object that appears brings every link around it, whoever asserts it, and one that goes takes them
all: a country can hold every invoice of the project. A commit changes `projectionChunkLinks` of
them at most (5,000), so an object with more, or the last ones of a chunk whose objects have more
together, have them in commits of their own (`apply-links.ts`), one page after another:

- **It appears first.** Its chunk commits the object, with the links that fit. Those left are shown
  right after, before the chunk counts as done: the rest of the version may take long, or fail.
- **It goes last.** The chunk that would take it rolls back, commits hide its links as if it were
  gone, and the chunk applies again, with what others linked to it in the meantime. An object that
  goes only needs the links that exist: the others already lack an end.

Until the links of an object are done, the source keeps its name (`linksPending`). Every run shows
what one that stopped left pending before it closes, whichever run that was, and decides from the
object as it is by then: a run that stopped while it hid links may be followed by one whose version
keeps the object. A hash could not tell, since the object already is what the source says, and an
object an edit created has no root at all. A whole source has none pending: the closing commit
clears them, and a chunk that would leave some cannot close.

Whoever touches one of these links meanwhile leaves it right, since a link is decided from its ends,
its assertions and its edits, never from how far a run went. A page locks what an edit of its links
does: the source of each one, which owns it, and the existence of its target. So an edit of the
country waits for no page, and an edit of an invoice for one at most.

## Bounds

`projectionChunkRows` and `projectionChunkBytes` end a chunk, whichever comes first.
`projectionChunksInFlight` chunks commit side by side, except the first, which marks the source, those
of entries that waited, and those of a type that links to itself, whose chunks would wait on each
other's objects. A commit that meets an edit of the same object waits for it, or makes it wait, for
the length of one chunk (`../README.md`, "Concurrent commits").

That length is bounded by time where the database allows it. A chunk locks its objects first and
holds them until it commits, and on a busy database a thousand rows can take tens of seconds, past
an Action's deadline. Once a commit takes longer than `projectionChunkMillis` (2 s), the next ones
take fewer roots and links, in proportion, down to a quarter of a full one (250 roots); those that
fill up in time grow back, twice as large each time. Below that, what every commit costs whatever
its size would slow the run more than it shortens the wait, so on a database too busy for 2 s an
edit waits as long as 250 rows take. Two commits are not sized: a run's first, since nothing is
timed yet, takes `projectionChunkRows`, and a circle of entries that wait commits whole, up to
`projectionCircleRows` (20,000) objects.

A read of a whole version compares it with every root the source holds (`live-roots.ts`): 25 bytes
a slot, a quarter to a half of the slots in use. Past `projectionSpillBytes` (32 MiB, some 500,000
roots) the table lives in a temporary file mapped in memory, which the system pages out to the disk
when memory runs short: ten million roots take 840 MB of disk, not of memory. While it grows, the
table is in two files, the one it outgrew and one twice as large: 1.26 GB for ten million roots, at
most 150 bytes a root. Once the slots have moved, the outgrown file is emptied, and the run empties
the last one when it ends, however it ends: the disk gets the space back then, whenever Bun collects
the mappings.

A file's space is written out before it is mapped. On a filesystem that overwrites in place, such as
ext4 or XFS, a full disk then fails the run naming the directory, instead of killing the process at
a write through the mapping; a copy-on-write or compressing one, such as btrfs or ZFS, can still
fail there. The system's temporary directory should be on a disk: as a `tmpfs`, it is memory again.
Memory also holds the key of each entry that waits.

## What a chunk refuses, and removed rows

- An object missing a required property fails its run, named, before its chunk writes.
- A projection the code renamed or dropped leaves its source, which still asserts what it did. An
  object, a link or the place of a single link another source holds is refused, naming it: two live
  sources of one entity would fail every later edit of it. If its last run stopped halfway through
  the links of an object, those stay hidden until the projection is back, or the object is deleted
  and restored.
- An object an edit created exists through its `create` override, whatever the source holds. With
  `.whenMissing("remove")`, a run hands that existence to the source once the dataset was read after
  the edit (`sourceReadAt`): the `create` of an object the version misses becomes a `patch`, and the
  object goes like any other its source withdraws. Its edited values stay, for when the row returns.

## The end of a run

Runs finish only through `projections.finishRun(...)`. The closing commit decides: a run that has one
ends `succeeded` whatever the caller asked, and one without it cannot. Every other commit carries its
`batchOrdinal`, and says nothing about the end.

`testing/projection-chunks-contract.ts` states all of this for every storage.
