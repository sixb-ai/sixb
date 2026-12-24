# Hosted branches

A git branch of the project next to production, on production's data at one moment. Its code runs
in several places at once: its preview, deployed (`sixb deploy --preview`) or in a sandbox, and
each person's computer (`sixb dev --branch`). Each runs on **a copy of its own**: each of
production's providers branches what it holds (`Branches<T>`, `provider-branches.ts`), and
production only says which copy, and when. A runtime opens every provider on its copy before
anything uses them. Branch mode (`branch-mode/README.md`) holds it to its gates: production's data
is never changed by the framework on a branch.

```txt
sixb.branches.create(name)        the branch's row, and its preview's copy: nothing runs
sixb.branches.start(name)         wanted: running, its sandbox runs it once its copy is made
sixb.branches.copies.create(name) the row, and your own copy
sixb.branches.copies.open(name)   your copy, once made, for a runtime on your machine
        │
sixb serve worker branches
  ├─ copies       a `branch.copy` job each: storage, lake, then blob storage each
  │               `branches.create(copy)`, or `drop(copy)`. As whoever asked, who may still manage
  │               the source
  ├─ remote       its heads (git ls-remote, every 10 s)
  ├─ claims       a started branch whose copy is made and which the remote has (lease, revision)
  │    ├─ every 20 s   renew the lease; past it unrenewed, let the branch go
  │    ├─ sandbox      resumed, or made anew under its name: Bun if missing, clone, install, each a
  │    │               worker command
  │    ├─ runtime      `sixb dev` in branch mode, with production's values, on the preview's copy
  │    ├─ every 3 s    keep-alive, pull remoteCommit, status and use from the front
  │    └─ stop         unused 20 min, stopped, refreshed or drained → the sandbox stops, the data stays
  └─ every min    copies unused (a person's 7 days, an agent's 2), or of someone who may no longer
                  manage the source, are dropped; a branch unused 14 days is deleted
```

| Where | What |
|---|---|
| `execution.ts` | `sixb.branches`: list, and create, start, refresh, stop, delete and sign into a preview. They only say what is wanted, over the row as read |
| `copy-execution.ts` | `sixb.branches.copies`: create, open, keep open, close and delete a person's or a conversation's copy |
| `previews.ts` | `sixb.branches.previews`: what `sixb deploy --preview` asks: create, open, deployed, close |
| `copies.ts` | A copy's row: its name, the runtime on it, what is left to do for it, its job |
| `rows.ts` | How both write rows a worker writes too: over the revision read, with the job in the same transaction |
| `people.ts` | Who may, who asks, and whose copy a caller works on |
| `data.ts` | Production's side of a copy's data: which providers, in what order, and the clean-up |
| `hosting.ts` | What production lacks for branches: their data (`branchesUnavailable`), or a sandbox to run one (`branchSandboxUnavailable`) |
| `copy-slots.ts` | How many copies are made at once: two per project in each process, one per person, their agents' included |
| `runtime.ts` | The branch runtime: what its starter gives it besides its branch and its copy (key, origins, when its data was taken), and its front's status |
| `source.ts` | `createSixb({ source })`, the checkout recipe and the install |
| `@sixb/branch-worker` | The worker: the copies, the read of the remote, the lease, the preview's runtime |
| `storage/branches` | A row per branch and per copy: what is wanted of it, and what its worker found |
| Each provider | What its `branches` does with what it holds: its own README (`@sixb/pg`, `@sixb/ducklake`, the blob storages) |
| CLI `dev-branch.ts` | The runtime's front |
| CLI `branch-runtime.ts` | A dev process of a branch: what it needs before it serves, and what it says of a connection it could not make |
| CLI `dev-on-branch.ts`, `branch-copy.ts` | `sixb dev --branch`: the copy its supervisor opens and keeps open, and what it hands its dev processes |

## Copies

A copy is one runtime's. Its row (`hosted_branch_copies`) names its branch, its holder and what is
wanted; production's providers hold it under its own name, `<branch>@<8 hex>`.

| Holder | Made by | Dropped |
|---|---|---|
| `preview` | `branches.create`, `start`, `refresh`, and `previews.create`, which `sixb deploy --preview` calls | With its branch, or by `previews.close` (`sixb deploy --destroy-preview`) |
| `person` | Their `copies.create`, which `sixb dev --branch` calls | Unused for 7 days, once they may no longer manage the source, by anyone who manages branches, or with its branch |
| `agent`, one conversation | Its agent's `copies.create`. No agent runs a branch yet: its sandbox has none of production's values, and its token ends with the turn | As a person's, after 2 days |

