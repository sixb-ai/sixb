import { getProjectInfoOptions } from "@sixb/client/hooks"
import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"
import { useQuery } from "@tanstack/react-query"
import { FlaskConical } from "lucide-react"

const en = {
  title: "Simulated writeback",
  description: (branch: string) =>
    `On branch ${branch}, this action's writeback doesn't call the real system: the branch answers in its place.`,
} satisfies MessageTree

const fr: Translation<typeof en> = {
  title: "Écriture en retour simulée",
  description: (branch: string) =>
    `Sur la branche ${branch}, l’écriture en retour de cette action n’appelle pas le vrai système : la branche répond à sa place.`,
}

const useWritebackNoticeMessages = defineMessages<typeof en>({ en, fr }).useMessages

/** The branch the app runs as, from the project info the shell loaded: null in production. */
export function useAppBranch(): string | null {
  return useQuery({ ...getProjectInfoOptions(), enabled: false }).data?.branch?.name ?? null
}

/** On a branch, the request form says the action's writeback is simulated, never called. */
export function WritebackNotice({ branch }: { readonly branch: string }) {
  const messages = useWritebackNoticeMessages()

  return (
    <section
      aria-label={messages.title}
      className="flex items-start gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3.5"
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-sky-500/10 text-sky-700 dark:text-sky-300"
      >
        <FlaskConical className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[0.8125rem] font-medium text-foreground">{messages.title}</p>
        <p className="mt-0.5 text-[0.8125rem] leading-relaxed text-muted-foreground">
          {messages.description(branch)}
        </p>
      </div>
    </section>
  )
}
