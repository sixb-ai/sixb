import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of Console › Branches. */
export const en = {
  title: "Branches",
  description: "Try changes to your project on a branch of production's data before they go live.",
  loadFailed: "Branches couldn't be loaded",
  checkConnection: "Check your connection, then try again.",
  tryAgain: "Try again",
  denied: "You don't have access to Branches. Ask a project admin.",
  empty: {
    title: "No branches yet",
    description:
      "A branch runs your project's code on a copy of production's data. Sixb never changes production's data on a branch.",
    dev: "Run your code on your own copy, on your computer:",
    preview: "Deploy a git branch for others to open, from your computer or your CI:",
  },
  setup: {
    title: "Branches aren't set up yet",
    guide: "Setup guide",
    storage:
      "Each branch copies production's objects inside production's own database. Use PostgreSQL for production's storage, signed in with a login that may create roles (CREATEROLE):",
    "lake-storage":
      "Each branch reads production's datasets in place, inside production's own lake, and keeps what it writes apart. Use DuckLake for production's lake:",
    "blob-storage":
      "Each branch reads production's uploaded files and keeps its own apart. Production's file storage can't do that yet: use one that supports branches.",
  },
  open: "Open",
  deleting: "Deleting",
  attention: "Needs attention",
  details: "Details",
  deleteBranch: (name: string) => `Delete ${name}`,
  preview: {
    name: "Preview",
    deployed: (commit: string, when: string) => `${commit} deployed ${when}`,
    notDeployed: "Not deployed",
    behind: (commit: string) => `The last push, ${commit}, isn't deployed.`,
    /** `command` deploys it again. */
    failed: (command: string) =>
      `Production's data couldn't be copied. Run ${command} to try again.`,
  },
  copies: {
    label: (branch: string) => `Copies on ${branch}`,
    on: (machine: string) => `On ${machine}`,
    yours: "Your copy",
    yourAgent: "Your agent's copy",
    of: (name: string) => `${name}'s copy`,
    agentOf: (name: string) => `${name}'s agent's copy`,
    /** Where nobody's name is known. */
    someones: "Someone's copy",
    someonesAgent: "An agent's copy",
    /** `copy` is one of the names above. */
    remove: (copy: string) => `Delete “${copy}”`,
    stops: (machines: string) => `The branch stops running on ${machines}.`,
  },
  /** Above the list, once a copy waited a while. */
  waitingForWorker:
    "Waiting for a free worker: production's data is copied as soon as one is free. If this lasts, ask a developer to check the branch worker:",
  /** The same, on the row of a copy that waits. */
  waitingForWorkerShort: "Waiting for a free worker",
  expires: (when: string) => `It's deleted ${when} unless someone runs it.`,
  expiresSoon: "It's deleted soon unless someone runs it.",
  dataFrom: (age: string) => `Production data from ${age}`,
  dataJustNow: "Production data from just now",
  copyingData: "Copying production's data…",
  noData: "No data yet",
  createdBy: (name: string) => `Created by ${name}`,
  createdByYou: "Created by you",
  /** Where the directory gives no name. */
  createdBySomeone: "Created by someone else",
  createdByServiceAccount: "Created by a service account",
  opening: "Signing you in…",
  openFailed: "The preview couldn't be opened.",
  popupBlocked: "Your browser blocked the new tab. Allow pop-ups for this site and try again.",
  deleted: (name: string) => `Deleting ${name}`,
  copyDeleted: "Deleting the copy",
  actionFailed: "That didn't work. Try again in a moment.",
  remove: {
    title: (name: string) => `Delete ${name}?`,
    description:
      "Everyone's copies on it are deleted, with the changes made on their data. The git branch and its code aren't touched.",
    /** Added while a preview is deployed. */
    deployed: "Its deployed preview stops working.",
    confirm: "Delete branch",
  },
  removeCopy: {
    title: (copy: string, branch: string) => `Delete “${copy}” on ${branch}?`,
    description: "Changes made on this copy's data are lost. The other copies aren't touched.",
    confirm: "Delete copy",
  },
  cancel: "Cancel",
} satisfies MessageTree

export type BranchesMessages = typeof en