```ts
await sixb.branches.copies.create(branch, { refresh? }) // yours: one you have stays as it is
const answer = await sixb.branches.copies.open(branch, { machine })
// { status: "waiting", copy, retryAfterMs } while production makes it: ask again
// { status: "open", opened: { copy, takenAt, runtime, keepOpenEveryMs, person } }
await sixb.branches.copies.keepOpen({ copy, runtime }) // every 20 s
await sixb.branches.copies.close({ copy, runtime })
```

These calls, `POST /api/branches/copies` and its `/open`, `/keep-open` and `/close`, are the CLI's
own protocol: the public docs leave them out. Each takes `can.manage(project.source)`, except
`close`.

| When | What happens |
|---|---|
| Production makes it | `open` answers `waiting`. A poll never asks for a copy: one that failed stays failed, with why, until its next `create` |
| Its person runs it on another machine | `open` refuses with `branch.copy_open`, naming the machine. The same machine opens it again: a `sixb dev` that crashed there is gone |
| Its runtime says nothing for a minute | It counts as gone, and the copy is free. One that comes back goes on, unless the copy moved on meanwhile |
| It is refreshed or deleted while a runtime is on it | A person's own refresh is refused until they stop it. Any other ends the runtime, whose next word gets `branch.copy_closed`: the worker leaves the data alone until the runtime closed it or went silent, so none ever meets a new copy |
| Its person loses the grant | The next word is refused, and the worker drops the copy within a minute |

One runtime at a time is an agreement: nothing cuts one off a copy that stays as it is.

A `branch.copy` job makes or drops a copy, as its row says when the job runs. A row's write and its
job are one transaction, and one job per copy keeps two workers off it. The worker writes an attempt
to the row and reads it back before each step: a copy asked for again meanwhile, or a worker back
from a pause, stops the old attempt before its next step. A copy that fails is dropped, says why and
waits for someone to ask; a drop that fails is tried again every 2 minutes.

## What a copy holds

Asking for a copy takes `can.manage(project.source)`, which trusts its holder with all of
production's data, so a copy is not narrowed to what they read: every object of every type,
marked properties included, every link, every member and group, every dataset and every uploaded
file. The grant is the boundary: a branch's code reads all of its copy.

| Holds | How |
|---|---|
| Who took it | The worker refuses whoever asked once they are no longer an active member holding the grant |
| All or nothing | `createBranchData` creates objects, then the lake, then blobs: no object is ahead of the lake, and the branch's projections catch up on what the lake holds more. Once one fails, the worker drops what the others made: a failed copy holds no room in production's storage, and its attempt goes on until it is gone |
| Each provider branches what it holds | `unbranchedProvider` refuses a production whose storage, lake or blob storage has no `branches`, naming it: no branch is created, the worker never starts, and the Console says what to use |
| A login that reaches that copy only | The storage makes it with the copy (`Branches.create` returns a `BranchLogin`), the lake gives it its catalog, and the copy's row keeps it. `open` gives it to the runtime, no list or view shows it. A refresh makes another, so the runtime before it is cut off; so does a delete |
| Nothing else goes through the framework | Production answers an `open` with the login, never with an address, a storage key or a variable: a branch reads production's values where the project keeps them (`docs/deployment/branches.md`) |
| Who runs on it | Everyone signs in through production's handover, which checks the grant, on a hosted branch and on a computer alike; requests run under the project's own roles and markings |

## Lifecycle of a preview

