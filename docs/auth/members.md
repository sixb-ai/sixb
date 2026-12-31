# Members & service accounts

Members are people who sign in to your app. Service accounts give scripts and external systems their own identity and permissions.

Both receive access through [groups and roles](authorization.md).

## Manage members

A membership policy controls who can invite users, edit their profiles, assign groups, suspend accounts, and manage service accounts. Export it from `security/policies/`.

This policy lets finance administrators manage the finance team:

```ts
// security/policies/finance-members.ts
import { defineMembershipPolicy } from "@sixb/core"
import { financeAdmins } from "../groups/finance-admins"
import { financeTeam } from "../groups/finance-team"

export const financeMembers = defineMembershipPolicy("finance-members", {
  grantedTo: [financeAdmins],
  scope: [financeTeam],
  can: ["invite", "editProfiles", "assignGroups", "suspend", "serviceAccounts"],
})
```

| Option | Purpose |
| --- | --- |
| `grantedTo` | Groups allowed to administer members. |
| `scope` | Groups those administrators may manage. |
| `can` | Allowed operations: `invite`, `editProfiles`, `assignGroups`, `suspend`, and `serviceAccounts`. `editProfiles` permits filling in [user attributes](#add-what-your-project-knows), and correcting a name until the person signs in. Suspension also permits reactivation. `serviceAccounts` permits creating service accounts in scope, disabling them, and managing their tokens. |

Open **Settings › Members** in your [app](../apps/overview.md#settings) to invite users and manage membership. Invitations require email delivery in your [authentication strategy](authentication.md#configure-sign-in).

Administrators can manage an existing user only when all of that user's current groups are in scope, and, until they sign in, the groups of their latest invitation. Group changes also require the new groups to be in scope. A user cannot suspend themselves or remove their own groups.

Suspending a user ends their sessions, refuses their [access tokens](#service-accounts-and-tokens) while they are suspended, and revokes the [connections they made with their own accounts](../connectors/authentication.md#let-people-connect-their-own-accounts). What a `merge` or `append` sync already read from those connections stays, visible to whoever your grants allow; see [syncs](../syncs/overview.md#sync-connected-accounts). A reactivated user's access tokens work again; they sign in again for a session and connect their accounts again. Role grants do not give member-management permissions; membership policies do.

### Name someone before they sign in

Add a member from your code, and use them right away: assign them work, make them someone's manager, or list them in a picker.

```ts
const ava = await sixb.users.add({ email: "ava@acme.com", displayName: "Ava Stone" })
// { id: "usr_8f2…", status: "pending", … }

await sixb.objects(Task).upsert({
  properties: { id: "task-1", assignee: userRef(ava.id) },
})
```

Inviting someone adds them too. Either way they stay `pending` until their first sign-in, which keeps the same member and the same ID, so everything that names them stays right.

- **Adding someone gives no access.** They still need an invitation, or an identity provider that [lets them in](https://github.com/sixb-ai/sixb/tree/main/auth/oidc#groups-from-your-identity-provider).
- **They are recognized by email.** Add them with the address they will sign in with: signing in with another one creates a second member. Until they sign in, correct it with `sixb.users.update(user, { email })` or in **Settings › Members**, which revokes the invitation sent to the old address. In Settings, this takes `editProfiles` over every group, because whoever holds the address becomes that member.
- **Adding someone twice is harmless.** The email of a member returns that member, unchanged.

Only trusted code, such as actions, workflows, and schedules, may call `add` and `update`. Adding someone publishes no event: [`user.joined`](#react-to-member-changes) tells of their first sign-in.

### Add what your project knows

Declare a user attribute for each simple fact you need about a member, in `createSixb`:

```ts
// sixb.config.ts
import { createSixb, ref, stringEnum } from "@sixb/core"

export const sixb = createSixb({
  // …id, storage and the rest
  users: {
    attributes: {
      jobTitle: "string",
      manager: ref.user(),
      office: { schema: stringEnum(["Lyon", "Paris"]), label: "Main office" },
    },
  },
})
```

`label` is what **Settings › Members** calls it, and `description` explains it there. Without a label, it shows the ID.

Every profile then carries them, typed:

```ts
const owner = await sixb.users.get(task.properties.assignee)
owner?.attributes.jobTitle // string | undefined
owner?.attributes.manager // { type: "user", id } | undefined

await sixb.users.update(userRef("usr_1"), {
  attributes: { jobTitle: "Lead estimator", office: null }, // null clears one
})
```

| To fill them in | How |
| --- | --- |
| By hand | **Settings › Members**, with the `editProfiles` operation. |
| From your code | `sixb.users.add` and `sixb.users.update`. |
| From your identity provider | [`oidc({ attributes })`](https://github.com/sixb-ai/sixb/tree/main/auth/oidc#user-attributes-from-your-identity-provider), at each sign-in. Nobody else can then change them. |

An attribute is a `string`, `integer`, `double`, `boolean`, enum, or `ref.user()`. Use an [object type](../ontology/overview.md) for anything with links, actions, or history, and for people who will never sign in, such as customers.

`sixb dev` and `sixb typegen` generate their types. Set `users` in `sixb.config.ts` itself: `sixb typegen` looks for it there, and loads the config only when it finds it. It then needs the environment variables the config requires, in CI too.

An attribute you remove from the code is no longer returned. Neither is a value that no longer fits its type, until you set it again.

### When someone leaves

Signing in through an identity provider stops a person who left from signing in again, but Sixb hears of it only when you tell it. Three ways:

| Who | How |
| --- | --- |
| An administrator | **Settings › Members** › Suspend. Use it when access must end now. |
| Your identity provider's directory | The orchestrator checks it every hour and suspends whoever it reports disabled, deleted, or unassigned. For Microsoft Entra, add [`entraDirectory()`](https://github.com/sixb-ai/sixb/tree/main/auth/oidc#when-someone-leaves) to your OIDC strategy. |
| Your code | `sixb.users.suspend(userRef(id))` in an action, workflow, or schedule, for a source Sixb doesn't read, such as your HR system. |

The directory lifts only the suspensions it made: a person it suspended is reactivated when it reports them active again, and one an administrator or your code suspended stays suspended. Suspending or reactivating someone takes two reads of the directory a minute apart that agree, so a change the provider is still spreading, or a role swapped by removing the old one first, suspends no one by mistake. Reactivating someone the directory still reports gone lasts only until its next check, which suspends them again. A check that would suspend more than a quarter of the members at once, and more than two, suspends no one and reports a failure to [`onError`](../logging/overview.md#report-failures), since that looks like a misconfigured directory rather than a wave of departures.

`sixb.users.suspend(user)` and `sixb.users.reactivate(user)` take a user reference or `{ email }` and return the member's profile. Only trusted code may call them: no grant lets a person, or the agent acting for one, suspend a member. Suspending a member the directory suspended keeps them suspended, and the directory no longer lifts it.

## Read the member directory

The member directory lists the project's members with their name, email, avatar, status, and [attributes](#add-what-your-project-knows). Use it to show who a [user reference](../ontology/properties.md#reference-a-user) points at, or to let someone pick a colleague.

Reading it requires `can.view(project.users)`, which also shows who is in each group. `every.object()`
and other grants do not include it.

```ts
// security/roles/team.ts
import { can, defineRole, project } from "@sixb/core"
import { team } from "../groups/team"

export const teamRole = defineRole("team", {
  grantedTo: [team],
  grants: [can.view(project.users)],
})
```

In server code, `sixb.users` reads the directory:

```ts
import { userRef } from "@sixb/core"
import { support } from "./security/groups/support"

const { users } = await sixb.users.list({ search: "ava" })
const { users: agents } = await sixb.users.list({ group: support })
const assignee = await sixb.users.get(userRef("usr_1"))
const ava = await sixb.users.get({ email: "ava@acme.com" })
```

| Method | Returns |
| --- | --- |
| `list({ status, search, group, limit, offset })` | `{ users, hasMore, total }`, oldest member first. `status` is `"pending"`, `"active"`, `"suspended"`, or `"all"`. Without it, everyone but suspended members. `search` matches part of a name or email, ignoring case, and has at most 200 characters. `group` keeps the members of one group: its definition, its ID, or the value of a [`ref.group()`](../ontology/properties.md#reference-a-group) property. `limit` is 1 to 200, 50 by default. |
| `listGroups()` | `{ id, label?, description? }` for each group your project defines. |
| `get(userRef(id))` | `{ id, email, displayName?, avatarUrl?, status, attributes }`, or `null` when no member has this id. |
| `get({ email })` | The member with exactly this email, ignoring case, suspended or not, or `null`. Use `list({ search })` to match part of an address. |
| `add({ email, displayName, attributes })` | The new member, [`pending`](#name-someone-before-they-sign-in), or the one who has this email. |
| `update(user, { attributes, displayName, email })` | The member, changed. Another name or email only until they sign in. |

Over HTTP, `GET /api/users?search=ava&status=all` takes the same options as query parameters, and `GET /api/users/:userId` returns one member or `404`. `GET /api/users?email=ava@acme.com` looks a member up by email and returns a page of at most one; it takes no other option. `GET /api/groups` returns the project's groups. All of them accept [access tokens](#service-accounts-and-tokens). In React, use [`useUsers`](../client/overview.md#list-members). From a terminal or the agent's sandbox, use `sixb users list`, `sixb users search <text>`, `sixb users get <user-id|email>`, and `sixb users groups`.

An object query can include the profiles of the members a property names, with [`expand(Task.p.assignee)`](../objects/querying.md#include-the-members-a-property-names). It reads the same directory and needs the same grant.

Trusted code, such as workflows and actions, can always read the directory. An action or a workflow can therefore return directory data to a caller who lacks the grant, so return only what that caller should see. The agent and its tools read it with the permissions they run with: in a conversation, those of the person who asked. Shared links never read it.

## React to member changes

Sixb publishes an event when membership changes. Use them to onboard new members, sync a directory, or audit changes:

| Event | When | Payload |
| --- | --- | --- |
| `user.joined` | A person signs in for the first time, whether they were added before or not. | `user`, `invitationId` when they accepted an invitation |
| `user.invited` | An invitation is created, and sent when your sign-in method sends invitations. Inviting the same person again publishes it again. | `invitationId`, `email`, `expiresAt`, `requestedBy` |
| `user.suspended`, `user.reactivated` | A member's status changes. | `user`, and `requestedBy` when an administrator changed it. Without `requestedBy`, the identity provider's directory or your code did. |
| `user.profile.updated` | The member's name, picture, or attributes change, or a pending member's email. | `user`, `changes`, and `requestedBy` when the member or an administrator edited it. Without `requestedBy`, their identity provider or your code did. |

`user` is the member's profile, as [`sixb.users.get`](#read-the-member-directory) returns it. `changes` holds only the fields that changed, each with its operation (`created`, `updated` or `cleared`) and values; attributes are under `changes.attributes`. Saving the values a member already has, such as the same name, publishes nothing.

Select them with `events.users()` in a schedule, and start a workflow from it:

```ts
// schedules/member-joined.ts
import { defineSchedule, events } from "@sixb/core"

export const memberJoined = defineSchedule("member-joined").on(events.users().joined())
```

```ts
// workflows/welcome-member.ts
import { defineWorkflow } from "@sixb/core"
import { memberJoined } from "../schedules/member-joined"
import { sendWelcome } from "./steps/send-welcome"

export const welcomeMember = defineWorkflow("welcome-member")
  .input({ email: "string" })
  .when(memberJoined, ({ event }) => ({ email: event.user.email }))
  .then(sendWelcome)
```

The other selectors are `.invited()`, `.suspended()`, `.reactivated()`, and `.profileUpdated()`.

Reading these events requires `can.view(project.users)`, like the directory. Workflows and other trusted code always receive them.

An event is saved with the change it tells of, so a change is never without its event. `user.invited` is the exception: it is saved once the invitation is sent. Events are kept for two days. For the current state, read the directory.

## Service accounts and tokens

Choose the credential that matches the caller:

| Credential | Use for |
| --- | --- |
| Personal access token | Your own scripts or tools, using a subset of your groups. |
| Service-account token | Unattended jobs or external systems with an independent identity. |

Manage credentials in your app's **Settings › Developers** and **Settings › Members › Service accounts**, or through the [CLI](../cli/overview.md#tokens-and-service-accounts). Tokens are shown only when created. Save them in your secret manager and revoke them when no longer needed.

Creating a token requires signing in, in the app or with `sixb login`. A personal access token can list and revoke tokens and manage service accounts but cannot create tokens, so no token can produce one with more access or a later expiry than its own.

Service accounts are managed by members whose membership policy includes `serviceAccounts`. A service account may join only groups in that policy's scope, and an administrator sees and manages only service accounts whose groups are all in scope.

For example, after signing in with the CLI, create a service account in a group your policy covers, then issue its token:

```bash
sixb service-accounts create "Finance integration" --id finance-integration --group finance-team
sixb service-accounts tokens create finance-integration "Production" --expires-in 30d
```

The group's roles determine what the token can do. Service-account tokens cannot create more credentials or administer service accounts.

Send the token as a bearer credential to supported [HTTP API](../server/overview.md#authenticate-a-request) routes. Browser sign-in and WebSocket connections use sessions instead.
