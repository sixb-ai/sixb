# Hosted branches

A git branch of the project next to production, on production's data at one moment. A branch is
its data first: each of production's providers branches what it holds (`Branches<T>`,
`provider-branches.ts`), and production only says which branch, and when. Its code runs on that
data in one place at a time: in its sandbox once started, where its own `sixb dev` runs with
production's values behind a front that answers only production, or on a person's machine
(`sixb dev --branch`). Either way the runtime opens every provider on the branch before anything
uses them. Branch mode (`branch-mode/README.md`) holds the branch to its gates: production's data
is never changed by the framework on a branch.

```txt
sixb.branches.create(name)      branches row (wanted: stopped): its data is copied, nothing runs
sixb.branches.start(name)       wanted: running, its sandbox runs it once the data is copied
sixb.branches.attach(name)      a lease for a person's machine, once the data is copied
        │
sixb serve worker branches      reads the remote's heads (git ls-remote, every 10 s)
  │                             claims a row with work: a copy, a sandbox, a delete (lease, revision)
  ├─ every 20 s   renew the lease; past it unrenewed, let the branch go
  ├─ copy         as the creator, who may still manage the source: storage, lake, then blob
  │               storage each `branches.create(name)`, the last made dropped if one fails.
  │               Nothing more is wanted: the worker lets the branch go
  ├─ sandbox      once wanted running and pushed: resumed, or made anew under its name: Bun if
  │               missing, clone, install, each a worker command
  ├─ runtime      `sixb dev` in branch mode, with production's values: its front, its API, the
  │               project's app, on providers opened with `branches.open(name)`
  ├─ every 3 s    keep-alive, pull remoteCommit, refresh, status and use from the front
  ├─ attached     a machine's lease is live: the runtime stops, the sandbox and the pulls go on;
  │               the lease ends → the runtime starts on the last push
  └─ stop         unused 20 min, stopped, or drained → the sandbox stops, the data stays;
                  deleted, gone from the remote, or 14 days unused → sandbox (by name), the
                  providers' `branches.drop(name)` (blobs, lake, objects), row
```

| Where | What |
|---|---|
| `execution.ts` | `sixb.branches`: list, create, start, refresh, stop, delete, sign-in, attach. They only say what is wanted, over the row as read |
| `attachments.ts` | A machine's lease on a branch: its secret, its lifetime |
| `data.ts` | Production's side of a branch's data: which providers, in what order, the clean-up, and whether a copy is wanted |
| `hosting.ts` | What production lacks for branches: their data (`branchesUnavailable`), or a sandbox to run one (`branchSandboxUnavailable`) |
| `copy-slots.ts` | How many branches are created at once: two per project in each process, one per person |
| `runtime.ts` | The branch runtime: what its starter gives it besides `SIXB_BRANCH` (key, origins, when its data was taken), and its front's status |
| `source.ts` | `createSixb({ source })`, the checkout recipe and the install |
| `@sixb/branch-worker` | The worker: the read of the remote, the lease, the copy, the runtime |
| `storage/branches` | Each branch's row: what is wanted of it, and what its worker found |
| Each provider | What its `branches` does with what it holds: its own README (`@sixb/pg`, `@sixb/ducklake`, the blob storages) |
| CLI `dev-branch.ts` | The runtime's front |
| CLI `branch-runtime.ts` | A dev process of a branch: what it needs before it serves, and what it says of a connection it could not make |
| CLI `dev-on-branch.ts`, `branch-attachment.ts` | `sixb dev --branch`: the attach, the lease its supervisor holds, and production's values it hands its dev processes |

## What a copy holds

Creating a branch takes `can.manage(project.source)`, which trusts its holder with all of
production's data, so a copy is not narrowed to what they read: every object of every type,
marked properties included, every link, every member and group, every dataset and every uploaded
file. The grant is the boundary: a branch's code reads all of its copy, and runs with production's
values, the database login and storage keys included.

| Holds | How |
|---|---|
| Who took it | `copyBranchData` (worker) refuses a creator who is no longer an active member holding the grant |
| One branch, all or nothing | `createBranchData` creates objects, then the lake, then blobs: no object is ahead of the lake, and the branch's projections catch up on what the lake holds more. A provider that fails drops what the others made, so the next copy is never refused by a name they hold |
| Each provider branches what it holds | `unbranchedProvider` refuses a production whose storage, lake or blob storage has no `branches`, naming it: no branch is created, the worker never starts, and the Console says what to use |
| Nothing goes through the framework | No provider contract takes a URL, a token or a production endpoint. A branch's runtime opens the project's own providers, with production's values, on the branch |
| Who runs on it | Everyone signs in through production's handover, which checks the grant, on a hosted branch and on a computer alike; requests run under the project's own roles and markings |

