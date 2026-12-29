import { plural, type Translation } from "@sixb/ui/lib/i18n"
import type { AgentMessages } from "./en"

const number = (value: number) => value.toLocaleString("fr")
const count = (value: number, one: string, many = `${one}s`) =>
  `${number(value)} ${plural("fr", value, { one, other: many })}`
const quoted = (name: string) => `« ${name} »`
/** « de » before a name, elided before a vowel: l’ordinateur d’Anthony, de Bob. */
const ofName = (name: string) =>
  /^[aeiouyàâäæéèêëîïôöœùûü]/i.test(name) ? `d’${name}` : `de ${name}`

function lowercaseFirst(value: string): string {
  return value ? `${value[0]?.toLowerCase()}${value.slice(1)}` : value
}

function capitalize(value: string): string {
  return value ? `${value[0]?.toUpperCase()}${value.slice(1)}` : value
}

const DURATION_UNITS = { hour: "heure", minute: "minute", second: "seconde" } as const

export const fr: Translation<AgentMessages> = {
  surface: {
    title: "Assistant",
    open: "Ouvrir l’assistant",
    resize: "Redimensionner l’assistant",
    collapse: "Réduire l’assistant",
    dock: "Afficher l’assistant dans le panneau latéral",
    expand: "Agrandir la conversation",
    backToApp: "Retour à l’application",
  },
  chat: {
    agentUnavailable: "Agent indisponible",
    agentLoadFailed: "Impossible de charger l’agent.",
    agentNotConfigured:
      "Configurez au moins un modèle de langage et donnez accès à l’agent du projet.",
    conversationUnavailable: "Conversation indisponible",
    conversationGone: "Cette conversation n’est plus disponible.",
    placeholder: "Poser une question",
    loadingConversation: "Chargement de la conversation…",
    messagesLoadFailed: "Impossible de charger cette conversation.",
    threadsLoadFailed: "Impossible de charger les fils.",
    sharedThreadsLoadFailed: "Impossible de charger les fils partagés avec vous.",
    sendFailed: "Le message n’a pas pu être envoyé. Réessayez.",
    editFailed: "Impossible de modifier ce message. Réessayez.",
    editBusy: "Une réponse est encore en cours. Arrêtez-la, puis enregistrez votre modification.",
    editBusyOther:
      "Une réponse demandée par quelqu’un d’autre est en cours. Enregistrez votre modification quand elle sera terminée.",
    busy: "Une réponse est déjà en cours. Envoyez votre message quand elle sera terminée.",
    busyOther:
      "L’agent répond au message de quelqu’un d’autre. Envoyez le vôtre quand il aura fini.",
    computerUnavailable:
      "Cet ordinateur ne peut pas exécuter l’agent pour le moment. Réessayez, ou choisissez Cloud ci-dessous.",
    sandboxUnavailable: "Choisissez comment l’agent continue avant d’envoyer un autre message.",
    retryFailed: "Impossible de relancer cette réponse. Réessayez.",
    stopFailed: "Impossible d’arrêter cette réponse. Réessayez.",
    removed: "Vous ne participez plus à ce fil.",
  },
  composer: {
    message: "Message",
    placeholder: "Écrire un message…",
    attachFiles: "Joindre des fichiers",
    stop: "Arrêter la génération",
    send: "Envoyer le message",
    uploadingAttachment: "Envoi de la pièce jointe…",
    attachmentsFailed: (failed) =>
      failed === 1
        ? "1 pièce jointe n’a pas pu être envoyée."
        : `${number(failed)} pièces jointes n’ont pas pu être envoyées.`,
    uploading: "Envoi…",
    uploadFailed: "Échec de l’envoi",
    uploadError: "Impossible d’envoyer la pièce jointe.",
    removeAttachment: (name) => `Retirer ${name}`,
    removeUnnamedAttachment: "Retirer la pièce jointe",
    addFiles: "Ajouter des fichiers",
    dropFiles: "Déposez un fichier ici pour le joindre à la conversation.",
    dictationListening: "À l’écoute…",
    dictationTranscribing: "Transcription…",
    cancelDictation: "Annuler la dictée",
    finishDictation: "Terminer",
    add: "Ajouter des fichiers et plus",
    mention: "Mentionner un enregistrement",
    commands: "Commandes",
    /** The messages waiting beside a running turn. */
    steerPending: "S’ajoute à cette réponse",
    queuePending: "Envoyé à la fin de cette réponse",
    sendNowPending: "Envoyé maintenant",
    waitingFile: "Un fichier",
    steer: "Ajouter à cette réponse",
    queue: "Envoyer à la fin de cette réponse",
    sendNow: "Arrêter cette réponse et envoyer",
    withdraw: "Retirer ce message",
    messageActions: "Modifier ce message",
    changeFailed: "Impossible de modifier ce message. Réessayez.",
    withdrawFailed: "Impossible de retirer ce message. Réessayez.",
    notYourAnswer:
      "Seule la personne qui a demandé cette réponse peut la modifier ou l’arrêter. Le vôtre partira après.",
  },
  commands: {
    list: "Commandes",
    auto: "Laisser Auto choisir le modèle",
    model: (name) => `Utiliser ${name}`,
    modes: {
      manual: "Demander avant chaque action",
      "accept-edits": "Autoriser les modifications sans demander",
      auto: "Tout lancer sans demander",
    },
  },
  settings: {
    title: "Modèle et autorisations",
    chip: (summary) => `${summary}. Changer le modèle et les autorisations`,
    permissions: "Autorisations",
  },
  files: {
    spreadsheet: "Feuille de calcul",
    image: "Image",
    video: "Vidéo",
    audio: "Audio",
    pdf: "PDF",
    markdown: "Markdown",
    text: "Texte",
    file: "Fichier",
    preview: (name) => `Aperçu de ${name}`,
    open: (name) => `Ouvrir ${name}`,
    unknownSize: "Taille inconnue",
    bytes: "o",
    kilobytes: "Ko",
    megabytes: "Mo",
    gigabytes: "Go",
    terabytes: "To",
  },
  context: {
    add: "Ajouter du contexte",
    search: "Rechercher des objets",
    types: "Types d’objets",
    allTypes: "Tout",
    onThisPage: "Sur cette page",
    recent: "Récents",
    page: "Page",
    searching: "Recherche…",
    empty: (query) => `Aucun objet trouvé pour ${quoted(query)}`,
    remove: (label) => `Retirer le contexte ${label}`,
    showComments: (label) => `Afficher ${label}`,
    someone: "Quelqu’un",
    replies: (count) => (count === 1 ? "1 réponse" : `${count} réponses`),
    unnamed: "Contexte",
    artifact: "Artefact",
  },
  models: {
    unavailable: "Modèles indisponibles",
    defaultModel: "Modèle par défaut",
    search: "Rechercher un modèle",
    list: "Modèles",
    empty: "Aucun modèle correspondant.",
    details: (name) => `Détails sur ${name}`,
    contextWindow: "Fenêtre de contexte",
    tokens: (tokens) => count(tokens, "jeton"),
    images: "Images",
    pdf: "PDF",
    audio: "Audio",
    video: "Vidéo",
    tools: "Outils",
    reasoning: "Raisonnement",
    via: (name) => `Via ${name}`,
    title: "Modèle",
    auto: "Auto",
    autoRouting: "Le meilleur modèle pour chaque message",
    autoStandard: (name) => `Sixb utilise ${name}`,
  },
  reasoning: {
    thinking: "Réflexion",
    reset: "Rétablir l’effort de raisonnement",
    useDefault: "Utiliser la valeur par défaut du modèle",
    effort: "Effort de raisonnement",
    levels: {
      "provider-default": "Par défaut",
      none: "Aucun",
      minimal: "Minimal",
      low: "Faible",
      medium: "Moyen",
      high: "Élevé",
      xhigh: "Très élevé",
      max: "Maximal",
    },
    descriptions: {
      "provider-default": "Le modèle décide combien réfléchir",
      none: "Répondre sans raisonnement approfondi",
      minimal: "Plus rapide pour les tâches simples",
      low: "Réponses plus rapides et plus légères",
      medium: "Équilibre entre rapidité et soin",
      high: "Réponses plus lentes et plus soignées",
      xhigh: "Réponses très soignées, encore plus lentes",
      max: "Les réponses les plus soignées, et les plus lentes",
    },
  },
  threads: {
    running: (running) => `${number(running)} en cours`,
    working: "En cours",
    title: "Fils de discussion",
    new: "Nouveau fil",
    search: "Rechercher un fil",
    clearSearch: "Effacer la recherche",
    searchLabel: (agent) => `Rechercher dans les fils avec ${agent}`,
    filter: "Filtrer les fils",
    all: "Tous",
    archivedFilter: (archived) => `Archivés ${number(archived)}`,
    archived: "Archivé",
    messageCount: (messages) => count(messages, "message"),
    open: "Tous les fils",
    sharedFilter: (shared) =>
      shared > 0 ? `Partagés avec moi ${number(shared)}` : "Partagés avec moi",
    sharedEmpty: "Les fils que d’autres partagent avec vous apparaissent ici.",
    today: "Aujourd’hui",
    yesterday: "Hier",
    thisWeek: "Cette semaine",
    older: "Plus anciens",
    loadMoreFailed: "Impossible de charger plus de fils. Réessayez.",
    loading: "Chargement…",
    loadMore: "Afficher plus de fils",
    empty: "Aucun fil correspondant.",
    none: "Vos fils avec l’assistant apparaissent ici.",
    untitled: "Fil sans titre",
  },
  time: {
    now: "à l’instant",
    minutes: (minutes) => `${minutes} min`,
    hours: (hours) => `${hours} h`,
    days: (days) => `${days} j`,
  },
  contextMeter: {
    title: "Contexte",
    label: (used, limit) => `Contexte : ${used} sur ${limit} jetons`,
    condensing: "Condensation…",
    condensingLabel: "Condensation de la conversation",
    limit: (limit) =>
      `Les échanges précédents sont condensés à l’approche de ${limit}\u00a0jetons.`,
    near: "Presque plein : les échanges précédents seront bientôt condensés.",
    over: "Plein : les échanges précédents sont condensés avant la prochaine réponse.",
    thisModel: "Ce modèle",
    breakdown: "Ce qu’utilise la conversation",
    parts: {
      system: "Instructions de Sixb",
      instructions: "Instructions du projet",
      memory: "Mémoire",
      skills: "Compétences",
      ontology: "Ontologie",
      tools: "Outils",
      summary: "Résumé des échanges précédents",
      messages: "Messages",
      toolResults: "Résultats d’outils",
      files: "Fichiers et images",
    },
    free: "Espace libre",
    reserved: "Réservé à la réponse",
    cached: "Lu depuis le cache",
    lastCondensed: "Dernière condensation",
    justNow: "à l’instant",
    ago: (time) => `il y a ${time}`,
  },
  transcript: {
    editMessage: "Modifier le message",
    copyMessage: "Copier le message",
    copiedMessage: "Copié",
    showMore: "Afficher plus",
    showLess: "Afficher moins",
    editInfo: "Modifier ce message reprend la conversation à partir d’ici.",
    cancelEdit: "Annuler",
    saveEdit: "Enregistrer",
    condensed: "Conversation condensée",
    condensing: "Condensation de la conversation précédente…",
    condensingLabel: "L’agent condense la conversation précédente",
    condensedFull: "Contexte plein — condensé, puis poursuivi",
    condensingFull: "Contexte plein — condensation avant de poursuivre…",
    working: "L’agent travaille",
    thinking: "Réflexion",
    takingLonger: "Cela prend un peu plus de temps",
    stopped: "Arrêté.",
    stoppedAtLimit: (limit) => `Arrêté après avoir atteint ${limit}.`,
    limitBeforeAnswer: (limit) => `La réponse a atteint ${limit} avant d’aboutir.`,
    turnLimit: "la durée maximale",
    turnLimitOf: (amount, unit) => `la durée maximale de ${count(amount, DURATION_UNITS[unit])}`,
    continue: "Continuer",
    continuing: "Reprise…",
    tryAgain: "Réessayer",
    retry: "Réessayer",
    retrying: "Nouvelle tentative…",
    notStarted: "Je n’ai pas pu commencer à répondre.",
    contextFull:
      "Cette conversation est trop longue pour ce modèle. Ouvrez un nouveau fil, ou choisissez un modèle au contexte plus grand.",
    notFinished: "Je n’ai pas pu terminer cette réponse.",
    interrupted: "La réponse a été interrompue avant la fin.",
    reconnecting: "Connexion perdue — reconnexion…",
    reconnectingLabel: "Reconnexion au flux de l’agent",
  },
  diagnostics: {
    step_limit_reached:
      "J’ai atteint la limite d’étapes avant de produire une réponse finale. Il suffit de me demander de continuer pour reprendre ce travail.",
    output_limit_reached:
      "J’ai manqué de place pour terminer cette réponse. Il suffit de me demander de continuer, ou de baisser le niveau de raisonnement.",
    workspace_not_saved: "Les fichiers n’ont pas pu être enregistrés à la fin de cette réponse.",
    unknown: "Un problème est survenu pendant cette réponse.",
  },
  activity: {
    fullOutput: "Sortie complète",
    savedOutputName: (tool, extension) => `sortie ${tool}${extension}`,
    thinking: "Réflexion",
    working: "Travail en cours",
    workingThroughIt: "Analyse en cours",
    closerLook: "Examen approfondi",
    checkingDetails: "Vérification des détails",
    stillWorking: "Toujours en cours",
    still: (label) => `Toujours en cours : ${lowercaseFirst(label)}`,
    using: (tool) => `Utilisation de ${tool}`,
    messagingAgent: "Message à un sous-agent",
    messagingNamedAgent: (key) => `Message à ${key}`,
    toldAgent: (key, text) => `Message à ${key} : ${text}`,
    toldAgentShort: (key) => `Message envoyé à ${key}`,
    answeredAgent: (key, text) => `Réponse à ${key} : ${text}`,
    answeredAgentShort: (key) => `Réponse envoyée à ${key}`,
    agentAsks: (key, text) => `${key} demande : ${text}`,
    messageAgentFailed: (key) => `Impossible d’envoyer un message à ${key}`,
    reasoning: "Raisonnement",
    steps: (steps) => count(steps, "étape"),
    latest: "Dernières étapes",
    searchFailedHint: "La recherche web a échoué. Voir le détail du travail.",
    noSources: "Aucune source trouvée.",
    running: "en cours",
    input: "Entrée",
    output: "Sortie",
    details: "Détails",
    toolFailed: "L’appel de l’outil a échoué.",
  },
  delegation: {
    card: (title) => `Sous-agent : ${title}`,
    group: "Sous-agents de cette réponse",
    count: (agents) => count(agents, "sous-agent"),
    working: (agents) => `${number(agents)} en cours`,
    waitingOn: (agents, name) =>
      `${number(agents)} ${plural("fr", agents, { one: "attend", other: "attendent" })} ${name}`,
    waitingOthers: (agents) => `${number(agents)} en attente`,
    later: (agents) =>
      `${number(agents)} ${plural("fr", agents, { one: "reprendra", other: "reprendront" })} plus tard`,
    done: (agents) =>
      `${number(agents)} ${plural("fr", agents, { one: "terminé", other: "terminés" })}`,
    failed: (agents) => `${number(agents)} en échec`,
    stopped: (agents) =>
      `${number(agents)} ${plural("fr", agents, { one: "arrêté", other: "arrêtés" })}`,
    states: {
      starting: "Démarrage…",
      working: "En cours…",
      asking: "Pose une question à l’agent",
      approval: "En attente de votre approbation",
      approvalOther: (name) => `En attente de l’approbation de ${name}`,
      approvalAnyone: "En attente d’approbation",
      answer: "En attente de votre réponse",
      answerAnyone: "En attente d’une réponse",
      resume: "Décidé · reprendra quand l’agent continuera",
      done: "Terminé",
      failed: "Échec",
      stopped: "Arrêté",
      stopping: "Arrêt en cours…",
      ended: {
        superseded: "N’a pas repris · un nouveau message est passé avant",
        expired: "N’a pas repris · la demande a expiré",
        stopped: "N’a pas repris · la réponse a été arrêtée",
        replaced: "Remplacé par un sous-agent plus récent",
      },
      timeout: "Temps écoulé",
      unknown: "Délégué",
    },
    noAnswer: "Il a continué sans réponse, une fois l’approbation décidée.",
    close: "Fermer",
    viewRequest: "Voir sa demande plus bas",
    stepsLater: "En cours. Ses étapes s’afficheront ici une fois terminé.",
    stop: "Arrêter",
    stopLabel: (title) => `Arrêter ${title}`,
    stopFailed: "Impossible de l’arrêter. Réessayez.",
    made: "Fichiers produits",
    given: "Fichiers reçus",
    continued: {
      approval: "A repris après la décision",
      answer: "A repris avec la réponse",
    },
    noWork: "Rien à afficher pour l’instant.",
    loadingWork: "Chargement de son travail…",
    loadFailed: "Impossible de charger son travail.",
    elsewhere: "Son travail se trouve dans la conversation d’origine.",
    tiers: { light: "Rapide", standard: "Équilibré", heavy: "Approfondi" },
    seconds: (seconds) => `${number(seconds)} s`,
    minutes: (minutes, seconds) =>
      seconds === 0 ? `${number(minutes)} min` : `${number(minutes)} min ${number(seconds)} s`,
    hours: (hours, minutes) => `${number(hours)} h ${number(minutes)} min`,
    delegating: (key) => `Délégation à ${key}`,
    delegated: (key) => `Délégué à ${key}`,
    delegatingCount: (agents) =>
      agents === 1 ? "Délégation à un sous-agent" : `Délégation à ${count(agents, "sous-agent")}`,
    spawnFailed: (key) => `Impossible de déléguer à ${key}`,
    waitingFor: (key) => `En attente de ${key}`,
    waitingForCount: (agents) => `En attente de ${count(agents, "sous-agent")}`,
    heardFrom: (key) => `Réponse de ${key}`,
    heardFromCount: (agents) => `Réponses de ${count(agents, "sous-agent")}`,
    waitFailed: "Impossible d’attendre les sous-agents",
    stoppingAgent: (key) => `Arrêt de ${key}`,
    stoppedAgent: (key) => `${key} arrêté`,
    stopAgentFailed: (key) => `Impossible d’arrêter ${key}`,
    line: {
      names: (names) =>
        names.length <= 1
          ? (names[0] ?? "")
          : names.length <= 3
            ? `${names.slice(0, -1).join(", ")} et ${names.at(-1)}`
            : `${names.slice(0, 2).join(", ")} et ${number(names.length - 2)} autres`,
      starting: (agents) => (agents === 1 ? "démarre" : "démarrent"),
      working: (agents) => (agents === 1 ? "travaille" : "travaillent"),
      asking: (agents) => (agents === 1 ? "interroge l’agent" : "interrogent l’agent"),
      approval: (agents) =>
        agents === 1 ? "attend votre approbation" : "attendent votre approbation",
      answer: (agents) =>
        agents === 1 ? "a une question pour vous" : "ont une question pour vous",
      waitingOn: (agents, name) => `${agents === 1 ? "attend" : "attendent"} ${name}`,
      waiting: (agents) => (agents === 1 ? "attend" : "attendent"),
      later: (agents) => (agents === 1 ? "reprendra plus tard" : "reprendront plus tard"),
      done: (agents) => (agents === 1 ? "a terminé" : "ont terminé"),
      failed: (agents) => (agents === 1 ? "n’a pas pu terminer" : "n’ont pas pu terminer"),
      stopped: (agents) => (agents === 1 ? "a été arrêté" : "ont été arrêtés"),
    },
    panel: (agents) => count(agents, "sous-agent"),
    back: "Tous les sous-agents",
    task: "Sa tâche",
    open: (names) => `Ouvrir ${names}`,
    askedAgent: (question) => `Question à l’agent : ${question}`,
  },
  web: {
    searching: "Recherche sur le web",
    searched: "Recherche web effectuée",
    searchFailed: "Échec de la recherche web",
    searchError: "La recherche n’a pas pu aboutir.",
    reviewingResults: "Analyse des résultats web",
    continuingAfterFailure: "Poursuite après l’échec d’une recherche web",
    results: (results) => count(results, "résultat"),
    webPage: "page web",
    reading: (domain) => `Lecture : ${domain}`,
    asking: (domain) => `Question à ${domain}`,
    read: (domain) => `Page consultée : ${domain}`,
    reviewing: (domain) => `Analyse : ${domain}`,
    readFailed: (domain) => `Lecture impossible : ${domain}`,
    pageError: "La page n’a pas pu être lue.",
    redirectedTo: (domain) => `Redirigé vers ${domain}`,
    answerFailed: "Aucune réponse n’a été obtenue. Voici le début de la page.",
    answerTruncated: "La réponse a atteint sa longueur maximale et peut être incomplète.",
    truncated: "tronqué",
    noPageText: "Aucun texte n’a été récupéré sur cette page.",
    openPage: "Ouvrir la page",
    newTab: " (s’ouvre dans un nouvel onglet)",
    sources: "Sources de la recherche web",
    sourcesFound: (sources) =>
      `${count(sources, "source")} ${plural("fr", sources, { one: "trouvée", other: "trouvées" })}`,
    viewSource: (title, domain) => `Voir la source : ${title} (${domain})`,
    closeSource: "Fermer l’aperçu de la source",
    openSource: "Ouvrir la source",
    moreSources: (more) => `Afficher ${count(more, "autre source", "autres sources")}`,
    moreSourcesChip: (more) => `+${count(more, "source")}`,
  },
  modelMedia: {
    from: (names) => `À partir de ${names}`,
    openImage: "Ouvrir l’image",
    play: "Lire",
    pause: "Pause",
    expired: "Ce résultat n’est plus disponible.",
    more: "Afficher plus",
    less: "Afficher moins",
  },
  viewFile: {
    title: (name) => (name ? `${name} consulté` : "Fichier consulté"),
    running: (name) => (name ? `Consultation de ${name}` : "Consultation d’un fichier"),
    failed: (name) =>
      name ? `Impossible de consulter ${name}` : "Impossible de consulter le fichier",
    open: (name) => `Ouvrir ${name}`,
  },
  questions: {
    card: (count) => (count === 1 ? "La question de l’agent" : "Les questions de l’agent"),
    asked: "Vous a demandé",
    waiting: "En attente d’une réponse",
    running: "Vous pose une question",
    send: "Envoyer la réponse",
    sending: "Envoi…",
    pickAny: "Plusieurs choix possibles",
    typeAnswer: "Saisir une réponse",
    typeOther: "Ou saisir une autre réponse",
    somethingElse: "Autre chose…",
    next: "Question suivante",
    back: "Question précédente",
    step: (step, total) => `Question ${step} sur ${total}`,
    dismiss: "Répondre dans la conversation",
  },
  edit: {
    title: (name) => (name ? `${name} modifié` : "Fichier modifié"),
    running: (name) => (name ? `Modification de ${name}` : "Modification d’un fichier"),
    failed: (name) =>
      name ? `Impossible de modifier ${name}` : "Impossible de modifier le fichier",
  },
  write: {
    created: (name) => (name ? `${name} créé` : "Fichier créé"),
    replaced: (name) => (name ? `${name} réécrit` : "Fichier réécrit"),
    running: (name) => (name ? `Écriture de ${name}` : "Écriture d’un fichier"),
    failed: (name) => (name ? `Impossible d’écrire ${name}` : "Impossible d’écrire le fichier"),
    lines: (lines) => count(lines, "ligne"),
  },
  read: {
    file: {
      title: (name) => (name ? `${name} lu` : "Fichier lu"),
      running: (name) => (name ? `Lecture de ${name}` : "Lecture d’un fichier"),
      failed: (name) => (name ? `Impossible de lire ${name}` : "Impossible de lire le fichier"),
    },
    reference: {
      title: (name) => `Référence ${quoted(name)} consultée`,
      running: (name) => `Consultation de la référence ${quoted(name)}`,
      failed: (name) => `Impossible de lire la référence ${quoted(name)}`,
    },
    guide: {
      title: (name) => `Guide ${quoted(name)} consulté`,
      running: (name) => `Consultation du guide ${quoted(name)}`,
      failed: (name) => `Impossible de lire le guide ${quoted(name)}`,
    },
    directory: {
      title: (name) => (name ? `Contenu de ${name} listé` : "Dossier listé"),
      running: (name) => (name ? `Liste du contenu de ${name}` : "Liste d’un dossier"),
      failed: (name) => (name ? `Impossible de lister ${name}` : "Impossible de lister le dossier"),
    },
    entries: (entries) => count(entries, "élément"),
    memory: {
      title: (project) => (project ? "Mémoire du projet consultée" : "Mémoire consultée"),
      running: (project) =>
        project ? "Consultation de la mémoire du projet" : "Consultation de la mémoire",
      failed: (project) =>
        project ? "Impossible de lire la mémoire du projet" : "Impossible de lire la mémoire",
    },
    error: "Le fichier n’a pas pu être lu.",
    emptyFile: "Ce fichier est vide.",
    noContent: "Aucun contenu n’a été renvoyé.",
    empty: "vide",
    line: (line) => `ligne ${number(line)}`,
    lines: (start, end) => `lignes ${number(start)} à ${number(end)}`,
    moreAvailable: (range) => `${range} · suite disponible`,
  },
  search: {
    found: (files) =>
      files === 0 ? "Aucun fichier trouvé" : count(files, "fichier trouvé", "fichiers trouvés"),
    foundMore: (files) => `Plus de ${number(files)} fichiers trouvés`,
    looked: "Fichiers recherchés",
    looking: "Recherche de fichiers",
    lookFailed: "Impossible de rechercher des fichiers",
    searchedFor: (term) => `Recherche de ${quoted(term)}`,
    searched: "Fichiers parcourus",
    searching: "Recherche dans les fichiers",
    searchFailed: (term) =>
      term ? `Impossible de rechercher ${quoted(term)}` : "Impossible de parcourir les fichiers",
    memory: {
      title: (project) => (project ? "Mémoire du projet parcourue" : "Mémoire parcourue"),
      running: (project) =>
        project ? "Recherche dans la mémoire du projet" : "Recherche dans la mémoire",
      failed: (project) =>
        project
          ? "Impossible de parcourir la mémoire du projet"
          : "Impossible de parcourir la mémoire",
    },
    guide: {
      title: (name) => (name ? `Guide ${quoted(name)} parcouru` : "Guides parcourus"),
      running: (name) =>
        name ? `Recherche dans le guide ${quoted(name)}` : "Recherche dans les guides",
      failed: (name) =>
        name
          ? `Impossible de parcourir le guide ${quoted(name)}`
          : "Impossible de parcourir les guides",
    },
    ontology: {
      title: "Ontologie parcourue",
      running: "Recherche dans l’ontologie",
      failed: "Impossible de parcourir l’ontologie",
    },
    term: (term) => quoted(term),
    files: (files) => (files === 0 ? "aucun fichier" : count(files, "fichier")),
    moreFiles: (files) => `plus de ${number(files)} fichiers`,
    matches: (matches, files) => `${count(matches, "occurrence")} dans ${count(files, "fichier")}`,
    moreMatches: (matches) => `plus de ${number(matches)} occurrences`,
    noMatches: "aucune occurrence",
    moreInFile: (matches) =>
      `${count(matches, "autre occurrence", "autres occurrences")} dans ce fichier`,
    noFiles: "Aucun fichier ne correspond à cette recherche.",
    noLines: "Aucune ligne ne correspond à cette recherche.",
    truncatedFiles: (files) => `Seuls les ${number(files)} premiers fichiers sont listés.`,
    truncatedMatches: (lines) =>
      `Seules les ${number(lines)} premières lignes trouvées sont affichées. D’autres fichiers correspondent.`,
    incomplete:
      "La recherche s’est arrêtée avant d’avoir tout parcouru : certains résultats peuvent manquer.",
    error: "La recherche n’a pas pu s’exécuter.",
    in: (path) => `dans ${path}`,
  },
  bash: {
    preparing: "Préparation d’une commande",
    timedOut: (duration) => `délai de ${duration} dépassé`,
    steps: {
      title: (steps) => count(steps, "étape exécutée", "étapes exécutées"),
      running: (steps) => `Exécution de ${count(steps, "étape")}`,
    },
    skillReference: {
      title: (name) => `Référence ${quoted(name)} consultée`,
      running: (name) => `Consultation de la référence ${quoted(name)}`,
    },
    skillGuide: {
      title: (name) => `Guide ${quoted(name)} consulté`,
      running: (name) => `Consultation du guide ${quoted(name)}`,
    },
    skill: {
      title: "Guide de la compétence consulté",
      running: "Consultation du guide de la compétence",
    },
    writeFile: {
      title: (kind) => `${capitalize(kind)} créé`,
      running: (kind) => `Création d’un ${kind}`,
    },
    fileKinds: {
      html: "fichier HTML",
      json: "fichier JSON",
      markdown: "fichier Markdown",
      data: "fichier de données",
      file: "fichier",
    },
    editFiles: { title: "Fichiers modifiés", running: "Modification de fichiers" },
    searchFiles: { title: "Fichiers parcourus", running: "Recherche dans les fichiers" },
    runTests: { title: "Tests exécutés", running: "Exécution des tests" },
    createFolder: { title: "Dossier créé", running: "Création d’un dossier" },
    copyFiles: { title: "Fichiers copiés", running: "Copie de fichiers" },
    moveFiles: { title: "Fichiers déplacés", running: "Déplacement de fichiers" },
    inspectFiles: { title: "Fichiers examinés", running: "Examen des fichiers" },
    workspaceLocation: {
      title: "Emplacement de l’espace de travail vérifié",
      running: "Vérification de l’emplacement de l’espace de travail",
    },
    readFile: { title: "Fichier lu", running: "Lecture d’un fichier" },
    command: { title: "Commande exécutée", running: "Exécution d’une commande" },
    help: {
      title: (subject) => `Aide consultée : ${subject}`,
      running: (subject) => `Consultation de l’aide : ${subject}`,
    },
    helpSubjects: {
      objects: "utilisation des données du projet",
      ontology: "modèle de données du projet",
      telemetry: "utilisation des mesures",
      actions: "actions disponibles",
      workflows: "workflows disponibles",
      files: "utilisation des fichiers",
      project: "informations du projet",
      other: "opérations disponibles",
    },
    version: { title: "Version de Sixb vérifiée", running: "Vérification de la version de Sixb" },
    doctor: {
      title: "Environnement de l’agent vérifié",
      running: "Vérification de l’environnement de l’agent",
    },
    runContext: { title: "Contexte d’exécution lu", running: "Lecture du contexte d’exécution" },
    history: {
      title: "Conversation précédente relue",
      running: "Lecture de la conversation précédente",
    },
    historyMessage: {
      title: (seq) => `Message ${seq} relu`,
      running: (seq) => `Lecture du message ${seq}`,
    },
    historySearch: {
      title: "Recherche effectuée dans vos conversations précédentes",
      running: "Recherche dans vos conversations précédentes",
    },
    historyQuery: (text) => quoted(text),
    earlierConversation: {
      title: "Une conversation précédente relue",
      running: "Lecture d’une conversation précédente",
    },
    earlierMessage: {
      title: (seq) => `Message ${seq} d’une conversation précédente relu`,
      running: (seq) => `Lecture du message ${seq} d’une conversation précédente`,
    },
    ontology: { title: "Ontologie explorée", running: "Exploration de l’ontologie" },
    objectType: {
      title: (type) => (type ? `Type ${quoted(type)} examiné` : "Type d’objet examiné"),
      running: (type) => (type ? `Examen du type ${quoted(type)}` : "Examen d’un type d’objet"),
    },
    inspectObject: {
      title: (object) => (object ? `Objet ${object} examiné` : "Objet examiné"),
      running: (object) => (object ? `Examen de l’objet ${object}` : "Examen d’un objet"),
    },
    queriedObjects: "Objets recherchés",
    foundObjects: (found, type) =>
      type
        ? `${count(found, "résultat")} dans ${quoted(type)}`
        : `${count(found, "objet")} ${plural("fr", found, { one: "trouvé", other: "trouvés" })}`,
    lookingUp: (type) => (type ? `Recherche dans ${quoted(type)}` : "Recherche d’objets"),
    queryExample: {
      title: "Exemple de requête consulté",
      running: "Consultation d’un exemple de requête",
    },
    countObjects: {
      title: (type) => (type ? `Objets ${quoted(type)} comptés` : "Objets comptés"),
      running: (type) => (type ? `Comptage des objets ${quoted(type)}` : "Comptage des objets"),
    },
    exists: { title: "Correspondances vérifiées", running: "Vérification des correspondances" },
    facets: { title: "Données ventilées", running: "Ventilation des données" },
    links: {
      title: (object) => (object ? `Liens de ${object} consultés` : "Liens de l’objet consultés"),
      running: (object) =>
        object ? `Lecture des liens de ${object}` : "Lecture des liens de l’objet",
    },
    latestTelemetry: {
      title: (property) =>
        property ? `Dernière valeur de ${quoted(property)} lue` : "Dernière mesure lue",
      running: (property) =>
        property
          ? `Lecture de la dernière valeur de ${quoted(property)}`
          : "Lecture de la dernière mesure",
    },
    telemetryHistory: {
      title: (property) =>
        property ? `Historique de ${quoted(property)} lu` : "Historique des mesures lu",
      running: (property) =>
        property
          ? `Lecture de l’historique de ${quoted(property)}`
          : "Lecture de l’historique des mesures",
    },
    telemetryQuery: {
      title: "Séries de mesures comparées",
      running: "Comparaison des séries de mesures",
    },
    listActions: {
      title: "Actions disponibles listées",
      running: "Récupération des actions disponibles",
    },
    inspectAction: {
      title: (action) => (action ? `Action ${quoted(action)} examinée` : "Action examinée"),
      running: (action) =>
        action ? `Examen de l’action ${quoted(action)}` : "Examen d’une action",
    },
    heldForApproval: "En attente d’approbation",
    requestAction: {
      title: (action) =>
        action ? `Action ${quoted(action)} exécutée` : "Action demandée exécutée",
      running: (action) =>
        action ? `Exécution de l’action ${quoted(action)}` : "Exécution de l’action demandée",
    },
    actionRun: {
      checked: "Exécution d’action vérifiée",
      checking: "Vérification de l’exécution de l’action",
      succeeded: (action) => (action ? `Action ${quoted(action)} réussie` : "Action réussie"),
      failed: (action) => (action ? `Échec de l’action ${quoted(action)}` : "Échec de l’action"),
      simulatedWriteback: "écriture en retour simulée",
    },
    listActionRuns: {
      title: "Exécutions d’actions listées",
      running: "Récupération des exécutions d’actions",
    },
    listWorkflows: { title: "Workflows listés", running: "Récupération des workflows" },
    inspectWorkflow: {
      title: (workflow) => (workflow ? `Workflow ${quoted(workflow)} examiné` : "Workflow examiné"),
      running: (workflow) =>
        workflow ? `Examen du workflow ${quoted(workflow)}` : "Examen d’un workflow",
    },
    startWorkflow: {
      title: (workflow) =>
        workflow ? `Workflow ${quoted(workflow)} lancé` : "Workflow demandé lancé",
      running: (workflow) =>
        workflow ? `Lancement du workflow ${quoted(workflow)}` : "Lancement du workflow demandé",
    },
    listWorkflowRuns: {
      title: "Exécutions de workflows listées",
      running: "Récupération des exécutions de workflows",
    },
    workflowRun: {
      title: "Exécution de workflow vérifiée",
      running: "Vérification d’une exécution de workflow",
    },
    listDatasets: {
      title: "Jeux de données listés",
      running: "Récupération des jeux de données",
    },
    inspectDataset: {
      title: (dataset) =>
        dataset ? `Jeu de données ${quoted(dataset)} examiné` : "Jeu de données examiné",
      running: (dataset) =>
        dataset ? `Examen du jeu de données ${quoted(dataset)}` : "Examen d’un jeu de données",
    },
    datasetVersions: {
      title: (dataset) =>
        dataset ? `Versions de ${quoted(dataset)} listées` : "Versions d’un jeu de données listées",
      running: (dataset) =>
        dataset
          ? `Récupération des versions de ${quoted(dataset)}`
          : "Récupération des versions d’un jeu de données",
    },
    datasetRows: {
      title: (dataset) =>
        dataset ? `Lignes de ${quoted(dataset)} lues` : "Lignes d’un jeu de données lues",
      running: (dataset) =>
        dataset
          ? `Lecture des lignes de ${quoted(dataset)}`
          : "Lecture des lignes d’un jeu de données",
    },
    listSyncs: { title: "Synchronisations listées", running: "Récupération des synchronisations" },
    inspectSync: {
      title: (sync) =>
        sync ? `Synchronisation ${quoted(sync)} examinée` : "Synchronisation examinée",
      running: (sync) =>
        sync ? `Examen de la synchronisation ${quoted(sync)}` : "Examen d’une synchronisation",
    },
    listSyncRuns: {
      title: "Exécutions de synchronisations listées",
      running: "Récupération des exécutions de synchronisations",
    },
    listPipelines: { title: "Pipelines listés", running: "Récupération des pipelines" },
    inspectPipeline: {
      title: (pipeline) => (pipeline ? `Pipeline ${quoted(pipeline)} examiné` : "Pipeline examiné"),
      running: (pipeline) =>
        pipeline ? `Examen du pipeline ${quoted(pipeline)}` : "Examen d’un pipeline",
    },
    listPipelineRuns: {
      title: "Exécutions de pipelines listées",
      running: "Récupération des exécutions de pipelines",
    },
    pipelineRun: {
      title: "Exécution de pipeline vérifiée",
      running: "Vérification d’une exécution de pipeline",
    },
    upload: { title: "Fichier téléversé", running: "Téléversement d’un fichier" },
    download: { title: "Fichier téléchargé", running: "Téléchargement d’un fichier" },
    checkArtifact: { title: "Artefact vérifié", running: "Vérification d’un artefact" },
    lookUpArtifacts: { title: "Artefacts consultés", running: "Consultation des artefacts" },
    models: {
      title: "Modèles disponibles consultés",
      running: "Consultation des modèles disponibles",
    },
    askModel: { title: "Autre modèle consulté", running: "Consultation d’un autre modèle" },
    makeImage: {
      title: (images) => (images > 1 ? `${images} images créées` : "Image créée"),
      running: (images) => (images > 1 ? `Création de ${images} images` : "Création d’une image"),
    },
    editImage: {
      title: (images) => (images > 1 ? `${images} versions d’une image créées` : "Image modifiée"),
      running: (images) =>
        images > 1 ? `Création de ${images} versions d’une image` : "Modification d’une image",
    },
    makeSpeech: { title: "Clip vocal créé", running: "Création d’un clip vocal" },
    transcribe: { title: "Audio transcrit", running: "Transcription de l’audio" },
    reopenCall: {
      title: "Résultat précédent ouvert",
      running: "Ouverture d’un résultat précédent",
    },
    project: {
      title: "Informations du projet consultées",
      running: "Lecture des informations du projet",
    },
    api: { title: "API Sixb appelée", running: "Appel de l’API Sixb" },
    sixbCommand: { title: "Commande Sixb exécutée", running: "Exécution d’une commande Sixb" },
    memorySave: {
      title: (project) =>
        project ? "Enregistré dans la mémoire du projet" : "Enregistré en mémoire",
      running: (project) =>
        project ? "Enregistrement dans la mémoire du projet" : "Enregistrement en mémoire",
    },
    memorySaveFailed: {
      title: (project) =>
        project
          ? "Impossible d’enregistrer dans la mémoire du projet"
          : "Impossible d’enregistrer en mémoire",
      running: (project) =>
        project ? "Enregistrement dans la mémoire du projet" : "Enregistrement en mémoire",
    },
    memoryPull: { title: "Mémoire vérifiée", running: "Vérification de la mémoire" },
    memoryConflict: {
      title: (project) =>
        project ? "Mémoire du projet plus récente à fusionner" : "Mémoire plus récente à fusionner",
      running: (project) =>
        project ? "Enregistrement dans la mémoire du projet" : "Enregistrement en mémoire",
    },
    memoryRead: {
      title: (project) => (project ? "Mémoire du projet consultée" : "Mémoire consultée"),
      running: (project) =>
        project ? "Consultation de la mémoire du projet" : "Consultation de la mémoire",
    },
    memoryEdit: {
      title: (project) => (project ? "Mémoire du projet mise à jour" : "Mémoire mise à jour"),
      running: (project) =>
        project ? "Mise à jour de la mémoire du projet" : "Mise à jour de la mémoire",
    },
    counts: {
      objectTypes: (types) => count(types, "type d’objet", "types d’objets"),
      objects: (objects) => count(objects, "objet"),
      links: (links) => count(links, "lien"),
      points: (points) => count(points, "point"),
      actions: (actions) => count(actions, "action"),
      runs: (runs) => count(runs, "exécution"),
      workflows: (workflows) => count(workflows, "workflow"),
      series: (series) => count(series, "série"),
      properties: (properties) => count(properties, "propriété"),
    },
    number: (value) => number(value),
    yes: "Oui",
    no: "Non",
    queued: "en file d’attente",
    statuses: {
      queued: "en file d’attente",
      running: "en cours",
      succeeded: "réussie",
      failed: "en échec",
      cancelled: "annulée",
    },
    moreLines: (lines) => `… ${count(lines, "ligne supplémentaire", "lignes supplémentaires")}`,
  },
  results: {
    noMatchingObjects: "Aucun objet correspondant.",
    noEarlierConversations: "Aucune conversation précédente ne correspond.",
    untitledConversation: "Conversation sans titre",
    sharedConversation: "Partagée",
    noBreakdown: "Aucune ventilation disponible.",
    noReadings: "Aucune mesure.",
    noSeries: "Aucune série renvoyée.",
    series: (index) => `Série ${index}`,
    properties: "Propriétés",
    links: "Liens",
    actions: "Actions",
    queuedAgo: (time) => `en file d’attente (${time})`,
    startedAgo: (time) => `démarrée (${time})`,
    finishedAgo: (time) => `terminée (${time})`,
    onSubject: (subject) => `sur ${subject}`,
    actionFailed: "L’action a échoué.",
    writebackSimulated: "Écriture en retour simulée",
    inputs: "Paramètres",
    noOutput: "Aucune sortie.",
    outputTruncated: "Sortie tronquée.",
    noItems: "Aucun élément renvoyé.",
    item: (index) => `Élément ${index}`,
    low: (value) => `min. ${value}`,
    high: (value) => `max. ${value}`,
    showing: (shown, total) => `${number(shown)} sur ${number(total)}`,
    results: (results) => count(results, "résultat"),
    moreAvailable: "suite disponible",
    items: (items) => count(items, "élément"),
    value: "valeur",
    command: "Commande",
    output: "Sortie",
    error: "Erreur",
    details: "Détails",
    viewRaw: "Voir la sortie brute",
    hideRaw: "Masquer la sortie brute",
    commandFailed: "La commande a échoué.",
  },
  artifacts: {
    dialogTitle: "Artefact",
    dialogDescription: "Afficher un artefact ou un fichier de cette conversation.",
    canvasDescription:
      "Afficher un artefact ou un fichier tout en continuant d’utiliser l’assistant.",
    list: (total) =>
      total === 1
        ? "1 artefact dans cette conversation"
        : `${number(total)} artefacts dans cette conversation`,
    all: "Tous les artefacts",
    publishing: (title) => (title ? `Publication de ${title}` : "Publication d’un artefact"),
    published: (title) => (title ? `${title} publié` : "Artefact publié"),
    publishRan: (title) => (title ? `Publication lancée pour ${title}` : "Publication lancée"),
    publishFailed: (title) =>
      title ? `Impossible de publier ${title}` : "Impossible de publier l’artefact",
    updating: (title) => (title ? `Mise à jour de ${title}` : "Mise à jour d’un artefact"),
    updated: (title) => (title ? `${title} mis à jour` : "Artefact mis à jour"),
    updateFailed: (title) =>
      title ? `Impossible de mettre à jour ${title}` : "Impossible de mettre à jour l’artefact",
    opening: (title) => (title ? `Ouverture de ${title}` : "Ouverture d’un artefact"),
    opened: (title) => (title ? `${title} ouvert` : "Artefact ouvert"),
    openFailed: (title) =>
      title ? `Impossible d’ouvrir ${title}` : "Impossible d’ouvrir l’artefact",
    changed: "Mis à jour",
    open: (title) => `Ouvrir ${title}`,
    cards: "Publié dans cette réponse",
    close: "Fermer",
    tabs: "Artefacts ouverts",
    closeTab: (title) => `Fermer ${title}`,
    add: "En ouvrir un autre",
    inConversation: "Dans cette conversation",
  },
  memory: {
    saved: (project) =>
      project ? "Enregistré dans la mémoire du projet" : "Enregistré en mémoire",
  },
  sandbox: {
    title: "L’agent a été interrompu",
    description: "Son travail s’est arrêté avant d’être enregistré.",
    recreateFailed: "Impossible de repartir de zéro. Rechargez la page et réessayez.",
    recreating: "Préparation…",
    startFresh: "Repartir sans les fichiers",
    confirmTitle: "Repartir sans les fichiers ?",
    confirmDescription:
      "L’agent continuera sans les fichiers créés dans cette conversation. Vos messages et les pièces jointes publiées restent disponibles.",
    cancel: "Annuler",
    create: "Repartir de zéro",
    ownerOnly: (owner) =>
      `${owner} est la seule personne à pouvoir choisir comment cette conversation continue.`,
    resume: "Reprendre où il s’était arrêté",
    resuming: "Reprise…",
    resumeHint: "Ses fichiers sont conservés, mais sa dernière modification peut être inachevée.",
    resumeFailed:
      "Impossible de reprendre où il s’était arrêté. Rechargez la page et réessayez, ou repartez sans les fichiers.",
    answeredTitle: "Que faire des fichiers",
    answeredDescription:
      "La réponse ci-dessus est complète. Continuez avec les fichiers tels quels, ou repartez sans eux.",
    keepFiles: "Continuer avec ces fichiers",
    keepingFiles: "Reprise…",
  },
  background: {
    card: (command) => `Commande en arrière-plan : ${command}`,
    starting: "Démarrage en arrière-plan",
    running: "En cours",
    waiting: "l’agent l’attend",
    reading: "l’agent la lit",
    stopping: "Arrêt…",
    exited: (code) => (code === 0 ? "Terminée · code 0" : `Échec · code de sortie ${code}`),
    stopped: "Arrêtée",
    stoppedWithTurn: "Arrêtée à la fin de son tour",
    stoppedWithSixb: "Arrêtée à la fermeture de sixb",
    unknown: "En cours à la dernière lecture",
    unreachable: "En cours à la dernière lecture · sixb y est fermé",
    stop: "Arrêter",
    stopHint: "L’arrêter, avec tout ce qu’elle a lancé",
    stopFailed: "Impossible de l’arrêter : elle est peut-être terminée. Réessayez.",
    output: "Sortie",
    lines: (lines) => count(lines, "ligne"),
    earlierOutput: (path) => `La sortie précédente est dans ${path}`,
    rows: {
      start: {
        title: "Commande lancée en arrière-plan",
        running: "Lancement d’une commande en arrière-plan",
      },
      read: {
        title: "Commande en arrière-plan consultée",
        running: "Consultation d’une commande en arrière-plan",
      },
      wait: {
        title: "Commande en arrière-plan attendue",
        running: "Attente d’une commande en arrière-plan",
      },
      stop: {
        title: "Commande en arrière-plan arrêtée",
        running: "Arrêt d’une commande en arrière-plan",
      },
    },
  },
  computer: {
    online: "disponible",
    offline: "indisponible",
    folderUnavailable: (folder, computer) =>
      `${folder} n’est pas disponible sur ${computer} pour le moment. Ouvrez Sixb dessus pour continuer, ou continuez dans le cloud.`,
    messageWaiting: (folder, computer) =>
      `Votre message attend ${folder} sur ${computer}. Ouvrez Sixb dessus, ou continuez dans le cloud.`,
    noFolder:
      "Cette conversation n’a pas encore de dossier. Choisissez-en un dans le menu en haut, ou continuez dans le cloud.",
    offlineHere: (folder) =>
      `Les messages de l’app ne s’exécutent pas encore dans ${folder} sur cet ordinateur.`,
    runHere: "Les exécuter ici",
    placeTitle: "Où cette conversation s’exécute",
    placeChip: (place, status) =>
      `S’exécute dans ${place}${status ? `, ${status}` : ""}. Changer l’emplacement`,
    noFolderChip: "Pas encore de dossier. Choisir où cette conversation s’exécute",
    cloud: "Cloud",
    cloudDescription: "Tourne même quand vos ordinateurs sont éteints",
    thisComputer: "Cet ordinateur",
    checkingComputers: "Recherche d’ordinateurs connectés…",
    noComputers:
      "Aucun de vos ordinateurs n’est connecté. Ouvrez Sixb sur l’un d’eux pour y déplacer cette conversation.",
    offlineLabel: "Hors ligne",
    offlineMenuHint:
      "Indisponible pour le moment. Les messages l’attendent, ou choisissez un autre emplacement.",
    chooseFolder: "Choisir un dossier…",
    chooseFolderShort: "Choisir un dossier",
    forgetFolder: (folder) => `Ne plus exécuter les messages dans ${folder}`,
    waitingFor: (computer) => `En attente de ${computer}`,
    continueInCloud: "Continuer dans le cloud",
    moving: "Déplacement…",
    moveFailed: "Impossible de la déplacer vers le cloud. Réessayez.",
    moveSwitchFailed: "Impossible de changer où cette conversation s’exécute. Réessayez.",
    moveBusy:
      "Une réponse est en cours ou attend une approbation. Arrêtez-la ou répondez à la demande, puis réessayez.",
    moveWhileRunning:
      "Une réponse est en cours. Arrêtez-la ou laissez-la se terminer pour déplacer cette conversation.",
    moveWhileApproval:
      "Une demande attend une approbation. Vous pourrez déplacer cette conversation une fois la demande décidée.",
    confirmTitle: "Exécuter votre message en attente dans le cloud ?",
    confirmDescription: (folder) =>
      folder
        ? `Dans le cloud, l’agent ne verra pas les fichiers de ${folder}. Vous pourrez y ramener la conversation dès que ${folder} sera de nouveau disponible.`
        : "Dans le cloud, l’agent ne verra pas les fichiers de l’ordinateur. Vous pourrez y ramener la conversation dès qu’il sera de nouveau disponible.",
    confirmAction: "Exécuter dans le cloud",
    cancel: "Annuler",
    placeOn: (folder, computer) => `${folder} sur ${computer}`,
    cloudPlace: "le cloud",
    movedToCloud: (from) =>
      from
        ? `Déplacée vers le cloud. Les fichiers de ${from} restent sur place.`
        : "Déplacée vers le cloud. Les fichiers de l’ordinateur restent sur place.",
    movedToFolder: (place) => `Déplacée vers ${place}. Les fichiers du cloud restent sur place.`,
    movedToComputer: (owner) =>
      `Déplacée vers ${owner ? `l’ordinateur ${ofName(owner)}` : "l’ordinateur"}. Les fichiers du cloud restent sur place.`,
    movedBetweenFolders: (folder, from) =>
      `Déplacée de ${from} vers ${folder}. Les fichiers de ${from} restent sur place.`,
    movedElsewhere: (place) =>
      `Déplacée vers ${place ?? "un autre dossier"}. Les fichiers d’avant restent où ils étaient.`,
    continuedIn: (place) =>
      `Poursuivie dans ${place}. Les fichiers de la conversation d’origine restent avec elle.`,
    continuedOnComputer: (owner) =>
      `Poursuivie sur ${owner ? `l’ordinateur ${ofName(owner)}` : "l’ordinateur"}. Les fichiers de la conversation d’origine restent avec elle.`,
  },
  sharing: {
    share: "Partager le fil",
    shareShort: "Partager",
    names: (names) => names.join(", "),
    people: (people) => `${count(people, "personne")} dans ce fil`,
    shareTitle: "Partager le fil",
    peopleTitle: "Personnes dans ce fil",
    description: "Chaque personne ici lit tout le fil et interroge l’agent avec ses propres accès.",
    inThread: "Dans ce fil",
    owner: "Propriétaire",
    you: "Vous",
    remove: (name) => `Retirer ${name}`,
    removeFailed: "Impossible de retirer cette personne. Réessayez.",
    addLabel: "Ajouter des personnes",
    addPlaceholder: "Ajouter des personnes par nom ou e-mail",
    addByEmail: "Ajouter des personnes par e-mail",
    addMore: "Ajouter d’autres personnes",
    addWithGroups: "Ajouter des personnes ou des groupes",
    group: "Groupe",
    suggestions: "Personnes",
    addEmail: (email) => `Ajouter ${email}`,
    invalidEmail: "Saisissez une adresse e-mail, par exemple collegue@example.com.",
    notFound: "Personne dans le projet ne correspond. Saisissez plutôt son e-mail.",
    unstage: (name) => `Ne pas ajouter ${name}`,
    warning:
      "Elles verront tout le fil, maintenant et ensuite, y compris les données que l’agent a lues avec vos accès et qu’elles ne voient pas d’habitude.",
    confirm: (people) => `Partager avec ${count(people, "personne")}`,
    sharing: "Partage…",
    shareRefused:
      "Impossible de les ajouter : chacun doit être un membre actif autre que vous, dans la limite de 50 personnes.",
    shareFailed: "Impossible de partager ce fil.",
    staged: "Personnes à ajouter",
    leave: "Quitter le fil",
    leaveTitle: "Quitter ce fil ?",
    leaveDescription: (owner) =>
      `Vous ne le verrez plus, ni ses nouveaux messages. ${owner} peut vous ajouter à nouveau.`,
    leaveFailed: "Impossible de quitter ce fil. Réessayez.",
    cancel: "Annuler",
    close: "Fermer",
    sharedBy: (owner) => `Fil de ${owner}`,
    onComputer: (owner) => `Tourne sur l’ordinateur ${ofName(owner)} : vous pouvez le suivre ici`,
    answering: (name) => `L’agent répond à ${name}…`,
    continueMine: "Continuer dans mon propre fil",
    continuing: "Copie…",
    continueHint: "Une copie des messages terminés, rien qu’à vous.",
    forkFailed: "Impossible de copier ce fil. Réessayez.",
    sharedWith: (names) =>
      names.length === 1
        ? `Partagé avec ${names[0]}`
        : names.length === 2
          ? `Partagé avec ${names[0]} et ${names[1]}`
          : `Partagé avec ${number(names.length)} personnes`,
    removed: (name) => `${name} ne fait plus partie du fil`,
    left: "Vous avez quitté le fil",
    copied: "Copié dans vos fils",
  },
  approvalModes: {
    title: "Que peut faire l’agent sans demander ?",
    changed: (mode) => `Autorisations : ${mode}`,
    shortcut: "Maj+Tab dans un message vide passe au mode suivant",
    modes: {
      manual: {
        label: "Demander d’abord",
        description: "Vous demande avant chaque action ou workflow.",
      },
      "accept-edits": {
        label: "Modifications permises",
        description:
          "Modifie vos données de lui-même. Demande avant de contacter d’autres systèmes ou de lancer un workflow.",
      },
      auto: {
        label: "Accès complet",
        description: "Lance toutes les actions et tous les workflows sans demander.",
      },
    },
    saveFailed: "Impossible de changer ce que l’agent peut faire. Réessayez.",
  },
  approvals: {
    card: (title) => `Demande d’approbation : ${title}`,
    waitingYou: "En attente de votre approbation",
    waitingOther: (name) => `En attente de ${name}`,
    onlyRequester: (name) =>
      `Cette demande ne peut être approuvée que par ${name} : elle s’exécute avec ses accès.`,
    approve: "Approuver",
    approving: "Approbation…",
    deny: "Refuser",
    denying: "Refus…",
    alwaysAllow: "Toujours autoriser",
    alwaysAllowAll: "Tout autoriser désormais",
    alwaysAllowHint: (mode) =>
      `Approuve cette demande, puis règle cette conversation sur « ${mode} »`,
    alwaysAllowAlso: (others) =>
      others === 1
        ? "Approuve aussi une autre demande en attente dans cette réponse."
        : `Approuve aussi ${number(others)} autres demandes en attente dans cette réponse.`,
    modeRaised: (mode) => `Cette conversation est désormais réglée sur « ${mode} ».`,
    approved: "Approuvé",
    running: "Exécution…",
    failed: "Approuvé, mais en échec",
    notRun: "Approuvé, mais non exécuté",
    authorityLost:
      "La connexion qui l’a demandé a pris fin avant l’exécution. Redemandez à l’agent.",
    denied: "Refusé",
    superseded: "Mis de côté",
    supersededDetail: "Non exécuté : un message plus récent est passé avant.",
    cancelled: "Arrêté",
    cancelledDetail: "La réponse a été arrêtée. Rien n’a été exécuté.",
    expired: "Expiré",
    expiredDetail: (days) => `Personne n’a décidé en ${count(days, "jour")}. Rien n’a été exécuté.`,
    askedForApproval: "Approbation demandée",
    fromSubagent: (name: string) => `De ${name}`,
    effects: {
      ontology: "Ne modifie que des données de cette app",
      writeback: "Met aussi à jour le système d’où vient cet enregistrement",
      external: "Agit aussi en dehors de cette app",
      workflow: (name) => `Démarre le workflow ${quoted(name)}`,
      simulated:
        "Son écriture en retour est simulée sur cette branche : le vrai système n’est pas appelé",
    },
    noInput: "Aucun détail à vérifier",
    stopWaiting: "Ne plus attendre",
    stoppingWaiting: "Arrêt…",
    stopWaitingHint:
      "Met de côté toutes les demandes que cette réponse attend. Elle ne reprendra pas.",
    stopFailed: "Impossible d’arrêter l’attente. Réessayez.",
    resume: {
      retrying: "L’agent reprendra dès que possible.",
      refused: "L’agent n’a pas pu continuer. Envoyez un message pour reprendre d’ici.",
    },
    failures: {
      expired: "Cette demande a expiré avant votre décision. Redemandez à l’agent.",
      decided: "Cette demande a déjà été tranchée.",
      failed: "Impossible d’enregistrer votre décision. Réessayez.",
    },
    composerPlaceholder: "Approuvez ci-dessus, ou répondez",
    setsAside: (name) =>
      `Envoyer maintenant met de côté la demande de ${name} en attente d’approbation.`,
    waitingThreads: (waiting) => `${count(waiting, "fil")} en attente de votre approbation`,
    threadWaiting: "En attente de vous",
  },
  observed: {
    readOnly:
      "Lecture seule. Vous voyez tout ce que l’agent a montré dans cette conversation, quelles que soient vos propres permissions.",
    empty: "Cette conversation n’a aucun message.",
    loadFailed: "Impossible de charger cette conversation.",
    responding: "L’agent répond. Les nouveaux messages apparaissent une fois enregistrés.",
  },
}
