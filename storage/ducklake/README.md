# @sixb/ducklake

Durable Sixb `LakeStorage` provider backed by DuckDB and the DuckLake
extension.

DuckLake owns physical tables, Parquet files, transactions, snapshots, and time
travel. Sixb keeps ownership of dataset ids, dataset-definition compatibility,
version shape, producer metadata, and `fileRef` values.

## Usage

```ts
import { DuckLakeStorage } from "@sixb/ducklake"

const lakeStorage = new DuckLakeStorage({
  catalog: {
    type: "duckdb",
    path: ".sixb/lake/metadata.ducklake",
  },
  dataPath: ".sixb/lake/data",
})

await lakeStorage.close()
```

## Runtime and Connections

`DuckLakeStorage` creates one embedded DuckDB runtime for each provider
instance. DuckLake attaches lazily on the first lake operation, so constructing
the provider does not immediately open catalog connections.

On a PostgreSQL catalog, the runtime runs several lake operations side by side, each on a DuckDB
connection of its own: writes, SQL transforms, metadata reads and pages of rows. The rest wait their
turn, in order. Commits to one dataset that conflict are rerun by the provider. What attaches or
detaches the catalog, creates or evolves a dataset, or deletes files waits for the operations in
progress and runs alone. Every other catalog runs one operation at a time: two connections to a
SQLite file lock each other out, a DuckDB file detaches after each operation, and a Quack server
answers one query at a time.

```txt
one DuckLakeStorage instance
  -> one DuckDB runtime: one memory limit and one set of threads, shared by its operations
  -> up to maxConcurrentOperations at once
  -> one DuckLake attachment
  -> one bounded PostgreSQL extension pool, when catalog.type is "postgres"
```

`maxConcurrentOperations` defaults to the cores the process can use, at most 4, and lower when there
is less than 256 MiB of `memory_limit` or two catalog connections (`postgresPool.maxConnections`) for
each. Pipeline and sync workers size how many runs they start at once from it.

On a PostgreSQL catalog it is also at most what the process's connection budget gives the lake:
2 connections for each operation, beside the storage's (`@sixb/pg` README, "Connection budget").
A web server, an orchestrator or a branch gets 1, workers 2, a process outside `sixb serve` 4. An
explicit value wins over a role's budget; against `SIXB_DB_CONNECTIONS` it must fit, or the
constructor throws and names the budget that would.

A budget gives the lake 4 operations at most, from `SIXB_DB_CONNECTIONS=18` on: with it set, a
`maxConcurrentOperations` above 4 is refused. To run more, leave `SIXB_DB_CONNECTIONS` unset and size
the storage's pool with its own `max`; the process then holds that pool, the 2 connections beside
it, and 2 for each operation.

In a process on a branch, the project's own lake only opens the branch's copy, and never attaches
main's catalog: only the branch's lake holds catalog connections.

`postgresPool` tunes the PostgreSQL extension's pool for the catalog. What the process holds there
is 2 connections for each operation in progress, as above.

```ts
const lakeStorage = new DuckLakeStorage({
  catalog: { type: "postgres", host, database, user, password },
  dataPath: "s3://sixb-lake/data",
  duckdb: {
    config: {
      threads: "1",
    },
  },
  postgresPool: {
    maxConnections: 4,
    idleTimeoutMillis: 1_000,
    enableThreadLocalCache: false,
  },
})
```

Use `close()` during service shutdown so DuckDB can close its runtime and release
catalog connections cleanly.

### Memory

Every process that uses the lake runs its own DuckDB. DuckDB is built to own its machine: it caches
remote Parquet it read, up to `memory_limit`, and the memory it frees stays in the process. On a
server running several Sixb processes, each one would keep its largest burst of work. The
provider therefore:

