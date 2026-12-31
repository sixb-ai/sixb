# Branches next to production

A git branch of the project next to production, on production's data at one moment. Its code runs in
several places at once: its deployed preview (`sixb deploy --preview`), and each person's computer
(`sixb dev --branch`). Each runs on **a copy of its own**: each of production's providers branches
what it holds (`Branches<T>`, `provider-branches.ts`), and production only says which copy, and
when. A runtime opens every provider on its copy before anything uses them. Branch mode
(`branch-mode/README.md`) holds it to its gates: production's data is never changed by the
framework on a branch.

Production runs no branch code. It keeps the copies, says who may open one, and signs people into
previews.

```txt
sixb deploy --preview              sixb dev --branch
  sixb.branches.previews.create      sixb.branches.copies.create     the branch's row, if new, and
        │                                  │                         the copy's, with its job
        ▼                                  ▼
sixb serve worker
  ├─ copies       a `branch.copy` job each: storage, lake, then blob storage each
  │               `branches.create(copy)`, or `drop(copy)`
  └─ every min    copies unused, or of someone who may no longer manage the source, are dropped;
                  then the remote's heads (git ls-remote): each branch's `remoteCommit`, and the
                  copies of a branch deleted there
        │                                  │
        ▼                                  ▼
  previews.open                      copies.open                     how to open the copy
  previews.deployed                  copies.keepOpen, close          who runs on it
```

| Where | What |
|---|---|
| `execution.ts` | `sixb.branches`: list, delete, and sign into a preview |
| `previews.ts` | `sixb.branches.previews`: what `sixb deploy --preview` asks: create, open, deployed, close |
| `copy-execution.ts` | `sixb.branches.copies`: create, open, keep open, close and delete a person's or a conversation's copy |
| `copies.ts` | A copy's row: its name, the runtime on it, what is left to do for it, its job |
| `rows.ts` | How all of them write rows a worker writes too: over the revision read, with the job in the same transaction |
| `people.ts` | Who may, who asks, and whose copy a caller works on |
| `data.ts` | Production's side of a copy's data: which providers, in what order, and the clean-up |
| `hosting.ts` | What production lacks to branch its data (`branchesUnavailable`) |
| `copy-slots.ts` | One copy made at a time per person in each process, their agents' included |
| `runtime.ts` | What a branch's runtime is told besides its branch and its copy: its key, its origins, when its data was taken |
| `handover.ts`, `preview.ts` | Signing in, and the origin a preview is served on |
| `source.ts` | `createSixb({ source })`: the repository, and the `auth` that reads a private one |
| `@sixb/branch-worker` | The worker: the copies, and the look at the branches every minute |
| `storage/branches` | A row per branch, and per copy: what is wanted of it, and what its worker found |
| Each provider | What its `branches` does with what it holds: its own README (`@sixb/pg`, `@sixb/ducklake`, the blob storages) |
| `sixb`: `commands/deploy-preview.ts` | A preview's deploy, from the copy to the release that answers |
| `sixb`: `lib/dev-on-branch.ts`, `lib/branch-copy.ts` | `sixb dev --branch`: the copy its supervisor opens and keeps open, and what it hands its dev processes |

A branch has nothing of its own to start or stop: it exists while it has a copy. Its row keeps what
its copies share: the namespace its preview is served under, the key production signs people in with,
what is deployed, and the remote's last commit. The last copy's drop deletes it.

## Copies

A copy is one runtime's. Its row (`hosted_branch_copies`) names its branch, its holder and what is
wanted; production's providers hold it under its own name, `<branch>@<8 hex>`.

| Holder | Made by | Dropped |
|---|---|---|
| `preview` | `previews.create`, which `sixb deploy --preview` calls | By `previews.close` (`sixb deploy --destroy-preview`), with its branch, or unused for 7 days while nothing is deployed: a deploy that never finished |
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
own protocol, as those of `/api/branches/previews` are: the public docs leave them out. Each takes
`can.manage(project.source)`, except `close`.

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
| Each provider branches what it holds | `unbranchedProvider` refuses a production whose storage, lake or blob storage has no `branches`, naming it: no copy is asked for, the worker never starts, and the Console says what to use |
| A login that reaches that copy only | The storage makes it with the copy (`Branches.create` returns a `BranchLogin`), the lake gives it its catalog, and the copy's row keeps it. `open` gives it to the runtime, no list or view shows it. A refresh makes another, so the runtime before it is cut off; so does a delete |
| Nothing else goes through the framework | Production answers an `open` with the login, never with an address, a storage key or a variable: a branch reads production's values where the project keeps them (`docs/deployment/branches.md`) |
| Who runs on it | Everyone signs in through production's handover, which checks the grant, on a preview and on a computer alike; requests run under the project's own roles and markings |

