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
  usualLabel: "Usually",
  waiting: "Waiting",
  lastSuccess: "Last success",
  latestRuns: "Latest runs",
  runsUnavailable: "Its runs could not be loaded.",
  since: (time: string) => `Since ${time}`,
  inARow: (count: number, time: string) => `${count} runs in a row, since ${time}`,
  moreInDay: (_count: number, formatted: string) => `${formatted} more in 24 hours`,
  open: {
    sync: "Open sync",
    pipeline: "Open pipeline",
    projection: "Open projection",
    workflow: "Open workflow",
    dataset: "Browse rows",
  },
  cancel: {
    label: (name: string) => `Cancel the run of ${name}`,
    title: (name: string) => `Cancel this run of ${name}?`,
    /** What stays of a cancelled run's work. */
    keeps: {
      sync: "The rows it has read are discarded, and the dataset stays as it is.",
      pipeline:
        "Steps that are done keep what they wrote. The step under way writes nothing, and the steps after it do not run.",
      projection:
        "Objects it has already updated keep their new values. The rest are updated when the dataset next changes, or when the project starts again.",
      workflow: "Steps that are done stay done. The runs it started stop too.",
    },
    dismiss: "Keep running",
    confirm: "Cancel run",
    done: "Run cancelled.",
    saving: "The run is saving its rows, so it can no longer be cancelled.",
    ended: "The run has already ended.",
    failed: "The run could not be cancelled.",
  },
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
  usualLabel: "D’habitude",
  waiting: "En attente",
  lastSuccess: "Dernier succès",
  latestRuns: "Dernières exécutions",
  runsUnavailable: "Impossible de charger ses exécutions.",
  since: (time: string) => `Depuis ${time}`,
  inARow: (count: number, time: string) => `${count} exécutions de suite, depuis ${time}`,
  moreInDay: (count: number, formatted: string) =>
    plural("fr", count, {
      one: `${formatted} autre en 24 heures`,
      other: `${formatted} autres en 24 heures`,
    }),
  open: {
    sync: "Ouvrir la synchronisation",
    pipeline: "Ouvrir le pipeline",
    projection: "Ouvrir la projection",
    workflow: "Ouvrir le workflow",
    dataset: "Parcourir les lignes",
  },
  cancel: {
    label: (name: string) => `Annuler l’exécution de ${name}`,
    title: (name: string) => `Annuler cette exécution de ${name} ?`,
    keeps: {
      sync: "Les lignes déjà lues sont abandonnées, et le jeu de données reste tel quel.",
      pipeline:
        "Les étapes terminées gardent ce qu’elles ont écrit. L’étape en cours n’écrit rien, et les suivantes ne s’exécutent pas.",
      projection:
        "Les objets déjà mis à jour gardent leurs nouvelles valeurs. Les autres le seront au prochain changement du jeu de données, ou au prochain démarrage du projet.",
      workflow:
        "Les étapes terminées restent faites. Les exécutions qu’elle a lancées s’arrêtent aussi.",
    },
    dismiss: "Ne pas annuler",
    confirm: "Annuler l’exécution",
    done: "Exécution annulée.",
    saving: "L’exécution enregistre ses lignes : elle ne peut plus être annulée.",
    ended: "L’exécution est déjà terminée.",
    failed: "Impossible d’annuler l’exécution.",
  },
}

export const useDefinitionMessages = defineMessages<typeof en>({ en, fr }).useMessages
