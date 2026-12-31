import type { MessageTree, Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the screens Sixb generates around a custom app. */
export const en = {
  goHome: "Go home",
  reload: "Reload",
  retry: "Retry",
  notFound: {
    title: "Not found",
    detail: "The page or resource you requested does not exist.",
  },
  error: {
    title: "Something went wrong",
    sharedDetail: "This shared page could not be displayed.",
  },
  offline: {
    title: "You're offline",
    detail: "The app opens as soon as you're connected again.",
  },
  apiUnavailable: {
    title: "Can't reach the Sixb API",
    detail: (apiBaseUrl: string) =>
      `This app could not load your session from ${apiBaseUrl}. Check that the API is running and allows this origin, then retry.`,
  },
  home: {
    title: "Ask your project.",
    subtitle: "Then make it yours.",
    description:
      "The agent reads your project's objects and everything behind them: their sources, syncs and runs.",
    empty: "There's nothing here yet.",
  },
  userMenu: {
    // Names the menu's button when sign-in is off and nobody is signed in.
    signInOff: "Sign-in off",
    theme: "Theme",
    downloadForMac: "Download for Mac",
    updateReady: "Update ready",
    restart: "Restart",
    // The row's name in a collapsed sidebar, where only its icon shows.
    restartToUpdate: "Restart to update",
    signOut: "Sign out",
  },
  search: {
    label: "Search",
    placeholder: "Search pages and objects…",
    empty: "Nothing matches.",
    searching: "Searching objects…",
    objects: "Objects",
    pages: "Pages",
  },
  agent: { title: "Agent", open: "Ask the agent" },
  artifacts: "Artifacts",
  phone: {
    back: "Back",
    more: "More",
    moreDescription: "Every place in the app, and your account.",
    tabs: "Primary",
    workspace: "Workspace",
  },
  sections: {
    back: "Back",
    menu: "Open the menu",
    closePanel: "Close the panel",
    console: {
      label: "Console",
      groups: { data: "Data", ontology: "Ontology", automation: "Automation" },
      pages: {
        overview: "Overview",
        logs: "Logs",
        connectors: "Connectors",
        syncs: "Syncs",
        datasets: "Datasets",
        pipelines: "Pipelines",
        projections: "Projections",
        "object-types": "Object types",
        objects: "Objects",
        actions: "Actions",
        workflows: "Workflows",
        schedules: "Schedules",
        branches: "Branches",
      },
    },
    settings: {
      label: "Settings",
      groups: { account: "Your account", project: "Project" },
      pages: {
        personal: "Personal",
        developers: "Developers",
        memory: "Memory",
        members: "Members",
        usage: "Usage",
        activity: "Activity",
      },
    },
  },
  shared: {
    opening: "Opening shared access…",
    verifying: "Please wait while this link is verified.",
    retryableTitle: "Unable to open this link",
    retryableDetail: "A temporary problem occurred. Please try again.",
    unavailableTitle: "Link unavailable",
    unavailableDetail: "This shared link is invalid, expired, or no longer available.",
    tryAgain: "Try again",
  },
} satisfies MessageTree

export type AppMessages = typeof en

export const fr: Translation<AppMessages> = {
  goHome: "Retour à l’accueil",
  reload: "Recharger",
  retry: "Réessayer",
  notFound: {
    title: "Page introuvable",
    detail: "La page ou la ressource demandée n’existe pas.",
  },
  error: {
    title: "Une erreur est survenue",
    sharedDetail: "Cette page partagée n’a pas pu être affichée.",
  },
  offline: {
    title: "Vous êtes hors ligne",
    detail: "L’application s’ouvre dès que vous êtes de nouveau connecté.",
  },
  apiUnavailable: {
    title: "Impossible de joindre l’API Sixb",
    detail: (apiBaseUrl) =>
      `L’application n’a pas pu charger la session depuis ${apiBaseUrl}. Vérifiez que l’API est démarrée et autorise cette origine, puis réessayez.`,
  },
  home: {
    title: "Interrogez votre projet.",
    subtitle: "Puis faites-en le vôtre.",
    description:
      "L’agent lit les objets de votre projet et tout ce qui les alimente : leurs sources, leurs synchronisations et leurs exécutions.",
    empty: "Il n’y a rien ici pour l’instant.",
  },
  userMenu: {
    signInOff: "Connexion désactivée",
    theme: "Thème",
    downloadForMac: "Télécharger pour Mac",
    updateReady: "Mise à jour prête",
    restart: "Redémarrer",
    restartToUpdate: "Redémarrer pour mettre à jour",
    signOut: "Se déconnecter",
  },
  search: {
    label: "Rechercher",
    placeholder: "Rechercher des pages et des objets…",
    empty: "Aucun résultat.",
    searching: "Recherche d’objets…",
    objects: "Objets",
    pages: "Pages",
  },
  agent: { title: "Agent", open: "Demander à l’agent" },
  artifacts: "Artefacts",
  phone: {
    back: "Retour",
    more: "Plus",
    moreDescription: "Toutes les pages de l’application, et votre compte.",
    tabs: "Principal",
    workspace: "Espace de travail",
  },
  sections: {
    back: "Retour",
    menu: "Ouvrir le menu",
    closePanel: "Fermer le panneau",
    console: {
      label: "Console",
      groups: { data: "Données", ontology: "Ontologie", automation: "Automatisation" },
      pages: {
        overview: "Vue d’ensemble",
        logs: "Journaux",
        connectors: "Connecteurs",
        syncs: "Synchronisations",
        datasets: "Jeux de données",
        pipelines: "Pipelines",
        projections: "Projections",
        "object-types": "Types d’objets",
        objects: "Objets",
        actions: "Actions",
        workflows: "Workflows",
        schedules: "Planifications",
        branches: "Branches",
      },
    },
    settings: {
      label: "Paramètres",
      groups: { account: "Votre compte", project: "Projet" },
      pages: {
        personal: "Personnel",
        developers: "Développeurs",
        memory: "Mémoire",
        members: "Membres",
        usage: "Usage",
        activity: "Activité",
      },
    },
  },
  shared: {
    opening: "Ouverture de l’accès partagé…",
    verifying: "Vérification du lien en cours.",
    retryableTitle: "Impossible d’ouvrir ce lien",
    retryableDetail: "Un problème temporaire est survenu. Réessayez.",
    unavailableTitle: "Lien indisponible",
    unavailableDetail: "Ce lien de partage est invalide, a expiré ou n’est plus disponible.",
    tryAgain: "Réessayer",
  },
}