- **Returns freed memory as it goes.** `allocator_background_threads` is `true` (DuckDB's default
  is `false`), so DuckDB hands what its queries freed back to the system within seconds of a
  burst, and `allocator_bulk_deallocation_flush_threshold` is `32MB` (DuckDB's default is 512 MB),
  which keeps one query's freed memory from piling under the next.
- **Drops the file cache when idle.** After a minute without DuckDB work and with no read open, it
  drops DuckDB's cache of remote files. Work less than a minute apart still reads cached files;
  the first read after a release fetches them again, which is several times slower. Lower
  `releaseMemoryAfterIdleMs` on a host short of memory, and raise it where reads are spread out.
- **Frees the catalog copies DuckLake caches.** DuckLake keeps a copy of the catalog, every table
  and column, for each schema version it reads: 1.7 MB for 155 tables and 2,500 columns. A table
  created or altered by any process makes a schema version, and so does a version that claims its
  table (see [Keyed Merges](#keyed-merges)). Once the copies have grown by `maxCatalogCacheBytes`,
  the provider detaches the catalog when the operation in progress ends, which frees them, and the
  next operation attaches it and reads it once more (about 40 ms for 155 tables on a local server).
  Writes in progress keep the rows they staged, even when the catalog's server cannot be reached for
  that attach. The copies stay while a branch is being copied, and a single copy larger than the
  budget is read again whenever reads move between schema versions, so keep the budget well above
  one copy. A DuckDB-file catalog detaches after every operation anyway.

```ts
new DuckLakeStorage({
  catalog,
  duckdb: {
    releaseMemoryAfterIdleMs: 10_000, // default 60_000; false never drops the cache
    maxCatalogCacheBytes: 16 * 1024 * 1024, // default 64 MiB; false keeps every copy
    config: {
      allocator_background_threads: "false", // back to DuckDB's default
      allocator_bulk_deallocation_flush_threshold: "512MB", // back to DuckDB's default
      enable_external_file_cache: "false", // never cache remote files
      memory_limit: "2GB", // default: see below
      threads: "2", // default: see below
    },
  },
})
```

`memory_limit` is 60% of the memory the process can use, and `threads` its cores, at most one per
256 MiB of `memory_limit`. The process can use:

- in a container with a memory limit, all of it: a container runs one service;
- otherwise a third of the host's, as the web server, the orchestrator and the workers of a project
  deployed on one machine share it.

`SIXB_HOST_PROCESSES` is the number of Sixb processes that share that memory when it is another one:
`1` for a worker alone on its server, `3` for a container that runs all three services. `sixb deploy`
sets it from the services it runs, and gives each worker a memory limit of its own.

`memory_limit` covers what DuckDB keeps in its buffer pool, not every allocation: a process's memory
can peak past it. Past the limit DuckDB spills to `temp_directory` where an operator can, and
otherwise fails the query.

### Extensions

On first use, the provider installs DuckLake and the extensions its catalog,
data path and secrets need. A missing extension is downloaded over HTTPS from
`https://extensions.duckdb.org` into DuckDB's extension directory
(`duckdb.config.extension_directory`, `~/.duckdb/extensions` by default), so a
host that allows only that HTTPS domain, such as a restricted Vercel sandbox,
can open a lake. When that download fails, the provider logs a warning and
DuckDB's own `INSTALL` downloads the extension over plain HTTP, as before.
With `custom_extension_repository` set, DuckDB installs from that repository
alone.

### Pinned DuckDB and DuckLake builds

`@duckdb/node-api` is pinned to an exact version (DuckDB 2.0.1), and the provider is tested against
DuckLake extension build `08089b16dc`. DuckDB's extension repository serves one build per DuckDB
version and can replace it, so a new host, over HTTPS or plain HTTP, may get another build than
the existing ones. The lake still opens: the provider logs a warning naming both builds, once per
process. An extension already in the extension directory is never downloaded again, so keeping the
tested build there, in a server image for example, makes a deploy independent of the repository.

### Maintenance

DuckLake keeps every snapshot, and every file a snapshot reads, until retention removes them. The
framework runs retention on its own, as `lakeMaintenance` configures it, and `sixb lake cleanup`
runs it now. `lakeStorage.maintenance` implements core's `LakeMaintenance`:

```ts
const report = await lakeStorage.maintenance.applyRetention({
  keepVersionsForMs: 7 * 24 * 60 * 60 * 1000, // default; at least 1 hour
  deleteFilesAfterMs: 7 * 24 * 60 * 60 * 1000, // default; at least 1 hour
  protect: [{ datasetId: "invoices", versionId: "ducklake:42" }],
})
// { expiredVersions, keptVersions, deletedFiles, orphanedFiles, hasMore, ... }

const health = await lakeStorage.maintenance.describeStorage(["invoices"])
// [{ dataFiles, smallDataFiles, deleteFiles, inlinedRows, retainedSnapshots, warnings, ... }]
```

Deleting files keeps this provider's reads out, and a pass with no file to delete never does. A
pass that has files to delete waits 30 seconds for open reads, then holds new reads back for 5 seconds
so that overlapping reads cannot keep it out for good. If a read still outlasts that, the pass leaves
the files to a later one with `hasMore: true`, and new reads are not held back again for 5 minutes.
Pass `signal` to stop a pass that is waiting.

`sixb lake cleanup` runs one pass, protecting the version each projection applied.

**What expires.** A version's age counts from the commit that replaced it, not its own: a version
expires once a newer version of its dataset has been there for `keepVersionsForMs`. A pipeline
step resolves its inputs' latest versions when it starts and reads them by id, so whatever it
resolved stays readable for that long, with nothing recorded. Each dataset's latest version and
the `protect` versions never expire; protected ones past retention are reported as
`keptVersions`. Snapshots holding no version (maintenance commits, catalog-only changes) expire
once they are older than `keepVersionsForMs`, except the newest snapshot.

**One pass is bounded.** The pass walks the history oldest first, 512 snapshots per catalog
query, and stops at the retention cutoff or once `limit` (1,000) snapshots are expirable, which
it expires by id in one call. It then deletes the files DuckLake scheduled at least
`deleteFilesAfterMs` ago, oldest first and about `limit` at most (files one commit scheduled go
together). `hasMore` says another pass has work. Orphaned files, which no catalog row knows, are
searched only on a pass with no backlog left, since the search lists the whole data path. Expiry
is catalog-only and takes no lock on reads; only file deletion waits for this provider's reads,
for as long as the deletion itself.

Two passes may overlap, from two processes on a PostgreSQL catalog: the step that loses a race
for the same rows or files yields, and the report says `hasMore`. A provider whose passes yield
three times in a row throws a `LakeStorageError` naming the step and its last error, since no
race explains that.

`deleteFilesAfterMs` is at least an hour, for both deletions. A write in another process puts its
files in the data path before it commits, where no catalog row knows them yet: deleting orphans
younger than that left a committed version unreadable. Reads in other processes are not waited
for either.

### Automatic Compaction

Small writes leave small storage behind: a write of up to 10 rows is inlined in the catalog, a
larger one writes a Parquet file, and replacing rows of a file adds a delete file. The provider
compacts a dataset on its own, in the process that wrote, after the commits that need it. Nothing
is configured.

- **When.** After a dataset's first commit in a provider, then after every 8th, the provider reads
  the dataset's catalog rows (three or four queries, no data). A pass runs only past a threshold:
  1,000 rows or deletes inlined in the catalog, a data file with a tenth of its rows deleted, or
  16 files under 1 MiB.
- **What.** A first maintenance commit flushes what the catalog holds to files. A second rewrites
  the files with a tenth of their rows deleted, then merges files under 1 MiB. One commit writes at
  most 4 rewritten and 256 merged files per table, each of about 512 MB at most and from one
  partition. A backlog takes several passes, one after the other.
- **Never a version.** DuckLake records these commits as `inline_flush`, `rewrite_delete` and
  `merge_adjacent`, which change no rows: they are not versions, the change feed skips them, and
  every retained version reads the same rows through the new files. Whoever runs them, by hand
  included, the rule is the same, but for a flush of deletes alone: DuckLake records it as a plain
  delete, so only the provider's own commits, which say they are compaction, are told apart.
- **Never in a write's way.** The version is committed and returned first; the commit only
  schedules the check. One compaction runs per dataset at a time; commits meanwhile get one more
  pass. A failure goes to a `[SixbDuckLake]` warning, never to the write. Each maintenance commit
  takes the catalog commit lock like a write, so writes in the same process wait for one short
  commit at most. A compaction that conflicts with another process's write fails at once and
  yields; the next check tries again. `close()` lets the current pass finish and starts no other.

On a PostgreSQL catalog, a write in one process and a compaction of its files in another conflict,
whichever commits second: the write reruns, and the compaction yields until the next check.
DuckDB-file and SQLite catalogs serve one process.

The thresholds come from measurements on DuckDB 1.5.6 with a local catalog: with 16 small files
or 4,000 inlined rows, reads cost what they cost compacted; with 256 files a full read took half
as long again, with 1,024 three times as long and a one-row append twice as long. One merge or
flush took 20–70 ms. On object storage, every file is also one more request per read.

A partitioned dataset holding under about a million rows gets a warning once per process, and in
`describeStorage`: each write adds a file per partition it touches, and merges stay within a
partition.

### Read and Write Concurrency

`readRows` returns a version in row id order, which compaction keeps, a page at a time
(`src/internal/row-pages.ts`). A first query counts the rows of each block of 2,048 row ids, and
which file holds them where; it reads no column. Each page is then a query over a range of row ids
that holds enough rows, and opens only the files and row groups with rows in it. Deleted and
rewritten rows leave gaps, which the counts step over, and an offset starts at its row without
reading what comes before.

DuckDB fetches a page while the consumer works through the one before, so a read holds two at most
whatever the dataset's size, and turns them into JavaScript objects a batch at a time. A page holds
up to 122,880 rows, or an eighth of the memory DuckDB has for each read and at most 128 MiB of wider
rows: a read takes about eight times its page, in DuckDB and as JavaScript objects the garbage
collector frees later. That memory is `memory_limit` divided by `maxConcurrentOperations`, or by
the reads open when the page is planned if there are more, such as pipelines reading two inputs
beside a projection. A page ends inside a block when the block holds more than that; a block with
gaps then has its row ids read, once.

What rows take comes from the footers of their Parquet files, read once per process
(`src/internal/row-bytes.ts`): what each row group's columns take uncompressed. A page takes whole
row groups, since a few rows can take most of one, and splits only one larger than itself. A column
written with a dictionary holds each distinct value once, and its footer does not say how often
each is used. The first page counts every row at the longest value the dictionary can hold. Later
pages count the values used evenly, a few bytes too many for short ones, and no less than the UTF-8
bytes the read measured so far. Rows DuckLake keeps in its catalog have no footer, nor a dictionary
without its distinct count: with nothing else to go by, a first page of 64 measures them.

No estimate covers every case: narrow rows measured, then a long value on most rows of a dictionary
used unevenly, make a later page larger than its share. A page DuckDB has no memory for is taken
again at half its rows, and the rest of its rows at the size that fit. None of them has reached the
consumer: DuckDB materializes a page before the read hands out a row. This goes down to one row, as
long as its row group fits: DuckDB decodes it whole, and a row group larger than DuckDB's memory
fails the read with an error that names the dataset and the row. A read recovers otherwise; a write
running beside it on the same memory may not, which is why the estimate still matters.

DuckDB decodes a Parquet row group whole, again for each page that has rows in it. Row groups
therefore end at 32 MB, or at 122,880 narrow rows (`src/internal/row-group-size.ts`). The first commit
of a process sets this as DuckLake's `parquet_row_group_size_bytes` option for the whole lake, unless
the lake has a value already. Files written before keep their row groups until something rewrites
them: rows of several KiB read more slowly from those, and a whole row group has to fit in
`memory_limit`.

Between two pages a read holds no transaction and no catalog connection, so any number of inputs can
be open, and metadata and writes stay available. Each read stays pinned to one immutable snapshot.
Retention's file deletion waits until no reads remain; it blocks new reads only while deleting, so
continuous traffic can postpone it. Finish the iterator, use `for await` with `break`, or pass
`signal` to cancel it. Projection and pipeline workers propagate their cancellation automatically.

Every engine uses its own spill subdirectory under `duckdb.config.temp_directory` (default:
`.tmp` for an in-memory engine). Closing it removes only that subdirectory. Sharing spill filenames
between engines can corrupt results. An empty `temp_directory` still disables spilling.

A write does not hold a connection's turn while its source iterable is producing
rows. `writeRows(...)` validates and stages rows in bounded in-memory batches, then
takes a turn only to flush each batch into the staging table, on the write's own
connection. Slow external reads (pagination, APIs, SFTP, retries) run outside any
turn, so other operations run between a write's batches. Large in-memory writes
also yield to the event loop between batches.

Datasets must declare a schema before they can be stored in DuckLake:

```ts
import { col, defineDataset, defineSync } from "@sixb/core"

const rawOrdersDataset = defineDataset("raw.erp.orders", {
  schema: [
    col("orderId", "string"),
    col("customerId", "string", { nullable: true }),
    col("total", "float64", { nullable: true }),
    col("createdAt", "timestamp", { nullable: true }),
    col("raw", "json", { nullable: true }),
  ],
  partitionBy: ["createdAt"],
  description: "Raw ERP order rows",
})

export const syncOrders = defineSync("sync-orders")
  .from(erp)
  .read(readOrders)
  .intoDataset(rawOrdersDataset)
```

`intoDataset(...)` takes the dataset definition, not a dataset id and options.
Export the definition from `datasets/` or pass it to
`createSixb({ datasets: [rawOrdersDataset], ... })` so the runtime and worker
use the same schema that DuckLake materializes.

DuckLake stores Sixb `decimal` columns as `DECIMAL(38, 9)` and returns them as exact strings, including from SQL previews. Writes that need more than 29 integer digits or 9 fractional digits are rejected before DuckDB can round or overflow them.

## Snapshot Writes

A snapshot of a dataset with a primary key writes only the difference from the latest version:
it deletes the rows whose key is gone or whose values changed, and inserts the new and changed
rows. The version reads exactly the rows written, as a full replacement would, and an identical
write commits nothing. A write that changes at least 80% of the rows replaces them all instead, as
does one that changes 5,000 rows or more and at least 5% of them: deleting many rows across files
costs more than writing them anew. Unkeyed datasets are always replaced. In a table of 100,000
rows or more, a guarded snapshot over a version in which at least 80% of the rows changed replaces
them again without comparing them first, and compares every 8th time: with a million rows, the
comparison costs a tenth of such a write.

A difference of up to 10 rows is inlined in the catalog and writes no file; automatic compaction
moves inlined rows to files later. DuckLake's change feed then holds only what each version
changed, and change reads between two versions use it (below).

### Change Reads

`readChanges` returns what changed between two versions. It reads DuckLake's change feed, at a
cost that follows what changed, when:

- the identity is the dataset's primary key;
- both versions together hold at least 100,000 rows, and the versions in between inserted and
  deleted at most half as many rows;
- every version in between was committed by this provider, which records what each one changed,
  and none changed the schema;
- retention expired no snapshot in between.

Otherwise it compares both versions in full. Compaction commits in between are skipped: they move
rows without changing them. When no version in between changed rows (`rowsChanged` in the commit
metadata, read from at most 32 snapshots), it returns an empty change set without reading the
table.

## Keyed Merges

Datasets with a primary key can apply ordered complete-row changes directly through the lake
provider. Key columns must be non-null strings; composite key order is significant.

```ts
import { change, col, defineDataset } from "@sixb/core"

const invoices = defineDataset("erp.invoices", {
  schema: [
    col("id", "string"),
    col("status", "string"),
    col("customerId", "string"),
  ],
  primaryKey: "id",
})

await lakeStorage.createDataset(invoices)

const merge = await lakeStorage.beginMerge({ dataset: invoices })
await merge.writeChanges([
  change.upsert({ id: "inv_1", status: "paid", customerId: "cust_1" }),
  change.delete({ id: "inv_2" }),
])
const result = await merge.commit()
```

For datasets without `sequenceBy`, changes remain ordered across `writeChanges(...)` calls, and the final change for a repeated key
wins. Upserts are complete rows rather than patches. Commit checks the dataset version captured by
`beginMerge`, applies effective changes atomically, and creates a version only when visible rows
change. An initial no-op returns `{ outcome: "unchanged", version: null }`; a later no-op returns the
existing latest version.

A commit deletes the rows its changes replace or remove, then inserts the new and changed rows in
one statement, whose sort DuckDB spills to disk past `memory_limit`. Rows go in in the order their
keys were first staged, or for a `sequenceBy` dataset where the accepted change was staged.

Datasets declaring `sequenceBy` instead compare source revisions: older changes are ignored,
identical ties are unchanged, and conflicting ties abort the merge. Deletes require
`change.delete(key, { sequence })`. Source revisions and deletion tombstones are stored in a
companion DuckLake table in the same transaction as visible rows, surviving snapshot expiration.
New tombstone state creates a version even when the visible rows stay the same; such a version
records `rowsChanged: false`. So does a newer upsert that differs from the stored row only in its
`sequenceBy` column: the row is kept and only its source revision advances. Sequenced provider
writes use merge sessions; snapshot syncs convert rows to ordered upserts.
Syncs use `commit({ createInitialVersion: true })` to make a first empty result
addressable. Later no-op commits reuse the current version, including after a concurrent write.
Use `commit({ retryOnConflict: true })` to rebase retained changes, with at most 3 attempts.
Explicit `expectedLatestVersionId` guards are never relaxed.
See [source ordering](../../docs/datasets/source-ordering.md).

Local catalogs serialize commits within one process. PostgreSQL catalogs support concurrent
writer processes. DuckLake commits a transaction on top of versions committed since it began
unless one of them conflicts with it. Inserting rows conflicts with a version that deleted rows of
the table or altered it, and deleting rows with one that inserted rows or altered it, or deleted
rows of the same file (any inlined rows count as one). Two writes that only insert never conflict,
nor do two that only delete from different files.

Every write but an unkeyed append runs a DELETE, and from DuckDB 2.0.1 a DELETE, even one that
matches no row, conflicts with any concurrent insert into the table (duckdb/ducklake#1394). So
keyed appends and merges keep keys unique, though DuckLake has no primary key: each deletes its
keys before inserting them, which for an append matches nothing, and of two writes of one new key,
the one that commits second fails. The remote tests of keyed writes fail on a DuckLake build that
stops counting such deletes.

Once committed, though, only the rows a write deleted conflict with later commits. A write that
missed a concurrent version could then keep that version's rows but record what it read before
them. Such a version claims its table, an idempotent comment update that makes any later
concurrent write conflict:

- a merge that inserts no rows, because its deletes alone do not conflict with a concurrent delete
  from other files (a keyed snapshot that would only delete rows rewrites an unchanged one
  instead);
- a version whose lineage carries dependencies on other datasets, or is unknown, unless it is a
  snapshot that deleted rows, so that no concurrent unkeyed append records a lineage without them;
- a version that changes no rows (new provenance), which also gives it a DuckLake snapshot.

Each claim bumps DuckLake's catalog-wide schema version, which every connection then reloads. On
PostgreSQL with two writers appending 100 rows each, claiming every commit cut throughput by a
quarter to a third in our measurements, writers to two different datasets included. Unkeyed
appends to a dataset that holds only its own columns, such as a sync target, commit concurrently.

A version that changes no rows, a schema change, a merge that only advances source ordering, and
an unkeyed append guarded on `expectedLatestVersionId` also fail on a concurrent commit to any
dataset of the catalog. The writer that loses reruns its whole commit from the retained staging
table: up to 16 attempts, the first rerun at once, later ones after a random wait in a window
that doubles from 20 ms up to 1 s (at most 9.3 s of waiting in all). A merge's
`commit({ signal })` also stops the wait, and a writer that runs out of attempts fails with
`LakeConcurrencyError`. Other provider/connection failures propagate without an automatic retry.

SQLite reads commit metadata before the write transaction, then verifies the native snapshot
has not changed; a race reruns the commit the same way, and data writes are applied once per
attempt. The catalog's existing journal mode is preserved.

Snapshot, append, and SQL-transform writes to keyed datasets also enforce unique keys so a later
merge never starts from an ambiguous baseline. Application authors normally use
`defineSync(..., { mode: "merge" })`; the sync worker stages those changes through this contract.

## DuckLake SQL Transforms

DuckLake SQL transforms let the provider run dataset-to-dataset transforms in
DuckDB without materializing source rows in JavaScript. The capability is exposed
on `DuckLakeStorage`:

```ts
lakeStorage.standard.id // "ducklake"
lakeStorage.standard.version // "1.0"
lakeStorage.sql.dialect // "duckdb"
```

The SQL callback receives provider-owned relation handles. Interpolate those
handles where a relation belongs; do not use physical table names. The provider
renders each handle with DuckLake time travel and rejects unresolved or fabricated
placeholders.

```ts
const previewRows = []

for await (const row of lakeStorage.sql.preview({
  sources: {
    orders: { dataset: rawOrdersDataset },
  },
  limit: 25,
  sql: ({ orders }) => `
    select
      customerId,
      count(*)::BIGINT as orders,
      sum(total)::DOUBLE as revenue
    from ${orders}
    group by customerId
    order by customerId
  `,
})) {
  previewRows.push(row)
}
```

`preview(...)` is for development and UI inspection. It always applies a bounded
provider limit; omitted limits default to 100 rows and requested limits are capped
at 1000 rows.

`execute(...)` writes the transform result as a normal `DatasetVersion`. Target
datasets must already exist, result columns must match the target schema by name,
order, and compatible DuckDB type, and resolved source versions are recorded in
`DatasetVersion.inputs`.

```ts
const customerInsightsDataset = defineDataset("analytics.customer_insights", {
  schema: [
    col("customerId", "string"),
    col("orders", "int64"),
    col("revenue", "float64", { nullable: true }),
  ],
})

const version = await lakeStorage.sql.execute({
  sources: {
    orders: { dataset: rawOrdersDataset, versionId: "ducklake:42" },
  },
  target: customerInsightsDataset,
  mode: "snapshot",
  producer: { kind: "pipeline", id: "customer-insights", runId: "run_123" },
  sql: ({ orders }) => `
    select
      customerId,
      count(*)::BIGINT as orders,
      sum(total)::DOUBLE as revenue
    from ${orders}
    group by customerId
  `,
})
```

Use `mode: "snapshot"` to replace the target contents, or `mode: "append"` to add
new rows to the existing target. Omitting a source `versionId` resolves the latest
committed version at execution time; providing a `versionId` pins that source for
repeatable transforms.

A source can pick the columns a transform may read with `columns`. The relation then exposes only
those columns, in that order, and referencing any other column fails:

```ts
sources: {
  orders: { dataset: rawOrdersDataset, columns: ["customerId", "total"] },
}
```

The committed version records its lineage in `DatasetVersion.lineage`: which columns each output
column was computed from, and which ones decide the result's rows and their order, traced through
what the source versions read record themselves. An append also keeps the lineage of the rows it
keeps. `analyze(...)` returns the SQL's own lineage, by source name, without reading any data or
requiring a committed source version. The provider binds the SQL in an isolated DuckDB instance
against empty tables shaped like the sources. SQL it cannot analyze exactly, such as `PIVOT`, still
executes. When its parse tree reads nothing but the sources and calls only functions by names DuckDB
defines, every column the sources expose is recorded as deciding its rows, so each output column
carries the markings of all of them. A `PIVOT` needs an explicit `IN` list for that.

Lineage only covers the sources. SQL that may read anything else, such as a lake table by its name,
a table function that reads files or other tables (`read_parquet`, `read_csv`, `query_table`), or a
macro the lake's setup defines, records no lineage for a pipeline version, and an unknown lineage
for any other one. Either way, the version is classified with every marking. Read data only through
the sources.

DuckDB promotes `sum(BIGINT)` results to `HUGEINT`. When the matching target column is a Sixb
`int64`, the executor applies a checked conversion back to `BIGINT` before comparing or writing
rows. Values outside the signed 64-bit range fail the transform instead of being truncated.

## Definition Updates

DuckLake supports schema evolution, and this provider exposes a small safe
subset of dataset definition updates through repeated `createDataset(...)`
calls.

Schema changes:

- add nullable top-level columns
- reorder existing column declarations without changing the stored table

Metadata changes:

- add or update `description` metadata
- add compatible `partitionBy` metadata

Rejected changes:

- add required columns
- drop columns
- rename columns
- change column types
- change column nullability
- change existing `partitionBy` metadata

Sixb matches existing columns by name, not by declaration position. If a
developer declares a new nullable column between existing columns, DuckLake still
stores that new physical column at the end of the table. Later `getDataset(...)`
calls return DuckLake's stored order.

Schema-only DuckLake commits count as Sixb dataset versions. After a schema
change, `getLatestVersion(...)` and `listVersions(...)` include the schema
version with `DatasetVersion.mode: "schema"` even if no rows were written in
that commit. Historical `DatasetVersion.schema` values come from DuckLake
metadata at that snapshot, so versioned reads validate projected columns against
the schema that existed at the requested version.

## Catalogs

Supported catalogs:

- `duckdb`: local DuckDB metadata file.
- `sqlite`: local SQLite metadata file.
- `postgres`: PostgreSQL metadata catalog, with optional `metadataSchema`.
- `quack`: a DuckDB metadata file that a Quack server shares with every process. See
  [Quack Catalog](#quack-catalog).
- `custom`: escape hatch for DuckLake catalog URI forms Sixb does not model
  yet, including DuckLake secrets.

```ts
const lakeStorage = new DuckLakeStorage({
  catalog: {
    type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "ducklake",
    user: "postgres",
    password: process.env.POSTGRES_PASSWORD,
    metadataSchema: "sixb_lake",
  },
  dataPath: "s3://sixb-lake/data",
  secrets: [
    {
      type: "s3",
      keyId: process.env.AWS_ACCESS_KEY_ID,
      secret: process.env.AWS_SECRET_ACCESS_KEY,
      region: "us-east-1",
      scope: "s3://sixb-lake",
    },
  ],
})
```

## PostgreSQL Configuration

Use a PostgreSQL catalog for production or any deployment where multiple Sixb
processes need to see the same DuckLake snapshots. Local DuckDB or SQLite
catalogs are better suited to development and tests.

PostgreSQL stores only DuckLake metadata. Dataset table data still lives under
`dataPath`, usually in object storage such as S3, R2, GCS, or Azure Blob.

```txt
PostgreSQL catalog  -> snapshots, schemas, transactions, metadata
dataPath            -> physical DuckLake table data and files
BlobStorage         -> Sixb fileRef payload bytes
```

Recommended production shape:

```ts
const lakeStorage = new DuckLakeStorage({
  catalog: {
    type: "postgres",
    host: process.env.PGHOST!,
    port: Number(process.env.PGPORT ?? 5432),
    database: process.env.PGDATABASE!,
    user: process.env.PGUSER!,
    password: process.env.PGPASSWORD!,
    sslMode: "require",
    applicationName: "sixb-api",
    connectTimeoutSeconds: 10,
    metadataSchema: "sixb_lake",
  },
  dataPath: "s3://sixb-lake/data",
  duckdb: {
    config: {
      threads: "2",
    },
  },
  postgresPool: {
    maxConnections: 8,
    waitTimeoutMillis: 30_000,
    idleTimeoutMillis: 1_000,
    maxLifetimeMillis: 300_000,
    enableThreadLocalCache: false,
  },
  secrets: [
    {
      type: "s3",
      keyId: process.env.AWS_ACCESS_KEY_ID,
      secret: process.env.AWS_SECRET_ACCESS_KEY,
      region: "us-east-1",
      scope: "s3://sixb-lake",
    },
  ],
})
```

### What Each Setting Controls

| Setting | Controls |
| --- | --- |
| `catalog` | The PostgreSQL database DuckLake uses for metadata. |
| `catalog.metadataSchema` | The schema that holds DuckLake metadata tables. |
| `dataPath` | Where DuckLake stores physical table data. |
| `duckdb.config.threads` | Local DuckDB worker threads inside this process. |
| `postgresPool` | DuckDB PostgreSQL extension connections for DuckLake metadata. |

The process's connection budget counts this pool with the storage's: see
[Runtime and Connections](#runtime-and-connections), and for a deployment's total, the deployment
guide's "Database connections".

### Pool Options

`postgresPool` maps to DuckDB's PostgreSQL extension pool settings for the
DuckLake metadata catalog.

| Option | Use it for |
| --- | --- |
| `maxConnections` | Pool cache limit; parallel scans can temporarily exceed it. |
| `waitTimeoutMillis` | How long a request can wait for a pool connection. |
| `idleTimeoutMillis` | How quickly unused pool connections are released. |
| `maxLifetimeMillis` | Recycling long-lived PostgreSQL connections. |
| `enableThreadLocalCache` | Keep `false` for constrained databases. |
| `healthCheckQuery` | Custom pool connection health checks, rarely needed. |

Prefer `postgresPool` over raw `setupSql` for PostgreSQL pool tuning. The
provider applies the settings before and after DuckLake attachment so the
metadata catalog uses the intended pool.

### Service Layout

Each service process that constructs `DuckLakeStorage` owns its own DuckDB
runtime and PostgreSQL pool. Avoid creating the lake provider in services that
do not need it.

```txt
needs DuckLakeStorage:
  api reads, sync worker, pipeline worker, projection worker

does not need DuckLakeStorage:
  static app server, health-only process, services that only use BlobStorage
```

On very small PostgreSQL plans, run fewer lake-owning processes or group workers
into one process before lowering `maxConnections` too far. A pool budget below
`4` can become fragile because one runtime may need several metadata operations
during attach, commit, and snapshot hydration.

Use `custom` when you need to pass a DuckLake catalog URI that Sixb does not
model directly:

```ts
const lakeStorage = new DuckLakeStorage({
  catalog: {
    type: "custom",
    uri: "postgres:dbname=ducklake host=127.0.0.1 user=postgres",
    extensions: ["postgres"],
  },
  dataPath: "s3://sixb-lake/data",
})
```

`setupSql` runs once per process, after required DuckDB extensions load and before DuckLake
`ATTACH`, so callers can install extra extensions, set DuckDB options, or create
secrets manually when the typed options are not enough. What it sets holds for every lake operation,
whichever connection runs it: the provider repeats `SET`, `USE` and `SET VARIABLE` statements on each
connection it opens. Create macros, tables and secrets without `TEMP`, which no operation would see.

```ts
setupSql: ["SET TimeZone = 'Europe/Paris'", "CREATE MACRO cents(x) AS CAST(x * 100 AS BIGINT)"],
```

## Quack Catalog

[Quack](https://duckdb.org/docs/2.0/quack/overview) is DuckDB's own server: one process
holds a DuckDB file and the others connect to it. As a catalog it does what PostgreSQL does, so every
Sixb process sees the same snapshots, with nothing but DuckDB to run. Quack is new in DuckDB 2.0, so
treat this catalog as a preview.

```ts
const lakeStorage = new DuckLakeStorage({
  catalog: {
    type: "quack",
    host: "catalog.internal", // HTTPS to any host but localhost
    port: 9494, // the default
    token: process.env.QUACK_TOKEN,
  },
  dataPath: "s3://sixb-lake/data",
})
```

You run the server: a DuckDB session on the catalog file, such as `duckdb catalog.duckdb`, that
stays open. It runs DuckLake's commits itself, so it loads `ducklake` beside `quack`:

```sql
INSTALL ducklake; LOAD ducklake;
INSTALL quack; LOAD quack;
CALL quack_serve('quack:localhost:9494', token = 'a long random token');
```

- **Network**: the server listens on localhost only. To reach it from another host, put an HTTPS
  reverse proxy in front of it; Sixb connects over HTTPS to any host but `localhost`.
- **Backups**: copy the catalog while writes go on, from the server's own session. It takes
  milliseconds, and the copy opens as a lake:

  ```sql
  ATTACH 'catalog-2026-12-04.duckdb' AS backup;
  COPY FROM DATABASE catalog TO backup;
  DETACH backup;
  ```

  Copying the file itself is not safe while the server writes it.
- **Restarts**: processes attach again on their next call. A commit that was waiting reruns on the
  rows it staged; a call already running when the server stopped fails.
- A new lake gets DuckLake's 1.1 format. Several processes can create it at once: one that attaches
  while another is still creating it attaches again, for about 3.5 seconds at most.

## Branches

`lakeStorage.branches` implements core's `Branches<LakeStorage>`: a branch is the lake as it was at
`create`, in main's own catalog database, reading main's files and writing its own.

```ts
await lake.branches.create("feature/churn")
const branch = await lake.branches.open("feature/churn") // a normal DuckLakeStorage
await lake.branches.list() // ["feature/churn"]
await lake.branches.drop("feature/churn") // its catalog and its files
```

| Catalog    | A branch's catalog                                       | Its own files                         |
| ---------- | -------------------------------------------------------- | ------------------------------------- |
| PostgreSQL | schema `<metadataSchema>_branch_<slug>_<hash>`, same DB   | `<dataPath>-branches/<slug>_<hash>/`  |
| DuckDB     | file `<catalog>.branch-<slug>_<hash>.ducklake` beside it | `<dataPath>-branches/<slug>_<hash>/`  |

SQLite, Quack and in-memory catalogs have no `branches`. `<slug>_<hash>` keeps names that slug alike
(`feature/a`, `feature-a`) apart, and fits PostgreSQL's 63-byte identifiers; the name itself is
stored in the branch's `ducklake_metadata` (`sixb_branch`).

**A login of its own.** `create(name, login)` gives a PostgreSQL branch's catalog to the login the
project's database made for the copy (`BranchLogin`): it owns that schema and reads nothing of
main's. `open(name, login)` connects as it, in place of the catalog's own user, and touches the
branch's catalog only. Main's user must be able to act as the login, which it can on the server
where it made it: a catalog on another server is refused at `create`. A DuckDB catalog has no
logins, and ignores it.

Main's user never reads what belongs to a branch's login: its owner could put a view there whose
functions run as whoever reads it. Main writes what it needs of a PostgreSQL branch in a table of its
own, `sixb_branches` in its metadata schema: the branch's name, and the files of main's it lists.
`list` and main's maintenance read that table, and `drop` finds the schema by the branch's name. A
database where every login may create in a schema, as in `public` before PostgreSQL 15, is refused at
`create`: main's queries could run a function a branch puts there.

**Create** copies every `ducklake_*` table, inlined rows included, as of one moment: on PostgreSQL
one REPEATABLE READ transaction of `INSERT … SELECT` beside main's (main's reads and writes go on),
on DuckDB one `COPY FROM DATABASE` into a staging file linked to the branch's name. In the copy:

- Data and delete file paths become absolute, so they still name main's files. Schemas and tables
  stay relative, so what the branch writes lands under its own data path.
- Main's deletion schedule is emptied: none of it is the branch's.
- A catalog table with a `path` column this provider does not know is refused, so that a newer
  DuckLake build cannot hand a branch main's files to delete. A failure keeps nothing.

**Open** attaches the branch's catalog with main's options, its stored data path and
an in-memory DuckDB. Snapshot ids, so version ids, continue main's: a version main wrote reads
`ducklake:<n>` on both sides, and a branch's projections see that they already hold it.

**Neither side deletes the other's files**:

- A branch deletes only files under its own data path. Before each deletion, its maintenance takes
  every other path out of its schedule; main deletes those once it no longer needs them. Compaction
  and orphan deletion run as on main: orphan search lists only the branch's data path.
- Main keeps every file a branch may read. Before each deletion its maintenance restarts the
  schedule of those files, so no pass reaches them meanwhile. On DuckDB they are the files the
  branch still lists. On PostgreSQL they are the ones it listed when it was made, until it is
  dropped. A branch created meanwhile lists only files main still read when it was copied, which main
  deletes an hour after scheduling them at the earliest. Main's orphan search never reaches a
  branch's directory, beside its data path, nor a held file, which its schedule still names.

**Drop** removes the catalog first, so main stops keeping files for the branch, and ends the
sessions that hold a lock on it past 2 seconds. Then it deletes
every file under the branch's data path: local, or on S3, R2, GCS or Azure with the lake's secrets,
whose login must be allowed to delete. Run again, it finishes a drop that stopped midway.

On Azure, DuckLake deletes them itself (`ducklake_delete_orphaned_files` on an empty catalog over
the branch's data path), so a drop reaches them with any credential the lake runs with. It deletes
Parquet and Puffin files, all a lake writes.

## Blob Storage

DuckLake stores `fileRef` values as dataset row metadata only. Blob payload
bytes are owned by a separate Sixb `BlobStorage` provider, such as
`@sixb/blob-local`, and should be composed beside this lake provider when
creating a runtime.

## Tests

Fast unit tests:

```bash
bun --filter @sixb/ducklake test
```

Local DuckLake e2e tests:

```bash
bun --filter @sixb/ducklake test:e2e:local
```

Docker-backed PostgreSQL, SeaweedFS (S3-compatible) and Azurite (Azure Blob) e2e tests, branches of
a PostgreSQL catalog included:

```bash
bun --filter @sixb/ducklake test:e2e:remote
```

`test:e2e` runs the local suite first, then the remote suite. Remote e2e
container setup and teardown live in `tests/setup.ts`, following the same
preload pattern as the other Docker-backed packages in this repo.

Relevant upstream docs:

- [DuckLake connecting](https://ducklake.select/docs/stable/duckdb/usage/connecting)
- [DuckLake catalog choices](https://ducklake.select/docs/stable/duckdb/usage/choosing_a_catalog_database)
- [DuckDB S3 API and secrets](https://duckdb.org/docs/current/core_extensions/httpfs/s3api)
- [DuckDB Azure extension](https://duckdb.org/docs/current/core_extensions/azure)