## Lifecycle

| Event | What happens |
|---|---|
| Create | A row, with its namespace and key, `wanted: stopped`. The worker claims it and copies its data, then lets it go. It needs production's providers only: no repository, no sandbox. Creating one that exists changes nothing, except a copy that failed, which is asked for again |
| Copy fails | `copyError` says why, and nothing is copied again until someone asks: a create, a refresh, or `sixb dev --branch`. A failed copy never fails the sandbox: a started branch stays started, and its sandbox runs it once a new copy lands |
| Start | `wanted: running`, refused where production has no repository or sandbox for it (`branchSandboxUnavailable`). Once the data is copied and the remote has the branch, the worker opens its sandbox and starts the runtime. A branch the remote never had fails, and says so |
| Claim of a sandbox | Resumed, or made: its checkout runs as the worker's own commands, each bounded at 10 min and failing in its own words, Bun installed from npm first where the image has none or one older than 1.4.2, then first on the PATH. A last step marks the checkout done. A sandbox that fails fails the runtime (`state: failed`): the data stays |
| Push | The read of the remote writes the head to `remoteCommit`; the worker holding the branch resets its checkout to it, and the runtime's watcher reloads the code. A push that changes `package.json` or a lockfile stops the runtime, installs, then starts it. The data stays |
| Refresh | A new copy: the branch's data is dropped and created again, so what the branch wrote goes. A running sandbox restarts on it; a machine's lease is revoked |
| Stop, or 20 min unused | The sandbox's runtime stops; the branch's data stays, and a provider that persists sandboxes keeps its state. A machine running the branch goes on |
| Start again | The runtime starts again on the branch's data. A sandbox whose last session still runs (its worker died) is waited for, up to 12 min. One whose state is gone, or whose first checkout never finished, is deleted by name and made anew under the same name and port: the port is the sandbox's route, set when it was made, and the worker never changes it |
| Machine ended | A provider that ends a session at its limit (Vercel's plan maximum) stops the sandbox, with a `machine-ended` notice |
| Lease ends | Released, or a minute unrenewed: the worker writes the lease away over the row's revision (a late renewal is refused), and the sandbox's runtime, when wanted, starts on the last push. A sandbox that ended meanwhile stops then, with `machine-ended` |
| 14 days unused | No use (`lastSeenAt`) and no machine on its data: `settleStopped` writes it deleted, and it goes as a delete does |
| Delete, or its remote branch deleted | Sandbox, data and row go. A branch is deleted from the remote only once the remote had it (`remoteCommit` set). A saved sandbox is deleted by name (`SandboxFactory.destroy`), without a session or credentials. A delete that fails stays wanted, and the next claim tries again |
| Worker drained or stopped | Each branch it holds is put back as a stop puts it, at once: the next worker opens it |
| Nobody holds it, stopped | `settleStopped` writes it stopped through its revision, once per revision and worker, so a branch whose worker died reads as it is |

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
Before each step that drops or makes what the branch has (its data, each provider's part of a
copy, its sandbox), the hold checks the lease still holds for 15 s, renewing it first when it does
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
production's API attaches the person's machine, and the sandbox's runtime, when it runs, stops
until the machine lets go. The machine needs no sandbox, no repository and no push. Production
gives it the lease and when the data was branched, nothing else. These calls are the CLI's own
protocol, not a public API: the public docs leave them out.

```ts
await sixb.branches.create(name) // a branch that exists stays; a failed copy is asked for again
const answer = await sixb.branches.attach(name, { machine, takeOver? })
// { status: "waiting", branch, retryAfterMs } while production branches its data: ask again
// { status: "attached", attachment }: the lease ({ id, secret, expiresAt, renewEveryMs, copy })
await sixb.branches.renewAttachment(name, { id, secret }) // every 20 s
await sixb.branches.releaseAttachment(name, { id, secret })
```

Over HTTP: `POST /api/branches` with `{ name }`, `POST /api/branches/attach` with
`{ name, machine, takeOver? }`, then `POST /api/branches/attachments/renew` and `/release` with
`{ name, id, secret }`. Each takes `can.manage(project.source)`, from a session or a personal
access token.

```txt
create(name)                the branch and its copy, if it has none
attach(name, { machine })   202 { waiting, branch } until branched
    │  CAS on the row's revision: one lease ({ id, secret's hash, person, machine, expiresAt })
machine     renews every 20 s (re-checks the grant, hears the remote's head and whether the sandbox
            runs it); a minute unrenewed, the lease is over. Asked again within 10 s, production
            only checks it: no write
worker      sees the lease: stops the sandbox's runtime, keeps the sandbox and its pulls; once it
            ends, starts the runtime on the last push
```

| When | The branch |
|---|---|
| There is none | Attach refuses: create it first. `sixb dev --branch` does |
| Another machine holds it | Refuses with `branch.attached`, naming whose it is; `takeOver` ends theirs. The same person on the same machine takes it back without (a crashed `sixb dev` within its minute) |
| Its copy failed | Answers `waiting` with the branch's data `failed` and why: the machine stops. A poll never branches the data anew; the next `sixb dev --branch` asks for it, through create |
| Its sandbox failed, or has none | Nothing: the machine runs it all the same |
| The machine stops renewing | Goes back to its preview a minute later, on the last push, when its sandbox runs it |
| It is refreshed or deleted | The lease is revoked: its next renewal is refused (`branch.attachment_ended`) and the machine stops its dev process, at most 20 s later. The worker touches the branch's data only once the lease has expired or the machine released it |
| Its sandbox is stopped | The machine goes on: a stop is the sandbox's |
| The person loses `can.manage(project.source)` | The next renewal is refused |
| Someone opens its preview | 503, "This branch is running on Ada's computer.", and "It comes back here when they stop." when it was started. Signing in to a started branch is refused with `branch.attached` |

| Holds | How |
|---|---|
| One lease | Written over the revision attach read: two machines attaching at once get one lease, the other `branch.attached` |
| One runtime, by agreement | Nothing cuts a runtime off: it runs with production's values. The worker stops the sandbox's runtime at its next tick once a lease is live, a machine whose renewal is refused stops its dev process, and a revoked lease keeps the branch's data untouched until it expires or is released, so a machine still running never meets a new copy |
| Use | Each renewal counts as use: a lease that lapses after the idle time hands the branch back, never stops it |
| The secret | `sixb_attach_…`, given once; production keeps its SHA-256 and compares in constant time |

`sixb dev --branch` is that machine. Its supervisor, signed in as the developer, reads production's
values from the project's env source (`source.read("prod")`, with the developer's own sign-in to
it), then attaches, renews and releases (on exit, or the lease lapses within its minute), so a
reload of the code keeps the lease. It hands each dev process, in memory, production's values,
`SIXB_BRANCH`, `NODE_ENV=production` and when the data was branched, never the lease's secret, with
production's sign-in variables blanked (the developer's profile stays in their `sixb` config, which
code running as them can read).

