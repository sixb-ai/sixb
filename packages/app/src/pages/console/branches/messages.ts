import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of Console › Branches. */
export const en = {
  title: "Branches",
  description: "Try changes to your project on a branch of production's data before they go live.",
  newBranch: "New branch",
  loadFailed: "Branches couldn't be loaded",
  checkConnection: "Check your connection, then try again.",
  tryAgain: "Try again",
  denied: "You don't have access to Branches. Ask a project admin.",
  empty: {
    title: "No branches yet",
    description:
      "Create a preview for a git branch: it runs the code you pushed on a copy of production's data. On your computer, sixb dev --branch runs your code on a copy of your own. Sixb never changes production's data on a branch.",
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
    source: "Branches run your project's code from its git repository. Name it in sixb.config.ts:",
    sandboxes: "Each branch runs on a machine of its own. Add one in sixb.config.ts:",
    "sandbox-provider":
      "The machine provider in sixb.config.ts can't run branches: use @sixb/sandboxes-vercel, or @sixb/sandboxes-smolvm for a public repository.",
    "sandbox-shares-host":
      "The local machine setting would run branches on production's own server. Use separate machines instead:",
    "preview-domain":
      "These machines can only be reached from production's own server. Give branches a web address of their own in sixb.config.ts:",
    "sandbox-env":
      "The machine setup gives every branch its own environment variables. Remove them: branches run with production's own settings.",
  },
  sandboxSetup: {
    title: "Previews aren't set up",
    meanwhile: "Meanwhile, run a branch on your computer with sixb dev --branch.",
  },
  status: {
    ready: "Ready",
    starting: "Starting",
    waiting: "Waiting",
    copying: "Copying data",
    stopping: "Stopping",
    stopped: "Not running",
    attention: "Needs attention",
    deleting: "Deleting",
    none: "No preview",
  },
  /** The copies people and their agents run the branch on, apart from the preview's. */
  copies: {
    label: "Other copies on this branch",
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
  steps: {
    label: "Progress",
    copying: "Copying data",
    preparing: "Preparing machine",
    starting: "Starting the app",
    done: "Done",
    current: "In progress",
    waiting: "Not started",
  },
  waitingForWorker:
    "Waiting for a free worker: the branch carries on as soon as one is free. If it keeps waiting, ask a developer to check the branch worker:",
  /** The same of one person's copy, on its row. */
  waitingForWorkerShort: "Waiting for a free worker",
  waitingForWorkers: (count: number) =>
    `${count} branches are waiting for a free worker: each carries on as soon as one is free. If they keep waiting, ask a developer to check the branch worker:`,
  copyFailed: {
    title: "Production's data couldn't be copied.",
    hint: "Try again. If it fails again, the details say why.",
  },
  remote: {
    title: "Production can't read the git repository.",
    hint: "Check that production may read it. The branch starts by itself as soon as it can.",
  },
  notPushed: {
    title: "This branch isn't in the git repository yet.",
    hint: "Push it, then try again.",
  },
  /** A branch nobody uses for 14 days is deleted, data and all. */
  expires: (when: string) => `It's deleted ${when} unless someone uses it.`,
  expiresSoon: "It's deleted soon unless someone uses it.",
  dataFrom: (age: string) => `Production data from ${age}`,
  dataJustNow: "Production data from just now",
  copyingData: "Copying production's data…",
  noData: "No data yet",
  startedBy: (name: string) => `Created by ${name}`,
  startedByYou: "Created by you",
  lastOpened: (age: string) => `Last opened ${age}`,
  actions: {
    open: "Open",
    start: "Start",
    retry: "Try again",
    more: (name: string) => `More for ${name}`,
    refresh: "Refresh from production…",
    stop: "Stop",
    delete: "Delete…",
  },
  opening: "Signing you in…",
  openFailed: "The branch couldn't be opened.",
  popupBlocked: "Your browser blocked the new tab. Allow pop-ups for this site and try again.",
  created: (name: string) => `Copying production's data for ${name}`,
  started: (name: string) => `Starting ${name}`,
  ready: (name: string) => `${name} is ready`,
  stopped: (name: string) => `Stopping ${name}`,
  refreshed: (name: string) => `Refreshing ${name} from production`,
  deleted: (name: string) => `Deleting ${name}`,
  copyDeleted: "Deleting the copy",
  announce: (name: string, status: string) => `${name}: ${status}`,
  actionFailed: "That didn't work. Try again in a moment.",
  attention: {
    code: "The branch's code didn't start.",
    codeHint: (file: string) => `Fix ${file} and push: the branch reloads by itself.`,
    codeHintNoFile: "Fix the error and push: the branch reloads by itself.",
    machine: "The branch couldn't start.",
    details: "Details",
  },
  notices: {
    "machine-ended": "This branch stopped at its time limit. Start it to keep going.",
  },
  refresh: {
    title: (name: string) => `Refresh ${name}'s preview from production?`,
    description:
      "The preview gets production's data as it is now. Changes made on its data are lost. The other copies, the git branch and its code aren't touched.",
    confirm: "Refresh",
  },
  remove: {
    title: (name: string) => `Delete ${name}?`,
    description:
      "Its preview and everyone's copies are deleted, with the changes made on their data. The git branch and its code aren't touched.",
    confirm: "Delete branch",
  },
  removeCopy: {
    title: (copy: string, branch: string) => `Delete “${copy}” on ${branch}?`,
    description:
      "Changes made on this copy's data are lost. The preview and the other copies aren't touched.",
    confirm: "Delete copy",
  },
  create: {
    title: "New branch",
    description:
      "Its preview gets a copy of production's data as it is now. On your computer, sixb dev --branch runs your code on a copy of your own.",
    label: "Git branch",
    placeholder: "feature/route-planner",
    start: "Start its preview",
    startHint: "Runs the git branch you pushed, once its data is ready.",
    submit: "Create branch",
    spaces: "Branch names can't contain spaces. Use dashes instead, like feature/route-planner.",
    invalid: "That isn't a git branch name. Try one like feature/route-planner.",
  },
  cancel: "Cancel",
} satisfies MessageTree

export type BranchesMessages = typeof en

export const fr: Translation<BranchesMessages> = {
  title: "Branches",
  description:
    "Testez les changements de votre projet sur une branche des données de production avant de les mettre en ligne.",
  newBranch: "Nouvelle branche",
  loadFailed: "Les branches n’ont pas pu être chargées",
  checkConnection: "Vérifiez votre connexion, puis réessayez.",
  tryAgain: "Réessayer",
  denied: "Vous n’avez pas accès aux branches. Demandez à un administrateur du projet.",
  empty: {
    title: "Aucune branche pour l’instant",
    description:
      "Créez un aperçu pour une branche git : il fait tourner le code que vous avez poussé sur une copie des données de production. Sur votre ordinateur, sixb dev --branch fait tourner votre code sur votre propre copie. Sur une branche, Sixb ne modifie jamais les données de production.",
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
    source:
      "Les branches exécutent le code de votre projet depuis son dépôt git. Indiquez-le dans sixb.config.ts :",
    sandboxes: "Chaque branche tourne sur sa propre machine. Ajoutez-en une dans sixb.config.ts :",
    "sandbox-provider":
      "Le fournisseur de machines de sixb.config.ts ne peut pas exécuter de branches : utilisez @sixb/sandboxes-vercel, ou @sixb/sandboxes-smolvm pour un dépôt public.",
    "sandbox-shares-host":
      "Le réglage de machine locale exécuterait les branches sur le serveur de production. Utilisez plutôt des machines séparées :",
    "preview-domain":
      "Ces machines ne sont joignables que depuis le serveur de production. Donnez aux branches leur propre adresse web dans sixb.config.ts :",
    "sandbox-env":
      "La configuration des machines donne à chaque branche ses propres variables d’environnement. Retirez-les : les branches tournent avec les paramètres de production.",
  },
  sandboxSetup: {
    title: "Les aperçus ne sont pas configurés",
    meanwhile:
      "En attendant, faites tourner une branche sur votre ordinateur avec sixb dev --branch.",
  },
  status: {
    ready: "Prête",
    starting: "Démarrage",
    waiting: "En attente",
    copying: "Copie des données",
    stopping: "Arrêt en cours",
    stopped: "À l’arrêt",
    attention: "À vérifier",
    deleting: "Suppression",
    none: "Sans aperçu",
  },
  copies: {
    label: "Autres copies sur cette branche",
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
  steps: {
    label: "Progression",
    copying: "Copie des données",
    preparing: "Préparation de la machine",
    starting: "Lancement de l’app",
    done: "Terminé",
    current: "En cours",
    waiting: "À venir",
  },
  waitingForWorker:
    "En attente d’un serveur libre : la branche continue dès qu’il y en a un. Si l’attente dure, demandez à un développeur de vérifier le serveur des branches :",
  waitingForWorkerShort: "En attente d’un serveur libre",
  waitingForWorkers: (count: number) =>
    `${count} branches attendent un serveur libre : chacune continue dès qu’il y en a un. Si l’attente dure, demandez à un développeur de vérifier le serveur des branches :`,
  copyFailed: {
    title: "Les données de production n’ont pas pu être copiées pour cette branche.",
    hint: "Réessayez. Si l’échec se répète, les détails disent pourquoi.",
  },
  remote: {
    title: "La production n’arrive pas à lire le dépôt git.",
    hint: "Vérifiez qu’elle y a accès. La branche démarre d’elle-même dès que c’est le cas.",
  },
  notPushed: {
    title: "Cette branche n’est pas encore dans le dépôt git.",
    hint: "Poussez-la, puis réessayez.",
  },
  expires: (when: string) => `Elle sera supprimée ${when} si personne ne l’utilise.`,
  expiresSoon: "Elle sera bientôt supprimée si personne ne l’utilise.",
  dataFrom: (age: string) => `Données de production ${elided(age)}`,
  dataJustNow: "Données de production d’à l’instant",
  copyingData: "Copie des données de production…",
  noData: "Pas encore de données",
  startedBy: (name: string) => `Créée par ${name}`,
  startedByYou: "Créée par vous",
  lastOpened: (age: string) => `Ouverte ${age}`,
  actions: {
    open: "Ouvrir",
    start: "Démarrer",
    retry: "Réessayer",
    more: (name: string) => `Plus d’options pour ${name}`,
    refresh: "Actualiser depuis la production…",
    stop: "Arrêter",
    delete: "Supprimer…",
  },
  opening: "Connexion en cours…",
  openFailed: "La branche n’a pas pu être ouverte.",
  popupBlocked:
    "Votre navigateur a bloqué le nouvel onglet. Autorisez les fenêtres pop-up pour ce site, puis réessayez.",
  created: (name: string) => `Copie des données de production pour ${name}`,
  started: (name: string) => `Démarrage de ${name}`,
  ready: (name: string) => `${name} est prête`,
  stopped: (name: string) => `Arrêt de ${name}`,
  refreshed: (name: string) => `Actualisation de ${name} depuis la production`,
  deleted: (name: string) => `Suppression de ${name}`,
  copyDeleted: "Suppression de la copie",
  announce: (name: string, status: string) => `${name} : ${status}`,
  actionFailed: "L’action n’a pas abouti. Réessayez dans un instant.",
  attention: {
    code: "Le code de la branche n’a pas démarré.",
    codeHint: (file: string) => `Corrigez ${file} et poussez : la branche se recharge d’elle-même.`,
    codeHintNoFile: "Corrigez l’erreur et poussez : la branche se recharge d’elle-même.",
    machine: "La branche n’a pas pu démarrer.",
    details: "Détails",
  },
  notices: {
    "machine-ended":
      "Cette branche s’est arrêtée, sa durée maximale atteinte. Démarrez-la pour continuer.",
  },
  refresh: {
    title: (name: string) => `Actualiser l’aperçu de ${name} depuis la production ?`,
    description:
      "L’aperçu reprend les données de production telles qu’elles sont maintenant. Les modifications faites sur ses données sont perdues. Les autres copies, la branche git et son code ne sont pas touchés.",
    confirm: "Actualiser",
  },
  remove: {
    title: (name: string) => `Supprimer ${name} ?`,
    description:
      "Son aperçu et les copies de chacun sont supprimés, avec les modifications faites sur leurs données. La branche git et son code ne sont pas touchés.",
    confirm: "Supprimer la branche",
  },
  removeCopy: {
    title: (copy: string, branch: string) => `Supprimer « ${copy} » sur ${branch} ?`,
    description:
      "Les modifications faites sur les données de cette copie sont perdues. L’aperçu et les autres copies ne sont pas touchés.",
    confirm: "Supprimer la copie",
  },
  create: {
    title: "Nouvelle branche",
    description:
      "Son aperçu reçoit une copie des données de production telles qu’elles sont maintenant. Sur votre ordinateur, sixb dev --branch fait tourner votre code sur votre propre copie.",
    label: "Branche git",
    placeholder: "feature/route-planner",
    start: "Démarrer son aperçu",
    startHint:
      "Fait tourner la branche git que vous avez poussée, dès que ses données sont prêtes.",
    submit: "Créer la branche",
    spaces:
      "Un nom de branche ne peut pas contenir d’espaces. Utilisez des tirets, comme feature/route-planner.",
    invalid: "Ce n’est pas un nom de branche git. Essayez par exemple feature/route-planner.",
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