| Event | What happens |
|---|---|
| Create | The branch's row, with its namespace and key, `wanted: stopped`, and its preview's copy. It needs production's providers only: no repository, no sandbox. Creating one that exists changes nothing, except a copy that failed, which is asked for again |
| Start | `wanted: running`, refused where production has no repository or sandbox for it (`branchSandboxUnavailable`). Once its copy is made and the remote has the branch, the worker opens its sandbox and starts the runtime. A branch the remote never had fails, and says so. One whose copy failed stays started, and runs once a new copy lands |
| Claim of a sandbox | Resumed, or made: its checkout runs as the worker's own commands, each bounded at 10 min and failing in its own words, Bun installed from npm first where the image has none or one older than 1.4.2, then first on the PATH. A last step marks the checkout done. A sandbox that fails fails the runtime (`state: failed`): the data stays |
| Push | The read of the remote writes the head to `remoteCommit`; the worker holding the branch resets its checkout to it, and the runtime's watcher reloads the code. A push that changes `package.json` or a lockfile stops the runtime, installs, then starts it. The data stays |
| Refresh | The worker stops its runtime, drops the copy's data and makes it again, so what the preview wrote goes. A started preview then runs on it |
| Stop, or 20 min unused | The runtime stops; the preview's data stays, and a provider that persists sandboxes keeps its state |
| Start again | The runtime starts again on the preview's data. A sandbox whose last session still runs (its worker died) is waited for, up to 12 min. One whose state is gone, or whose first checkout never finished, is deleted by name and made anew under the same name and port: the port is the sandbox's route, set when it was made, and the worker never changes it |
| Machine ended | A provider that ends a session at its limit (Vercel's plan maximum) stops the sandbox, with a `machine-ended` notice |
| 14 days unused | Neither its preview (`lastSeenAt`) nor any of its copies was used: `settleStopped` writes it deleted. A branch left without copies goes at once |
| Delete, or its remote branch deleted | Its sandbox, everyone's copies, then its row go. A branch is deleted from the remote only once the remote had it (`remoteCommit` set). A saved sandbox is deleted by name (`SandboxFactory.destroy`), without a session or credentials. A delete that fails stays wanted, and is tried again |
| Worker drained or stopped | Each branch it holds is put back as a stop puts it, at once: the next worker opens it |
| Nobody holds it, stopped | `settleStopped` writes it stopped through its revision, once per revision and worker, so a branch whose worker died reads as it is |

A merge ends nothing by itself: a branch reset to the default branch looks the same, and would
lose its data. A branch ends when its remote branch is deleted, as a merged one usually is.

Use is what the runtime's front forwards: production's status reads don't count. A copy counts as
used from when it is made, however long that took.

## The lease

A worker holds a started branch for 60 s at a time and renews it every 20 s, apart from its work: a
clone or an install outlasting the lease never lets another worker take the branch. A
worker that cannot renew in time lets the branch go: it stops the runtime and the sandbox, as
another worker may hold the branch by then. A worker that begins stopping claims nothing more.
Before each step that drops or makes its sandbox, the hold checks the lease still holds for 15 s, renewing it first when it does
not: a worker back from a pause finds another worker's name on the row, and touches nothing more.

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
`SIXB_BRANCH`, `SIXB_BRANCH_COPY`, the copy's login, `NODE_ENV=production`, the front's key and port
(`SIXB_BRANCH_KEY`, `SIXB_BRANCH_PORT`), plus:

| Variable | Read by |
|---|---|
| `SIXB_BRANCH_PUBLIC_ORIGIN` | The project's app, which sends its API requests to the front |
| `SIXB_BRANCH_PRODUCTION_ORIGIN` | The runtime (`hosted.productionOrigin`), for the bar on every page: production's app, from the worker's `SIXB_PUBLIC_ORIGIN` |
| `SIXB_BRANCH_COPIED_AT` | The runtime, which says how old its data is |

`createSixb()` reads `SIXB_BRANCH_COPY` and opens the project's storage, lake and blob storage on
the copy, with its login, before anything sees them (`branch-mode/README.md`). The worker refuses a sandbox recipe that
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

## On a person's computer

`sixb dev --branch` runs local code on the developer's own copy: it needs no sandbox, no repository
and no push, and the branch's preview goes on beside it. Its supervisor, signed in as the
developer, reads production's values from the project's source (CLI `branch-values.ts`, with the
developer's own sign-in to it), opens the copy, keeps it open across every reload
of the code and closes it on exit. It hands each dev process, in memory, those values, branch mode's
variables with the copy's login, `NODE_ENV=production` and when the data was taken. A variable
production has no value for is left out, and neither the dev process nor what it starts
loads the project's `.env` files (`BUN_OPTIONS=--no-env-file`): the code reads what a deployed
preview reads. Production's sign-in variables are left out too (the developer's profile stays in
their `sixb` config, which code running as them can read).

The developer signs in as on a preview: the supervisor plays production's part in the handover
("Signing in" below). It mints the runtime's key, hands it to the dev process, asks the branch's API
to prepare a code for the developer (`POST /api/branch-handover`), and opens the one-time link.
There is no other way in.

A dev process connects to production's database and storage itself: a connection it cannot make
names the host, and says reaching it is the developer's to set up (`unreachable`, CLI
`branch-runtime.ts`). A lake or files on production's local disk cannot be reached from a laptop.

