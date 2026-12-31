import { defineAgentTool, userRef } from "@sixb/core"

/** Its output is inferred from what the config declares, and the config imports it. */
export const officeOfManager = defineAgentTool("office_of_manager")
  .description("The office of someone's manager.")
  .input({ userId: "string" })
  .run(async ({ input, sixb }) => {
    const member = await sixb.users.get(userRef(input.userId))
    const manager = member?.attributes.manager
    if (!manager) return null

    return (await sixb.users.get(manager))?.attributes.office ?? null
  })
