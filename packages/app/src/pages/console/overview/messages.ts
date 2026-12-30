import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the Console's Overview. */
export const en = {
  title: "Overview",
  attention: "Needs attention",
  nothingWrong: "Nothing is failing",
  incomplete: "Some of the project could not be loaded.",
  running: "Running",
  nothingRunning: "Nothing is running",
  day: "Last 24 hours",
  failed: "Failed",
  unavailable: "What is running could not be loaded.",
  open: "Open",
  kinds: {
    sync: "Sync",
    pipeline: "Pipeline",
    projection: "Projection",
    workflow: "Workflow",
    action: "Action",
    webhook: "Webhook",
    connector: "Connector",
  },
  lists: {
    sync: "Syncs",
    pipeline: "Pipelines",
    projection: "Projections",
    workflow: "Workflows",
    action: "Actions",
    webhook: "Webhooks",
  },
  lastRunFailed: "Its last run failed",
  inARow: (count: number, time: string) => `${count} in a row since ${time}`,
  runningFor: "Running",
  ofAbout: (duration: string) => `of about ${duration}`,
  rowsRead: (count: number, formatted: string) =>
    plural("en", count, { one: `${formatted} row read`, other: `${formatted} rows read` }),
  step: (number: number, total: number | undefined) =>
    total === undefined ? `Step ${number}` : `Step ${number} of ${total}`,
} satisfies MessageTree

export const fr: Translation<typeof en> = {
  title: "Vue d’ensemble",
  attention: "À vérifier",
  nothingWrong: "Rien n’est en échec",
  incomplete: "Une partie du projet n’a pas pu être chargée.",
  running: "En cours",
  nothingRunning: "Rien n’est en cours",
  day: "Dernières 24 heures",
  failed: "Échecs",
  unavailable: "Impossible de charger ce qui est en cours.",
  open: "Ouvrir",
  kinds: {
    sync: "Synchro",
    pipeline: "Pipeline",
    projection: "Projection",
    workflow: "Workflow",
    action: "Action",
    webhook: "Webhook",
    connector: "Connecteur",
  },
  lists: {
    sync: "Synchronisations",
    pipeline: "Pipelines",
    projection: "Projections",
    workflow: "Workflows",
    action: "Actions",
    webhook: "Webhooks",
  },
  lastRunFailed: "Sa dernière exécution a échoué",
  inARow: (count: number, time: string) => `${count} de suite depuis ${time}`,
  runningFor: "En cours",
  ofAbout: (duration: string) => `sur environ ${duration}`,
  rowsRead: (count: number, formatted: string) =>
    plural("fr", count, { one: `${formatted} ligne lue`, other: `${formatted} lignes lues` }),
  step: (number: number, total: number | undefined) =>
    total === undefined ? `Étape ${number}` : `Étape ${number} sur ${total}`,
}

export const useOverviewMessages = defineMessages<typeof en>({ en, fr }).useMessages
