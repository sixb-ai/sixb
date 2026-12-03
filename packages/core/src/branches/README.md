# Hosted branches

A git branch of the project, run next to production on production's data at one moment. Each of
production's providers branches what it holds (`Branches<T>`, `provider-branches.ts`): production
only says which branch, and when. The branch's own `sixb dev` runs in a sandbox with production's
values, in branch mode, behind a front that answers only production: it opens every provider on
the branch before anything uses them, and serves. Branch mode (`branch-mode/README.md`) holds the
branch to its gates: production's data is never changed by the framework on a branch.

```txt
sixb.branches.start(name)       branches row (wanted: running)
sixb.branches.attach(name)      the same, or a lease for a person's machine once its data is copied
        │
sixb serve worker branches      reads the remote's heads (git ls-remote, every 10 s)
  │                             claims the row once the remote has the branch (lease, revision)
  ├─ every 20 s   renew the lease; past it unrenewed, let the branch go
  ├─ sandbox      network limited to what the branch needs; resumed, or made anew under its
  │               name: Bun if missing, clone, install, each a worker command
  ├─ copy         as the creator, who may still manage the source: storage, lake, then blob
  │               storage each `branches.create(name)`, the last made dropped if one fails
  ├─ runtime      `sixb dev` in branch mode, with production's values: its front, its API, the
  │               project's app, on providers opened with `branches.open(name)`
  ├─ every 3 s    keep-alive, pull remoteCommit, refresh, status and use from the front
  ├─ attached     a machine's lease is live: the runtime stops, the sandbox and the pulls go on;
  │               the lease ends → the runtime starts on the last push
  └─ stop         unused 20 min, or drained → stopped, its data kept;
                  deleted, gone from the remote, or 14 days unopened → sandbox (by name), the
                  providers' `branches.drop(name)` (blobs, lake, objects), row
```

| Where | What |
|---|---|
| `execution.ts` | `sixb.branches`: list, start, refresh, stop, delete, sign-in, attach. They only say what is wanted, over the row as read |
| `attachments.ts` | A machine's lease on a branch: its secret, its lifetime |
| `data.ts` | Production's side of a branch's data: which providers, in what order, and the clean-up |
| `copy-slots.ts` | How many branches are created at once: two per project in each process, one per person |
| `endpoints.ts` | Where each of production's providers connects, as it says when it is made: the sandbox's network |
| `runtime.ts` | The branch runtime: what its starter gives it besides `SIXB_BRANCH` (key, origins, when its data was taken), and its front's status |
| `source.ts` | `createSixb({ source })`, the checkout recipe and the install |
| `@sixb/branch-worker` | The worker: the read of the remote, the lease, the copy, the runtime |
| `storage/branches` | Each branch's row: what is wanted of it, and what its worker found |
| Each provider | What its `branches` does with what it holds: its own README (`@sixb/pg`, `@sixb/ducklake`, the blob storages) |
| CLI `dev-branch.ts` | The runtime's front |

## What a copy holds

Opening a branch takes `can.manage(project.source)`, which trusts its holder with all of
production's data, so a copy is not narrowed to what they read: every object of every type,
marked properties included, every link, every member and group, every dataset and every uploaded
file. The grant is the boundary: a branch's code reads all of its copy, and runs with production's
values, the database login and storage keys included.

| Holds | How |
|---|---|
| Who took it | `copyBranchData` (worker) refuses a creator who is no longer an active member holding the grant |
| One branch, all or nothing | `createBranchData` creates objects, then the lake, then blobs: no object is ahead of the lake, and the branch's projections catch up on what the lake holds more. A provider that fails drops what the others made, so the next copy is never refused by a name they hold |
| Each provider branches what it holds | `unbranchedProvider` refuses a production whose storage, lake or blob storage has no `branches`, naming it: the worker never starts, and the Console says what to use |
| Nothing goes through the framework | No provider contract takes a URL, a token or a production endpoint. A branch's runtime opens the project's own providers, with production's values, on the branch |
| Who runs on it | Everyone signs in through production's handover, which checks the grant, on a hosted branch and on a computer alike; requests run under the project's own roles and markings |

## Lifecycle

