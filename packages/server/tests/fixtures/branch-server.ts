import { ada, branchApp, projectId } from "../branch-shop"

// A branch production runs, served from a process on the branch as production starts one
// (`SIXB_BRANCH` and `SIXB_BRANCH_COPY` set): what production's side of the handover reaches over
// HTTP. It prints the branch's URL, and the URL of Ada's groups there, which nothing on the
// branch's API shows to production. It stops when its parent closes its stdin.

const branch = await branchApp()
await branch.server.start()

const inspect = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async () => {
    const memberships = await branch.storage.auth.groupMemberships.listForUser({
      projectId,
      userId: ada.id,
    })
    return Response.json(memberships.map((membership) => membership.groupId).sort())
  },
})

console.log(
  JSON.stringify({
    url: `http://127.0.0.1:${branch.server.getPort()}`,
    groups: `http://127.0.0.1:${inspect.port}`,
  })
)

for await (const _ of Bun.stdin.stream()) {
  // Nothing is read: the loop ends when the parent closes stdin, or dies.
}
await branch.server.stop({ timeoutMs: 0 })
inspect.stop(true)
process.exit(0)