Only production's refusal ends a run: words it does not answer are said again, however long that
takes. The end is quiet. The dev process's output goes through the supervisor (`branch-output.ts`):
an error line asks production with a word sent after it (`confirm`, one a second at most), and what
the dev process wrote waits for the answer, 3 s at most. Ended, it is dropped with everything after
it, and only the supervisor's sentence is shown.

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
key, and answers 404 for any other (the bare domain, nested labels), 503 while it is not started or while it
starts.
It finds the branch by namespace (`getByNamespace`, indexed), trusting a row for 2 s, and bounds
what branch code holds: 64 requests and sockets for all branches, 30 s to start answering, 5 min
for a response, an hour for a socket.

```txt
production  sixb.branches.signIn(name)     can.manage(project.source); the person, their groups
    │  POST /api/branch-handover + key       (front → API)
branch      BranchHandover.prepare         member and groups made when the copy predates them
    │  ◄── code (single use, 60 s, held in the API's memory)
browser     GET <branch origin>/auth/branch-handover?code=…
branch      a page that takes the code out of the address and POSTs it; spends nothing
browser     POST /auth/branch-handover   code (form)
branch      BranchHandover.exchange        a native cookie session, CSRF cookie included → "/"
```

The link's GET spends nothing, because a browser may send it twice: Chrome's navigation preload
for the app's service worker sends a reserved navigation alongside the worker's own fetch, and a
link reopened from history comes back too. Only the form's POST trades the code.

A program signs in the same way, without a browser: `sixb.branches.signInCli(name)` (`POST
/api/branches/cli-sign-in`, a session or a personal access token) returns the code and the
branch's origin, and the program trades the code there, `POST /api/branch-handover/token` with
`{ code, clientName }`, for a branch CLI token (`exchangeForToken`).

On a branch, hosted or on a computer, the project's strategy is replaced by `branchHandoverAuth`,
which has no sign-in method: the handover is the only way in, and the sessions it makes are the
project's own, so CSRF, guards and attribution work unchanged. Its sessions last 4 hours at most:
production checks the grant only at the handover. Nothing else lets anyone in: the branch makes no
access token (`AuthRuntime`) and issues no share link (`shares/execution.ts`), and says why; the
branch CLI token below is a session the handover starts, not an access token. Its cookies are
`Secure` when the branch's public origin is https, which its API, behind the front's plain http,
cannot see. The runtime makes the replacement, from its `hosted` part (its key and its origin), and
the server reads both from there: it registers the handover with the key, and admits browsers from
that origin only, whatever it was given, so a page on production's own origin never acts in the
branch.

### The branch CLI token

What `sixb use` sends its requests with: a bearer session of the branch's
(`AuthRuntime.startBranchBearerSession`), for the person the code was made for, in the groups the
handover gave them. The API takes it as that person's session: every guard and grant as for a
browser, and no CSRF token, which only an ambient cookie needs.

The branch holds a person's groups once, read by every session of theirs there, so a handover
always gives all of their groups in production. A personal access token acting in fewer is
refused (`signingIn`): signed in, it would narrow the browser's session on the branch, and the
next Console sign-in would widen the CLI's past the token.

| It | How |
|---|---|
| Lasts 4 hours at most | As long as a branch's session may (`BRANCH_SESSION_MAX_MS`), idle or not; nothing renews it |
| Has no refresh | Its refresh token's secret is never kept: the CLI asks production for the next code, which checks the grant again |
| Is the only token a branch makes | Personal and service-account tokens and share links stay refused, the token's holder included |
| Is kept as a hash | In the branch's sessions table, named `sixb use on <machine>` in the person's sessions |
| Dies with the copy it was made on | A refresh or a delete drops the copy, sessions included; `sixb use production` and `sixb logout` sign it out |
| Reaches the branch alone | Production forwards it on the preview host without reading it. Production's own sign-in never goes to the branch: the CLI asks production for the code with it, and nothing else |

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
