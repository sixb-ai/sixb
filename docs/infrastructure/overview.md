# Infrastructure providers

Infrastructure providers store your project's data, its events, and its background work. Choose one implementation for each required slot in [Project configuration](../runtime/overview.md).

Open a package's README for installation and configuration options.

## Object storage

The `storage` provider stores objects, relationships, telemetry, authentication state, events, execution history, and the work that waits for a worker.

| Provider | Use for |
| --- | --- |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/sqlite#readme" target="_blank" rel="noopener noreferrer">SQLite</a> | Persistent local development. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/pg#readme" target="_blank" rel="noopener noreferrer">PostgreSQL</a> | Shared storage for production services. Needs PostgreSQL 14 or later. |

## Dataset storage

The `lakeStorage` provider stores datasets and their versions.

| Provider | Use for |
| --- | --- |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/ducklake#readme" target="_blank" rel="noopener noreferrer">DuckLake</a> | A dataset lake with a local or PostgreSQL catalog and local or object storage. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/lake-local#readme" target="_blank" rel="noopener noreferrer">Local lake</a> | File-based datasets on local disk. |

## File storage

The `blobStorage` provider stores the bytes behind file references.

| Provider | Use for |
| --- | --- |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/blob-local#readme" target="_blank" rel="noopener noreferrer">Local files</a> | Files on your development machine. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/blob-s3#readme" target="_blank" rel="noopener noreferrer">S3</a> | Shared files in S3 or a compatible service. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/blob-azure#readme" target="_blank" rel="noopener noreferrer">Azure Blob Storage</a> | Shared files in Azure. |

## Live text

The `broker` carries what is only worth seeing live: the agent's replies as they are written, and edits and cursors in a shared artifact. It is optional. Without one, these stay in the memory of the process that writes them, 64 MB at most.

Set one when your project runs as several processes. With PostgreSQL storage, it needs no other service:

```ts
import { createSixb } from "@sixb/core"
import { PostgresBroker, PostgresStorage } from "@sixb/pg"

const storage = new PostgresStorage({ connectionString: process.env.DATABASE_URL })

export const sixb = createSixb({
  storage,
  broker: new PostgresBroker(storage),
})
```

`PostgresBroker` uses the connections of the storage you give it. Run `sixb db migrate`, or start a service, to create its tables.

| Provider | Use for |
| --- | --- |
| <a href="https://github.com/sixb-ai/sixb/tree/main/storage/pg#broker" target="_blank" rel="noopener noreferrer">PostgreSQL</a> | Projects on PostgreSQL storage. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/broker/redis#readme" target="_blank" rel="noopener noreferrer">Redis Streams</a> | Many replies at once, when you want that work off your database. |
| <a href="https://github.com/sixb-ai/sixb/tree/main/broker/nats#readme" target="_blank" rel="noopener noreferrer">NATS JetStream</a> | Projects that already run NATS. |

Without a shared broker, a project in several processes loses no data and no work. Agent replies show once they end, not word by word, **Stop** takes up to two seconds, and people connected to different web servers do not see each other's edits to an artifact until they are saved.

For local development and tests, `@sixb/core` includes `InMemoryStorage`, `InMemoryLakeStorage`, and `InMemoryBlobStorage`. Their state is lost when the process stops and is not shared with other processes.

## Choose a production setup

A typical setup uses PostgreSQL for objects, DuckLake with a PostgreSQL catalog and shared object storage for datasets, and S3 for files. Add `PostgresBroker` to show agent replies as they are written.

All services must use the same providers and project ID. Separate dataset and file storage locations so their contents can be managed independently. See [Deployment](../deployment/overview.md) for building and starting the services.
