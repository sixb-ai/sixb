/**
 * User attributes declared in `sixb.config.ts`: every profile types them, on the server, in handlers
 * and in the browser, and a write accepts only what they hold.
 */
import { useUser, useUsers } from "@sixb/client/hooks"
import {
  defineAction,
  type InferAgentToolOutput,
  param,
  type Sixb,
  type UserProfile,
  type UserRef,
  userRef,
} from "@sixb/core"
import type { officeOfManager } from "./tools"

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

type _attributes = Expect<
  Equal<
    UserProfile["attributes"],
    {
      readonly jobTitle?: string
      readonly manager?: UserRef
      readonly office?: "Lyon" | "Paris"
      readonly headcount?: number
    }
  >
>

// Removal proof: write `typeof import("../../sixb.config")` in the generated file; this tool, which
// the config imports, then depends on its own type.
type _tool = Expect<Equal<InferAgentToolOutput<typeof officeOfManager>, "Lyon" | "Paris" | null>>

declare const sixb: Sixb

export async function writes(): Promise<void> {
  const ava = userRef("usr_ava")
  await sixb.users.update(ava, { attributes: { office: "Lyon", manager: ava, jobTitle: null } })
  await sixb.users.add({ email: "ava@acme.com", attributes: { headcount: 3 } })

  // @ts-expect-error — no office there.
  await sixb.users.update(ava, { attributes: { office: "Nice" } })
  // @ts-expect-error — the project declares no such attribute.
  await sixb.users.update(ava, { attributes: { shoeSize: 38 } })
}

export const remind = defineAction("remind")
  .params({ owner: param("string") })
  .writeback(async ({ params, sixb }) => {
    const owner = await sixb.users.get(userRef(params.owner))
    const manager = owner?.attributes.manager
    if (manager) await sixb.users.get(manager)
  })

export function Office(): string | undefined {
  const title: string | undefined = useUser("usr_ava").data?.attributes.jobTitle
  void title
  return useUsers().data?.users[0]?.attributes.office
}
