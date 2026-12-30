import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the Console's Schedules. */
export const en = {
  title: "Schedules",
  emptyTitle: "No schedules",
  emptyDescription:
    "Define one in schedules/ to start syncs, pipelines and workflows by themselves.",
  starts: "Starts",
  next: "Next",
  nextIn: (duration: string) => `In ${duration}`,
  onEvent: "On event",
  when: "When",
  timeZone: "Time zone",
  startsNothing: "Nothing",
  conditional: "Only when its condition comes true",
  runNow: "Run now",
  started: "Schedule started.",
  runFailed: "The schedule could not be run.",
  kinds: { sync: "Sync", pipeline: "Pipeline", workflow: "Workflow" },
  cron: {
    everyMinutes: (count: number) =>
      plural("en", count, { one: "Every minute", other: `Every ${count} minutes` }),
    everyHours: (count: number, minute: number) => {
      const every = plural("en", count, { one: "Every hour", other: `Every ${count} hours` })
      return minute === 0
        ? every
        : `${every}, ${plural("en", minute, { one: "1 minute", other: `${minute} minutes` })} past`
    },
    everyDay: (times: string) => `Every day at ${times}`,
    weekdays: (times: string) => `Monday to Friday at ${times}`,
    onDays: (days: string, times: string) => `Every ${days} at ${times}`,
    monthly: (day: number, times: string) => `On day ${day} of the month at ${times}`,
  },
  /** What happens to the thing named just before, such as "raw.orders has a new version". */
  happens: {
    created: " is created",
    updated: " is updated",
    deleted: " is deleted",
    changes: " changes",
    createdOrUpdated: " is created or updated",
    newVersion: " has a new version",
    ends: " ends",
    succeeded: " succeeds",
    failed: " fails",
    cancelled: " is cancelled",
    connected: " is connected",
    disconnected: " is disconnected",
  },
} satisfies MessageTree

export type ScheduleMessages = typeof en

export const fr: Translation<ScheduleMessages> = {
  title: "Planifications",
  emptyTitle: "Aucune planification",
  emptyDescription:
    "Définissez-en une dans schedules/ pour lancer seuls synchronisations, pipelines et workflows.",
  starts: "Lance",
  next: "Prochaine",
  nextIn: (duration: string) => `Dans ${duration}`,
  onEvent: "Événement",
  when: "Quand",
  timeZone: "Fuseau horaire",
  startsNothing: "Rien",
  conditional: "Seulement quand sa condition devient vraie",
  runNow: "Lancer maintenant",
  started: "Planification lancée.",
  runFailed: "Impossible de lancer la planification.",
  kinds: { sync: "Synchro", pipeline: "Pipeline", workflow: "Workflow" },
  cron: {
    everyMinutes: (count: number) =>
      plural("fr", count, { one: "Chaque minute", other: `Toutes les ${count} minutes` }),
    everyHours: (count: number, minute: number) => {
      const every = plural("fr", count, {
        one: "Chaque heure",
        other: `Toutes les ${count} heures`,
      })
      return minute === 0 ? every : `${every}, à la minute ${minute}`
    },
    everyDay: (times: string) => `Chaque jour à ${times}`,
    weekdays: (times: string) => `Du lundi au vendredi à ${times}`,
    onDays: (days: string, times: string) => `Chaque ${days} à ${times}`,
    monthly: (day: number, times: string) => `Le ${day} du mois à ${times}`,
  },
  happens: {
    created: " : création",
    updated: " : mise à jour",
    deleted: " : suppression",
    changes: " : changement",
    createdOrUpdated: " : création ou mise à jour",
    newVersion: " : nouvelle version",
    ends: " : fin d’exécution",
    succeeded: " : réussite",
    failed: " : échec",
    cancelled: " : annulation",
    connected: " : connexion",
    disconnected: " : déconnexion",
  },
}

export const useScheduleMessages = defineMessages<typeof en>({ en, fr }).useMessages
