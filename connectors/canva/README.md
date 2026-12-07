# @sixb/connector-canva

Work with Canva from Sixb on behalf of a connected Canva user: list designs, export them to images,
PDF or video, comment on them, upload assets, browse folders, fill brand templates, resize designs
and import files as designs.

The connector follows the [Canva REST APIs](https://www.canva.dev/docs/apps/rest-apis/) (formerly
the Connect APIs), version `2024-06-18`. Inputs and results keep Canva's field names, so Canva's
reference describes every value.

## Create the Canva app

1. In the [Developer Portal](https://www.canva.com/developers/apps), create an app and choose who
   can use it. The choice is final.

   | App | Who can connect | Requirement |
   | --- | --- | --- |
   | Restricted to your Canva team | Members of that team | A Canva Enterprise team |
   | Anyone on Canva | Any Canva user | Canva's review before release |

   The connector uses a Canva sign-in, so it does not work with a "No Canva sign-in required"
   (service) app.

2. Go to **Outside Canva** and start the integration. On **Configuration**, turn on **Canva REST
   APIs** and select the scopes your project needs.

3. On **Redirect URLs**, add your Sixb API's callback:

   ```text
   https://<sixb-api-origin>/auth/connectors/callback
   ```

4. On **Configuration**, copy the client ID and generate a client secret. Canva asks for
   multi-factor authentication or single sign-on on the account that owns the app.

For local development, register the callback of the address you open Sixb on. Canva's own guide
uses the loopback address, `http://127.0.0.1:<port>`.

An app released to anyone on Canva cannot use preview APIs: Canva's review rejects it. The
[coverage table](#what-the-connector-covers) marks them.

## Define and authorize the connector

```ts
// connectors/canva.ts
import { defineConnector } from "@sixb/core"
import { canva } from "@sixb/connector-canva"

export const designs = defineConnector("canva", canva({
  clientId: process.env.CANVA_CLIENT_ID!,
  clientSecret: process.env.CANVA_CLIENT_SECRET!,
  scopes: ["design:meta:read", "design:content:read", "profile:read"],
}))
```

Follow [OAuth connectors](https://docs.sixb.ai/connectors/authentication) to set
`connectorConnections.encryptionKey` and connect an account with `useConnectorConnection`.

- Request each scope explicitly: a write scope does not include its read scope.
- A connection acts for one Canva user in one team, and reaches only the designs, folders and
  assets that user can open in Canva.
- With `profile:read`, the connection is labeled with the user's name; without it, with their id.
- Use one Canva app per connector definition. Canva keeps a single consent per user and app, so
  disconnecting a user in one place ends that user's connections everywhere the app is used.

## Use it

Export a design and keep the files. One link comes back per page for image formats:

```ts
const client = await sixb.connector(designs, { owner: { type: "project" }, slot: "studio" })

const job = await client.exports.wait(
  await client.exports.create({ design_id: "DAGabc123", format: { type: "png" } })
)

for (const url of job.urls) {
  const file = await client.download(url)
  // Stream file.body where the image belongs, such as blobs.put({ body: file.body }) in a sync.
}
```

Leave a comment on a design. The connected user is its author:

```ts
const thread = await client.comments.createThread("DAGabc123", {
  message_plaintext: "Page 3: the logo is cropped",
})
```

## What the connector covers

| Resource | Methods | Scopes |
| --- | --- | --- |
| `users` | `me`, `profile`, `capabilities` | `profile:read`, except `me` |
| `designs` | `list`, `listAll`, `get`, `create`, `listPages`¹, `exportFormats`, `dataset` | `design:meta:read`, `design:content:read`, `design:content:write` |
| `exports` | job | `design:content:read` |
| `comments`¹ | `createThread`, `getThread`, `createReply`, `getReply`, `listReplies`, `listAllReplies` | `comment:read`, `comment:write` |
| `reviews`¹ | `list`, `listAll`, `update` | `design:meta:read`, `design:meta:write` |
| `assets` | `get`, `update`, `delete` | `asset:read`, `asset:write` |
| `assetUploads`, `urlAssetUploads` | job | `asset:read`, `asset:write` |
| `folders` | `create`, `get`, `update`, `delete`, `listItems`, `listAllItems`, `moveItem` | `folder:read`, `folder:write` |
| `brandTemplates` | `list`, `listAll`, `get`, `dataset`, `publish`¹ | `brandtemplate:meta:read`, `brandtemplate:content:read`, `brandtemplate:content:write` |
| `autofills` | job | `design:content:write`, `design:meta:read` |
| `resizes` | job | `design:content:read`, `design:content:write` |
| `imports`, `urlImports`, `imageToDesignImports`¹ | job | `design:content:write` |
| `download(url)` | Fetches an export or a thumbnail | none |

¹ Preview in Canva: it may change without notice.

Brand templates, autofill and resizing depend on the user's Canva plan. `users.capabilities()`
tells what the connected user can do; a call the plan does not allow fails with a `CanvaApiError`.

### Jobs

Canva runs exports, uploads, autofill, resizes and imports as jobs. Each job resource has the same
three methods:

| Method | Result |
| --- | --- |
| `create(input)` | Starts the job and returns it, usually `in_progress` |
| `get(jobId)` | Reads the job once |
| `wait(job, { timeoutMs })` | Polls until Canva finishes, then returns the job with its result |

`wait` polls at the pace Canva recommends, for 10 minutes by default. It throws a `CanvaJobError`
carrying Canva's failure code, or `timed_out`; the error's `jobId` lets you read the job again.

Upload a file with a known length: a `Blob`, an `ArrayBuffer` or a `Uint8Array`. `Bun.file(path)`
sends a large file from disk without loading it:

```ts
const upload = await client.assetUploads.wait(
  await client.assetUploads.create({ name: "Storefront", file: Bun.file("storefront.mp4") })
)
```

### Lists

`list` returns one page as `{ items, continuation }`; pass `continuation` back for the next page.
`listAll` follows the pages for you:

```ts
for await (const design of client.designs.listAll({ ownership: "owned" })) {
  // …
}
```

## Limits to plan around

- **Links expire.** Export links last 24 hours, thumbnails 15 minutes, edit and view links 30 days.
  Copy the files you need instead of storing the links.
- **Canva does not report design changes.** Compare a design's `updated_at` to detect an edit.
- **Comments belong to a design**, not to a page or an element, and Canva has no endpoint listing
  a design's threads: keep the thread ids you create.
- **Exports are rate limited** to 20 a minute and 500 a day per user. Exporting with
  `export_quality: "pro"` fails with `license_required` when the design uses premium elements the
  user has no license for.

The connector does not include Canva's webhooks, whose delivery signature Canva does not document,
nor design analytics, AI generation, design merges and the print partner endpoints.

## Failures, retries and cancellation

- A `CanvaApiError` carries the HTTP `status`, Canva's `code` (such as `design_not_found`), and
  `upsellUrl` when the user's plan lacks a feature.
- Reads retry twice after a network error, a 429 or a 5xx, and replay once with a fresh token after
  a 401. Writes are sent once: a replayed write could create a second design, comment or job.
- `wait` stops at its deadline with a last poll; a poll already in flight finishes first.
- Every method accepts a `signal`. Stopping the connector cancels its requests and waits.

Options, besides the app's credentials and scopes:

- `timeoutMs`: timeout of one API request, 30 seconds by default. Uploads and downloads have none.
- `maxRetries`: retries of a read, 2 by default.

## Verification

```bash
bun test ./connectors/canva/tests/
```

The tests use mocked HTTP responses; no Canva account is required. Check the browser authorization
and real account access by hand with the setup above.
