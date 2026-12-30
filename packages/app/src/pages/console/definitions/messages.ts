import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the lists of definitions, and of the day they share. */
export const en = {
  find: "Find",
  findIn: (list: string) => `Find in ${list}`,
  show: "Show",
  all: "All",
  running: "Running",
  failing: "Failing",
  now: "Now",
  runs: "Runs",
  allRuns: "All runs",
  took: "Took",
  neverRun: "Never run",
  nothingFound: "Nothing matches",
  nothingRunning: "Nothing is running",
  nothingFailing: "Nothing is failing",
  dayUnavailable: "The last 24 hours could not be loaded.",
  failingFor: (duration: string) => `Failing ${duration}`,
  failingCount: (count: number) => `${count} failing`,
  runningCount: (count: number) => `${count} running`,
  more: (count: number) => `${count} more`,
  items: (count: number) => plural("en", count, { one: "1 item", other: `${count} items` }),
  usually: (duration: string) => `Usually ${duration}`,
} satisfies MessageTree

export const fr: Translation<typeof en> = {
  find: "Rechercher",
  findIn: (list: string) => `Rechercher dans ${list}`,
  show: "Afficher",
  all: "Tout",
  running: "En cours",
  failing: "En échec",
  now: "Maintenant",
  runs: "Exécutions",
  allRuns: "Toutes les exécutions",
  took: "Durée",
  neverRun: "Jamais exécuté",
  nothingFound: "Aucun résultat",
  nothingRunning: "Rien n’est en cours",
  nothingFailing: "Rien n’est en échec",
  dayUnavailable: "Impossible de charger les dernières 24 heures.",
  failingFor: (duration: string) => `En échec ${duration}`,
  failingCount: (count: number) => `${count} en échec`,
  runningCount: (count: number) => `${count} en cours`,
  more: (count: number) => plural("fr", count, { one: "1 autre", other: `${count} autres` }),
  items: (count: number) => plural("fr", count, { one: "1 élément", other: `${count} éléments` }),
  usually: (duration: string) => `D’habitude ${duration}`,
}

export const useDefinitionMessages = defineMessages<typeof en>({ en, fr }).useMessages