## A deployed preview

`sixb deploy --preview` builds the branch where it runs, as a deploy of production does, and runs it
until `--destroy-preview`. Production ships nothing and starts nothing: it answers four questions, to
whoever may manage the source, the service account of the project's CI included.

| `sixb.branches.previews` | What it does |
|---|---|
| `create(name)` | Asks for the preview's copy. One it has stays, except one that failed, which is asked for again |
| `open(name)` | `waiting` while the copy is made, then what the preview runs with: the copy, its login, the branch's key and its URL, `https://<namespace>.<previews.domain>` |
| `deployed(name, { commit })` | Records what is served, once the release answers. People are signed into it from then on. Refused when the copy went meanwhile |
| `close(name)` | Drops the copy, once the preview is off its server |

A preview runs with `NODE_ENV=production`, production's values, branch mode's
variables (`branch-mode/README.md`), and:

| Variable | Read by |
|---|---|
| `SIXB_BRANCH_KEY` | The handover ("Signing in" below) |
| `SIXB_BRANCH_PUBLIC_ORIGIN` | The API, which answers browsers on that origin only, and the app |
| `SIXB_BRANCH_PRODUCTION_ORIGIN` | The bar on every page: production's app |
| `SIXB_BRANCH_COPIED_AT` | The same bar: how old the data is |

A push changes nothing by itself: the worker's read of the remote writes the head to `remoteCommit`,
and the Console says when `deployment.commit` is another. A merge ends nothing either: a branch reset
to the default branch looks the same, and would lose its data. A branch ends when its remote branch
is deleted, as a merged one usually is, once the remote had it (`remoteCommit` set). It has to be the
same remote (`remoteUrl`): a project that moves to another repository keeps its branches.

The remote is read with `source.auth`, for the project: no person asks for it, so an auth that acts as
one (`githubOAuth`) has nobody to act as. It is never the `auth` of a sandbox's source, which is what
agents may reach. A read that fails is said once in the worker's output, and ends no branch.

## On a person's computer

`sixb dev --branch` runs local code on the developer's own copy: it needs no repository and no push,
and the branch's preview goes on beside it. Its supervisor, signed in as the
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
takes. Ended, the supervisor stops the dev process and says why.

## Signing in

A preview has an origin of its own, never production's, on a site that isn't production's either:
`<namespace>.<previews.domain>`, which production's own deploy tells it (`SIXB_PREVIEW_DOMAIN`).
`preview.ts` holds the rule. Same-site pages get each other's `SameSite` cookies and can set each
other's cookies on the shared domain, so a branch page on production's site could act as its
viewer: the host refuses a preview domain on its `cookieDomain`'s site, and the server one on its
API's or its app's, by the Public Suffix List (`tldts`, private suffixes included, as browsers).
Previews under one domain do share a site with each other; a domain on the list's private part, as
`vercel.app` is, keeps them apart too.

```txt
production  sixb.branches.signIn(name)     can.manage(project.source); the person, their groups
    │  POST /api/branch-handover + key       to the preview's own origin, never past a redirect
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

On a branch, deployed or on a computer, the project's strategy is replaced by `branchHandoverAuth`,
which has no sign-in method: the handover is the only way in, and the sessions it makes are the
project's own, so CSRF, guards and attribution work unchanged. Its sessions last 4 hours at most:
production checks the grant only at the handover. Nothing else lets anyone in: the branch makes no
access token (`AuthRuntime`) and issues no share link (`shares/execution.ts`), and says why; the
branch CLI token below is a session the handover starts, not an access token. Its cookies are
`Secure` when the branch's public origin is https, which its API, behind a reverse proxy's plain
http, cannot see. The runtime makes the replacement, from what it was started with (its key and its
origin, `runtime.ts`), and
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
| Reaches the branch alone | The CLI sends it to the preview's origin, which isn't production's. Production's own sign-in never goes to the branch: the CLI asks production for the code with it, and nothing else |

`prepare` lets the person in as production has them: it activates them when the copy holds them
suspended, and gives them exactly production's groups. A code lives in one API process, so it dies
with a restart; production asks for another on the next click. A code is bound to its person, not
to the browser that opens it: someone holding the grant could sign another person's browser into
the branch as themselves. That is the usual login-CSRF limit of a one-time link, among people
production already trusts with every branch.
