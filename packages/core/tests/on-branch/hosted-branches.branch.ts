import { expect, test } from "bun:test"
import {
  can,
  defineGroup,
  defineObjectType,
  defineRole,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
} from "../../src"
import { createTestSixb } from "../../src/testing"
import { onBranch } from "../helpers/branchable"
import { ON_BRANCH } from "../helpers/on-branch"
import { groupsOf } from "../helpers/view-conditions"
import { createTestRuntimeDeps } from "../test-runtime-deps"

// `sixb.branches` on a branch, in a process on it: `hosted-branches.test.ts` has production's.

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const roles = [
  defineRole("staff", {
    grantedTo: [defineGroup("staff")],
    grants: [can.view(Order), can.manage(project.source)],
  }),
]

// Guard check: drop the `runtime.branch` refusal from `managed` in `branches/execution.ts`.
test("branches are managed in production, not from another branch", async () => {
  const host = new SixbHost(
    await onBranch({
      id: "hosted-branches",
      ontology: [Order],
      groups: groupsOf(roles),
      roles,
      source: { repository: "acme/shop" },
      ...createTestRuntimeDeps(),
    })
  )
  const authorization = resolveAuthorizationContext({
    principal: { type: "user", id: "usr_bo" },
    groupIds: ["staff"],
    roles: host.definitions.security.listResolvedRoles(),
  })

  const { branches } = createTestSixb(host, { authorization })

  for (const asked of [branches.create("other"), branches.copies.create("other")]) {
    const refused = await asked.catch((e: unknown) => e)

    expect(String(refused)).toContain(`Branch "${ON_BRANCH}": branches are managed in production`)
  }
})