The developer signs in as on a hosted branch: the supervisor plays production's part in the
handover ("Signing in" below). It mints the branch's key, hands it to the dev process, asks the
branch's API to prepare a code for the developer (`POST /api/branch-handover`), and opens the
one-time link. There is no other way in.

A dev process connects to production's database and storage itself: a connection it cannot make
names the host, and says reaching it is the developer's to set up (`unreachable`, CLI
`branch-runtime.ts`). A lake or files on production's local disk cannot be reached from a laptop.
A renewal refused stops the dev process and says why, naming who took the branch over.

The end is quiet. The dev process's output goes through the supervisor (`branch-output.ts`): an
error line asks production with a renewal sent after it (`confirm`, one a second at most), and what
the dev process wrote waits for the answer, 3 s at most. Ended, it is dropped with everything after
it, and only the supervisor's sentence is shown.

A push while the machine holds the branch reaches the sandbox's checkout only. Each renewal
answers where the remote stands (`remoteCommit`) and whether the sandbox runs the branch
(`sandboxRuns`): while it does, the supervisor says each new commit once, "Pushed abc1234 · the
preview runs it when you stop", and shows the paused preview. A branch no sandbox runs gets no
word of its sandbox at all.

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
key, and answers 404 for any other (the bare domain, nested labels), 503 while a machine runs the
branch, while it is not started, or while it starts.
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
| Dies with the branch's data | A refresh or a delete drops the branch's data, sessions included; `sixb use production` and `sixb logout` sign it out |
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