| Event | What happens |
|---|---|
| Start | A row, with its namespace and key. The worker claims it once the remote has the branch; a branch the remote never had fails, and says so |
| Attach | As start, but a branch the remote does not have yet runs the remote's default branch until its first push (`followsDefaultBranch`). Once its data is copied, a lease for the machine: see "Attaching a machine" |
| Claim | Sandbox resumed, or made: its checkout runs as the worker's own commands, each bounded at 10 min and failing in its own words, Bun installed from npm first where the image has none or one older than 1.4.2, then first on the PATH. A last step marks the checkout done. Copy taken when the branch has none, runtime started |
| Push | The read of the remote writes the head to `remoteCommit`; the worker holding the branch resets its checkout to it, and the runtime's watcher reloads the code. A push that changes `package.json` or a lockfile stops the runtime, installs, then starts it. The data stays |
| Refresh | A new copy: the branch's data is dropped and created again, so what the branch wrote goes. The row has no copy until the new one is made |
| Stop, or 20 min unused | The runtime stops; the branch's data stays, and a provider that persists sandboxes keeps its state |
| Start again | The runtime starts again on the branch's data. A sandbox whose last session still runs (its worker died) is waited for, up to 12 min. One whose state is gone, or whose first checkout never finished, is deleted by name and made anew under the same name and port: the port is the sandbox's route, set when it was made, and the worker never changes it |
| Machine ended | A provider that ends a session at its limit (Vercel's plan maximum) stops the branch, with a `machine-ended` notice |
| 14 days unopened | Its data goes; the next open takes a new copy |
| Lease ends | Released, or a minute unrenewed: the worker writes the lease away over the row's revision (a late renewal is refused), and the sandbox's runtime starts on the last push. A sandbox that ended meanwhile stops the branch then, with `machine-ended` |
| Delete, or its remote branch deleted | Sandbox, data and row go. A branch is deleted from the remote only once the remote had it (`remoteBranch` names it). A saved sandbox is deleted by name (`SandboxFactory.destroy`), without a session or credentials. A delete that fails stays wanted, and the next claim tries again |
| Worker drained or stopped | Each branch it holds is put back as a stop puts it, at once: the next worker opens it |
| Nobody holds it, stopped | `settleStopped` writes it stopped through its revision, once per revision and worker, so a branch whose worker died reads as it is. One unopened for 14 days loses its data there |

A merge ends nothing by itself: a branch reset to the default branch looks the same, and would
lose its data. A branch ends when its remote branch is deleted, as a merged one usually is.

Use is what the runtime's front forwards: production's status reads don't count. A machine's live
lease counts as use too, and a released or lapsed one starts the idle time again. A copy counts
as use when it ends, however long it took.

## The lease

A worker holds a branch for 60 s at a time and renews it every 20 s, apart from its work: a
clone, a copy or an install outlasting the lease never lets another worker take the branch. A
worker that cannot renew in time lets the branch go: it stops the runtime and the sandbox, as
another worker may hold the branch by then. A worker that begins stopping claims nothing more.
Before each step that drops what the branch has (its data, its sandbox), the hold checks the lease
still holds for 15 s, renewing it first when it does not: a worker back from a pause finds another
worker's name on the row, and drops nothing.

The worker's writes compare the row's revision. A retry after someone else moved the row on
writes what the worker found, but never its own `wanted` over a newer delete, stop, open or
refresh.

The read of the remote (`mirror.ts`) writes why it failed to `remoteError` on the branches that
wait for it, a private repository read without credentials say, and clears it once a read
succeeds. Source credentials come from the project's sandbox `auth`, with the host's connector
connections for an OAuth source: the creator's own for a branch's clone, and a waiting branch's
creator's for the read of every branch.

## The runtime

`sixb dev` in the sandbox, started with production's values (the worker's `productionEnv`: the
project's `.env` production started from, and every variable `sixb.env.ts` declares that its
environment sets, read again at each start), then branch mode's variables over them:
`SIXB_BRANCH`, `NODE_ENV=production`, the front's key and port (`SIXB_BRANCH_KEY`,
`SIXB_BRANCH_PORT`), plus:

| Variable | Read by |
|---|---|
| `SIXB_BRANCH_PUBLIC_ORIGIN` | The project's app, which sends its API requests to the front |
| `SIXB_BRANCH_PRODUCTION_ORIGIN` | The runtime (`hosted.productionOrigin`), for the bar on every page: production's app, from the worker's `SIXB_APP_PUBLIC_ORIGIN` |
| `SIXB_BRANCH_COPIED_AT` | The runtime, which says how old its data is |

`createSixb()` reads `SIXB_BRANCH` and opens the project's storage, lake and blob storage on the
branch before anything sees them (`branch-mode/README.md`). The worker refuses a sandbox recipe that
sets `env`, which its provider would give every sandbox: a branch runs with production's values
only.

