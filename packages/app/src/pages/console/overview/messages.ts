import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the Console's Overview. */
export const en = {
  title: "Overview",
  attention: "Needs attention",
  incomplete: "Some of the project could not be loaded.",
  day: "Last 24 hours",
  failed: "Failed",
  unavailable: "What is running could not be loaded.",
  open: "Open",
  lastRunFailed: "Its last run failed",
  inARow: (count: number, time: string) => `${count} in a row since ${time}`,
  ofAbout: (duration: string) => `of about ${duration}`,
  rowsRead: (count: number, formatted: string) =>
    plural("en", count, { one: `${formatted} row read`, other: `${formatted} rows read` }),
  step: (number: number, total: number | undefined) =>
    total === undefined ? `Step ${number}` : `Step ${number} of ${total}`,
} satisfies MessageTree

export const fr: Translation<typeof en> = {
  title: "Vue d’ensemble",
  attention: "À vérifier",
  incomplete: "Une partie du projet n’a pas pu être chargée.",
  day: "Dernières 24 heures",
  failed: "Échecs",
  unavailable: "Impossible de charger ce qui est en cours.",
  open: "Ouvrir",
  lastRunFailed: "Sa dernière exécution a échoué",
  inARow: (count: number, time: string) => `${count} de suite depuis ${time}`,
  ofAbout: (duration: string) => `sur environ ${duration}`,
  rowsRead: (count: number, formatted: string) =>
    plural("fr", count, { one: `${formatted} ligne lue`, other: `${formatted} lignes lues` }),
  step: (number: number, total: number | undefined) =>
    total === undefined ? `Étape ${number}` : `Étape ${number} sur ${total}`,
}

export const useOverviewMessages = defineMessages<typeof en>({ en, fr }).useMessages
