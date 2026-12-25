import { Button } from "@sixb/ui/components"
import { ThemeProvider } from "@sixb/ui/hooks"
import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"
import { ArrowUpRight, GitFork } from "lucide-react"
import { Snippet } from "../pages/section-ui"

const en = {
  title: (name: string) => `You're signed out of ${name}`,
  onThisComputer:
    "You need a new sign-in link. Run this command in your project: it opens the branch and signs you in.",
  fromProduction:
    "Nobody signs in here but through production. Open the branch again from production's Console, under Branches.",
  openConsole: "Open production's Console",
} satisfies MessageTree

const fr: Translation<typeof en> = {
  title: (name: string) => `Votre session sur ${name} a pris fin`,
  onThisComputer:
    "Il vous faut un nouveau lien de connexion. Lancez cette commande dans votre projet : elle ouvre la branche et vous connecte.",
  fromProduction:
    "On ne se connecte ici que par la production. Rouvrez la branche depuis la console de production, dans Branches.",
  openConsole: "Ouvrir la console de production",
}

const useSignedOutMessages = defineMessages<typeof en>({ en, fr }).useMessages

/** A branch, as a signed-out session says how to get back into it. */
export interface SignedOutBranch {
  readonly name: string
  /** A branch `sixb dev --branch` runs: `sixb preview --local` signs in again. */
  readonly onThisComputer: boolean
  /** Production's app, when the deployment says where: its Console opens the branch again. */
  readonly productionUrl: string | null
}

/**
 * What a branch's app shows a browser that isn't signed in: nobody signs in there but through
 * whoever started the branch, so it says how to get back in rather than open pages that refuse.
 * It renders without the app's shell, so it applies the theme the app keeps itself.
 */
export function BranchSignedOut({ branch }: { readonly branch: SignedOutBranch }) {
  const messages = useSignedOutMessages()
  const consoleUrl = branch.productionUrl
    ? `${branch.productionUrl}/console/branches?${new URLSearchParams({ branch: branch.name })}`
    : null

  return (
    <ThemeProvider>
      <main className="flex min-h-dvh items-center justify-center bg-background px-6 pt-[calc(2rem+env(safe-area-inset-top))] pb-[calc(2rem+env(safe-area-inset-bottom))] text-foreground">
        <div className="flex w-full max-w-md flex-col items-center gap-4 text-center">
          <span className="flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <GitFork className="size-5" aria-hidden />
          </span>
          <h1 className="text-lg font-semibold text-balance [overflow-wrap:anywhere]">
            {messages.title(branch.name)}
          </h1>
          <p className="text-sm text-pretty text-muted-foreground">
            {branch.onThisComputer ? messages.onThisComputer : messages.fromProduction}
          </p>
          {branch.onThisComputer ? (
            <Snippet value={`sixb preview ${branch.name} --local`} />
          ) : consoleUrl ? (
            <Button asChild size="sm" className="max-sm:h-10">
              <a href={consoleUrl}>
                {messages.openConsole}
                <ArrowUpRight />
              </a>
            </Button>
          ) : null}
        </div>
      </main>
    </ThemeProvider>
  )
}