The front, on the branch's port, never loads project code. It answers with the generation's state,
the commit, the project file a startup error points at, and its use: the API requests and the
sockets it accepted from a signed-in browser, never a crawler, a refused session or the "starting"
page. Its status (`/__sixb/branch`) and the handover's prepare need the branch's key, which only
production holds, and only the handover receives it; the rest is people's traffic, which the
branch's own sessions guard. Until the runtime answers, a request without the key gets a bare
"starting" page, never a startup error. It sends the API's paths (`/api`, `/auth`, `/ws`, `/docs`,
`/health`, `/ready`) to the API on the next port, and the rest to the project's app on the one
after. A runtime that keeps exiting starts again after 5 s, then twice as long each time, up to 5
min; one that never answers within 3 min fails the branch.

## Attaching a machine

A branch runs one runtime at a time. `sixb dev --branch` runs local code on the branch's data:
production's API attaches the person's machine, and the sandbox's runtime stops until the machine
lets go. Production gives the machine the lease and when the data was branched, nothing else.
These calls are the CLI's own protocol, not a public API: the public docs leave them out.

```ts
const answer = await sixb.branches.attach(name, { machine, takeOver?, retryFailed? })
// { status: "waiting", branch, retryAfterMs } while production branches its data: ask again
// { status: "attached", attachment }: the lease ({ id, secret, expiresAt, renewEveryMs, copy })
await sixb.branches.renewAttachment(name, { id, secret }) // every 20 s
await sixb.branches.releaseAttachment(name, { id, secret })
```

Over HTTP: `POST /api/branches/attach` with `{ name, machine, takeOver?, retryFailed? }`, then
`POST /api/branches/attachments/renew` and `/release` with `{ name, id, secret }`. Each takes
`can.manage(project.source)`, from a session or a personal access token.

```txt
attach(name, { machine })   starts the branch if needed; 202 { waiting, branch } until branched
    │  CAS on the row's revision: one lease ({ id, secret's hash, person, machine, expiresAt })
machine     renews every 20 s (re-checks the grant, hears the remote's head); a minute unrenewed,
            the lease is over. Asked again within 10 s, production only checks it: no write
worker      sees the lease: stops the runtime, keeps the sandbox and its pulls; once it ends,
            starts the runtime on the last push
```

| When | The branch |
|---|---|
| Another machine holds it | Refuses with `branch.attached`, naming whose it is; `takeOver` ends theirs. The same person on the same machine takes it back without (a crashed `sixb dev` within its minute) |
| Its copy or start failed | Answers `waiting` with the branch `failed` and its `error`. Only `retryFailed`, sent on the first attach of a `sixb dev --branch` run, starts it again: a poll never branches the data anew |
| The machine stops renewing | Goes back to its preview a minute later, on the last push |
| It is refreshed, stopped or deleted | The lease is revoked: its next renewal is refused (`branch.attachment_ended`) and the machine stops its dev process, at most 20 s later. The worker touches the branch's data only once the lease has expired or the machine released it |
| The person loses `can.manage(project.source)` | The next renewal is refused |
| Someone opens its preview | 503, "This branch is running on Ada's computer. It comes back here when they stop." Signing in is refused with `branch.attached` |

| Holds | How |
|---|---|
| One lease | Written over the revision attach read: two machines attaching at once get one lease, the other `branch.attached` |
| One runtime, by agreement | Nothing cuts a runtime off: it runs with production's values. The worker stops the sandbox's runtime at its next tick once a lease is live, a machine whose renewal is refused stops its dev process, and a revoked lease keeps the branch's data untouched until it expires or is released, so a machine still running never meets a new copy |
| Use | Each renewal counts as use: a lease that lapses after the idle time hands the branch back, never stops it |
| The secret | `sixb_attach_…`, given once; production keeps its SHA-256 and compares in constant time |

While attached the row reads `state: "stopped"`; the Console says on whose computer.

## Signing in

A branch has an origin of its own, never production's, on a site that isn't production's either:
`<namespace>.<source.previewDomain>` when the project names one, else the sandbox's URL.
`preview.ts` holds the rule. Same-site pages get each other's `SameSite` cookies and can set each
other's cookies on the shared domain, so a branch page on production's site could act as its
viewer: the host refuses a preview domain on its `cookieDomain`'s site, and the server one on its
API's or its app's, by the Public Suffix List (`tldts`, private suffixes included, as browsers).
Branches under one preview domain do share a site with each other; a domain on the list's private
part, as `vercel.app` is, keeps them apart too.