export const fr: Translation<BranchesMessages> = {
  title: "Branches",
  description:
    "Testez les changements de votre projet sur une branche des données de production avant de les mettre en ligne.",
  loadFailed: "Les branches n’ont pas pu être chargées",
  checkConnection: "Vérifiez votre connexion, puis réessayez.",
  tryAgain: "Réessayer",
  denied: "Vous n’avez pas accès aux branches. Demandez à un administrateur du projet.",
  empty: {
    title: "Aucune branche pour l’instant",
    description:
      "Une branche fait tourner le code de votre projet sur une copie des données de production. Sixb n’y modifie jamais les données de production.",
    dev: "Faire tourner votre code sur votre propre copie, sur votre ordinateur :",
    preview:
      "Déployer une branche git que d’autres peuvent ouvrir, depuis votre ordinateur ou votre CI :",
  },
  setup: {
    title: "Les branches ne sont pas encore configurées",
    guide: "Guide de configuration",
    storage:
      "Chaque branche copie les objets de production dans la base de production elle-même. Utilisez PostgreSQL pour le stockage de production, avec un identifiant autorisé à créer des rôles (CREATEROLE) :",
    "lake-storage":
      "Chaque branche lit les jeux de données de production sur place, dans le lac de production lui-même, et garde ce qu’elle écrit à part. Utilisez DuckLake pour le lac de production :",
    "blob-storage":
      "Chaque branche lit les fichiers envoyés en production et garde les siens à part. Le stockage de fichiers de production ne le permet pas encore : utilisez-en un qui gère les branches.",
  },
  open: "Ouvrir",
  deleting: "Suppression",
  attention: "À vérifier",
  details: "Détails",
  deleteBranch: (name: string) => `Supprimer ${name}`,
  preview: {
    name: "Aperçu",
    deployed: (commit: string, when: string) => `${commit} déployé ${when}`,
    notDeployed: "Pas déployé",
    behind: (commit: string) => `Le dernier push, ${commit}, n’est pas déployé.`,
    failed: (command: string) =>
      `Les données de production n’ont pas pu être copiées. Lancez ${command} pour réessayer.`,
  },
  copies: {
    label: (branch: string) => `Copies sur ${branch}`,
    on: (machine: string) => `Sur ${machine}`,
    yours: "Votre copie",
    yourAgent: "Copie de votre agent",
    of: (name: string) => `Copie de ${name}`,
    agentOf: (name: string) => `Copie de l’agent de ${name}`,
    someones: "Copie d’un membre",
    someonesAgent: "Copie d’un agent",
    remove: (copy: string) => `Supprimer « ${copy} »`,
    stops: (machines: string) => `La branche s’arrêtera sur ${machines}.`,
  },
  waitingForWorker:
    "En attente d’un serveur libre : les données de production sont copiées dès qu’il y en a un. Si l’attente dure, demandez à un développeur de vérifier le serveur des branches :",
  waitingForWorkerShort: "En attente d’un serveur libre",
  expires: (when: string) => `Elle sera supprimée ${when} si personne ne l’utilise.`,
  expiresSoon: "Elle sera bientôt supprimée si personne ne l’utilise.",
  dataFrom: (age: string) => `Données de production ${elided(age)}`,
  dataJustNow: "Données de production d’à l’instant",
  copyingData: "Copie des données de production…",
  noData: "Pas encore de données",
  createdBy: (name: string) => `Créée par ${name}`,
  createdByYou: "Créée par vous",
  createdBySomeone: "Créée par un autre membre",
  createdByServiceAccount: "Créée par un compte de service",
  opening: "Connexion en cours…",
  openFailed: "L’aperçu n’a pas pu être ouvert.",
  popupBlocked:
    "Votre navigateur a bloqué le nouvel onglet. Autorisez les fenêtres pop-up pour ce site, puis réessayez.",
  deleted: (name: string) => `Suppression de ${name}`,
  copyDeleted: "Suppression de la copie",
  actionFailed: "L’action n’a pas abouti. Réessayez dans un instant.",
  remove: {
    title: (name: string) => `Supprimer ${name} ?`,
    description:
      "Les copies de chacun sont supprimées, avec les modifications faites sur leurs données. La branche git et son code ne sont pas touchés.",
    deployed: "Son aperçu déployé cesse de fonctionner.",
    confirm: "Supprimer la branche",
  },
  removeCopy: {
    title: (copy: string, branch: string) => `Supprimer « ${copy} » sur ${branch} ?`,
    description:
      "Les modifications faites sur les données de cette copie sont perdues. Les autres copies ne sont pas touchées.",
    confirm: "Supprimer la copie",
  },
  cancel: "Annuler",
}

/** "de" before an age, elided as French says it: "d’il y a 2 heures", "d’hier". */
export function elided(age: string): string {
  return /^[aeiouhéè]/i.test(age) ? `d’${age}` : `de ${age}`
}

const branchesMessages = defineMessages<BranchesMessages>({ en, fr })

/** Messages of Console › Branches in the current locale. */
export const useBranchesMessages = branchesMessages.useMessages