Production's server answers every host under the preview domain: `BranchPreview`
(`server/src/routes/branch-preview.ts`) forwards a branch's host, WebSockets included, without the
key, and answers 404 for any other (the bare domain, nested labels), 503 while the branch starts.
It finds the branch by namespace (`getByNamespace`, indexed), trusting a row for 2 s, and bounds
what branch code holds: 64 requests and sockets for all branches, 30 s to start answering, 5 min
for a response, an hour for a socket.

```txt
production  sixb.branches.signIn(name)     can.manage(project.source); the person, their groups
    │  POST /api/branch-handover + key       (front → API)
branch      BranchHandover.prepare         member and groups made when the copy predates them
    │  ◄── code (single use, 60 s, held in the API's memory)
browser     <branch origin>/auth/branch-handover?code=…
branch      BranchHandover.exchange        a native cookie session, CSRF cookie included → "/"
```

On a branch, hosted or on a computer, the project's strategy is replaced by `branchHandoverAuth`,
which has no sign-in method: the handover is the only way in, and the sessions it makes are the
project's own, so CSRF, guards and attribution work unchanged. Its sessions last 4 hours at most:
production checks the grant only at the handover. Nothing else lets anyone in: the branch makes no
access token (`AuthRuntime`) and issues no share link (`shares/execution.ts`), and says why. Its
cookies are `Secure` when the branch's public origin is https, which its API, behind the front's
plain http, cannot see. The runtime makes the replacement, from its `hosted` part (its key and its
origin), and the server reads both from there: it registers the handover with the key, and admits
browsers from that origin only, whatever it was given, so a page on production's own origin never
acts in the branch.

`prepare` lets the person in as production has them: it activates them when the copy holds them
suspended, and gives them exactly production's groups. A code lives in one API process, so it dies
with a restart; production asks for another on the next click. A code is bound to its person, not
to the browser that opens it: someone holding the grant could sign another person's browser into
the branch as themselves. That is the usual login-CSRF limit of a one-time link, among people
production already trusts with every branch.

## The sandbox

In production the worker refuses `@sixb/sandboxes-local`, which runs a branch on its own host.
`@sixb/sandboxes-vercel` serves a port through its public domain (4 ports at most),
`@sixb/sandboxes-smolvm` on the host's loopback. The worker also refuses a provider that resumes
sandboxes but cannot delete one by name, and, with source `auth`, one whose commands get request
credentials only through a forwarder (`forwardsRequestCredentials`: smolvm), which `git clone`
does not use.

A branch runs with production's keys, so its network keeps it from making live side effects
outside the project's own services. It is restricted to where production's providers connect, as
each declares on its contract's optional `endpoints` (`Storage`, `LakeStorage`, `BlobStorage`,
`Broker`, `Queues`; read by `providerEndpointsOf`, `endpoints.ts`), the git host, the npm and yarn
registries, `https://extensions.duckdb.org` when the project's lake is DuckLake, the providers of
the project's models (each says where it calls when it is made: `registerModelOrigin`,
`models/origins.ts`), and what `SIXB_BRANCH_ALLOW` adds (a service production's values point at, a
model provider of the project's own). The provider refuses the rest: private ranges, link-local
and cloud metadata included. First-party wrappers carry `endpoints` through: a blob branch's
read-through storage, and a branch's namespaced broker and queues.

An endpoint, declared or allowed, is an `https://` origin or a TCP service as `host:port`; a URL of
another scheme is refused, not allowed as nothing. A TCP service is allowed by its addresses, as
`https://<address>:<port>`: sandbox providers read a target's host only, and a TCP service such as
PostgreSQL negotiates TLS after it connects, so no firewall that reads TLS names can match its host
name. The worker resolves them when it makes the sandbox and again each time it starts the
runtime, and gives a changed policy to the sandbox (`setNetwork`), so a failover's new address is
reached after the runtime's next start. A provider without `setNetwork` (smolvm) keeps the
addresses the sandbox was made with until the branch is opened anew. A provider's host that does
not resolve fails the branch, naming it; a `SIXB_BRANCH_ALLOW` host that does not resolve is left
out, with a warning. A provider that declares nothing is reached only through `SIXB_BRANCH_ALLOW`.

| Provider | Enforces | Notes |
|---|---|---|
| Vercel | Domains by TLS name, a TCP endpoint's addresses as `/32` | Production's database must accept connections from Vercel's addresses |
| smolvm | Hosts, resolved when the VM starts, every port of each | A real-VM test proves metadata and other private addresses unreachable |
| local | Nothing (`isolation: "none"`) | Development and tests only |
