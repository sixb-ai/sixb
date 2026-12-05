import { defineMessages, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of Console › Workflows: the list, a workflow's canvas, a run and its actions. */
export const en = {
  panel: { back: "Back", close: "Close" },
  /** A step named in a sentence: “Classify ticket”. */
  quote: (name: string) => `“${name}”`,
  kinds: {
    start: "Start",
    step: "Step",
    action: "Action",
    intervention: "Review",
    agent: "AI task",
    sleep: "Sleep",
    end: "End",
    workflow: "Workflow",
    forEach: "For each",
  },
  request: {
    open: "Run workflow",
    title: "Run workflow",
    description: (name: string) => `Start a run of ${name} now.`,
    input: "Run input",
    fields: (count: number) => plural("en", count, { one: "1 field", other: `${count} fields` }),
    failed: "The run couldn't be started",
    cancel: "Cancel",
    uploading: "Uploading…",
    requesting: "Starting…",
    submit: "Run workflow",
  },
  review: {
    title: "Review",
    requested: (ago: string) => `Asked ${ago}`,
    loading: "Loading the review…",
    toReview: "To review",
    approve: "Approve",
    reject: "Reject",
    send: "Send answer",
    sending: "Sending…",
    uploading: "Uploading…",
    noFields: "Nothing to fill in: send to go on.",
    answered: "Answered. The run goes on.",
    none: "This review was answered or closed.",
    failed: "The answer couldn't be sent",
    unavailable: "This review can't be answered here",
    changed: "The workflow changed since the run asked for it.",
    unrecordedTitle: "Reviews aren't recorded",
    unrecorded:
      "This project's storage keeps no reviews, so they can't be listed or answered here.",
  },
  list: {
    title: "Workflows",
    description: "What runs on its own, step by step: each workflow, its flow and its runs.",
    count: (count: number) =>
      plural("en", count, { one: "1 workflow", other: `${count} workflows` }),
    search: "Search workflows, folders, steps or inputs…",
    matches: (shown: number, total: number) => `${shown} of ${total} workflows`,
    noneTitle: "No workflows yet",
    noneDescription: "Export a workflow from a file in workflows/ to see it here.",
    noMatchTitle: "No matching workflows",
    noMatchDescription: "Try another name, folder, step or input.",
    removedTitle: "Runs of removed workflows",
    removedDescription:
      "A deploy removed these workflows while runs were in progress. Open a run to cancel it.",
  },
  card: {
    steps: (count: number) => plural("en", count, { one: "1 step", other: `${count} steps` }),
    triggers: (count: number) =>
      plural("en", count, { one: "1 trigger", other: `${count} triggers` }),
    latestRun: (when: string) => `Latest run ${when}`,
    noRuns: "No runs yet",
  },
  when: {
    queued: (ago: string) => `queued ${ago}`,
    started: (ago: string) => `started ${ago}`,
    waiting: (ago: string) => `waiting since ${ago}`,
    finished: (ago: string) => `finished ${ago}`,
  },
  concurrency: {
    /** "One run at a time per key", "Up to 3 runs at a time". */
    limit: (limit: number, keyed: boolean) =>
      limit === 1
        ? keyed
          ? "One run at a time per key"
          : "One run at a time"
        : keyed
          ? `Up to ${limit} runs at a time per key`
          : `Up to ${limit} runs at a time`,
    join: "A new request joins the run waiting to start.",
  },
  canvas: {
    eyebrow: "Workflow",
    back: "Back to workflows",
    runs: "Runs",
    viewingRun: "Viewing run",
    exitRun: "Exit run view",
    canvasLabel: (name: string) => `Flow of ${name}`,
    overview: "Overview of the flow",
    workflowInput: "Workflow input",
    inputFields: (count: number) =>
      plural("en", count, { one: "1 input field", other: `${count} input fields` }),
    targets: (type: string) => `on ${type}`,
    sleepsFor: (span: string) => `for ${span}`,
    sleepsUntil: "until a time it computes",
    endsRun: "ends the run",
    runsWorkflow: (name: string) => `runs ${name}`,
    forEach: (limit: number) => `one run per item, ${limit} at a time`,
    attempts: (count: number) =>
      plural("en", count, { one: "no retries", other: `up to ${count} attempts` }),
    timeLimit: (span: string) => `${span} limit`,
    allowFailures: "goes on after failures",
    openWorkflow: (name: string) => `Open ${name}`,
    /** What a screen reader says of a node: "Step 2, Classify ticket, up to 3 attempts". */
    nodeLabel: (position: number, kind: string, name: string, facts: readonly string[]) =>
      [`${kind} ${position}`, name, ...facts].join(", "),
    runsWhen: "Runs when",
    endsWhen: "Ends the run when",
    otherwiseSkipped: "Otherwise the run goes on without it.",
    descriptions: {
      start: "What a run needs before it starts.",
      step: "Runs code, then passes its output on.",
      actionGlobal: "Requests an action.",
      actionOn: (type: string) => `Requests an action on ${type}.`,
      intervention: "Waits for someone to review and answer.",
      agent: "Asks an AI model, and checks its answer against a schema.",
      sleep: "Pauses the run without holding a worker, then passes the data on.",
      end: "Ends the run early when its condition holds.",
      workflow: "Runs another workflow, and waits for it to end.",
      forEach: (limit: number) =>
        `Runs another workflow once per item, ${limit} at a time, and waits for all of them.`,
    },
    sections: {
      inputFields: "Input fields",
      noInput: "No input needed",
      howRunsStart: "How runs start",
      manual: "When someone asks",
      manualDescription: "A run starts when a person, an app or the API asks for one.",
      schedule: "Schedule",
      scope: "Scope",
      params: "Params",
      noParams: "No params",
      input: "Input",
      noInputFields: "No input fields",
      output: "Output",
      noOutputFields: "No output fields",
      response: "Answer",
      noResponseFields: "No answer fields",
      structuredOutput: "Structured output",
      runs: "Runs",
      wakes: "Wakes",
      wakesAfter: (span: string) => `After ${span}`,
      wakesAt: "At the time the workflow computes from its steps",
      policy: "If it fails",
      retries: (attempts: number) =>
        attempts === 1
          ? "It isn't tried again: the run fails."
          : `It's tried again, up to ${attempts} attempts in all.`,
      limitPerAttempt: (span: string) => `Each attempt may take up to ${span}.`,
      fields: (count: number) => plural("en", count, { one: "1 field", other: `${count} fields` }),
    },
    runsPanel: {
      eyebrow: "Runs",
      title: "Run history",
      description: "Select a run to see it on the canvas.",
      loadFailed: "This workflow's runs couldn't be loaded.",
      emptyTitle: "No runs yet",
      emptyManual: "Start the first one with Run workflow.",
      emptySchedule: "Its schedule starts the next one, or start one now with Run workflow.",
    },
    runPanel: {
      eyebrow: "Run",
      loadFailed: "This run couldn't be loaded.",
      duration: "Duration",
      started: "Started",
      finished: "Finished",
      queued: "Queued",
      notStarted: "Not started yet",
      notRecorded: "—",
      selectStep: "Select a step on the canvas to see what it read and wrote in this run.",
      openRun: "Open the run",
      changed: "This run ran an earlier version of the workflow: the canvas shows today's.",
      notRun: "Not run",
      notRunDescription: "This step didn't run in this run. Its definition is below.",
      startedAgo: (ago: string) => `Started ${ago}`,
      finishedAgo: (ago: string) => `Finished ${ago}`,
      runInput: "Run input",
      runInputDescription: "What this run was started with.",
      noInput: "No input",
    },
    progress: {
      queued: (total: number) => `0 of ${total} steps`,
      running: (current: number, total: number) => `Step ${current} of ${total}`,
      failed: (current: number, total: number) => `Failed at step ${current} of ${total}`,
      cancelled: (current: number, total: number) => `Cancelled at step ${current} of ${total}`,
      done: (done: number, total: number) => `${done} of ${total} steps`,
    },
  },
  run: {
    now: {
      queued: "Waiting for a worker to start it.",
      heldOn: (count: number, subject: string) =>
        plural("en", count, {
          one: `Waits for the other run on ${subject} to finish.`,
          other: `Waits for ${count} other runs on ${subject} to finish.`,
        }),
      held: (count: number) =>
        plural("en", count, {
          one: "Waits for another run with the same key to finish.",
          other: `Waits for ${count} other runs with the same key to finish.`,
        }),
      running: (step: string) => `Running ${step}.`,
      runningAttempt: (step: string, attempt: number, of: number) =>
        `Running ${step}, attempt ${attempt} of ${of}.`,
      stepFailed: (step: string, reason: string | undefined) =>
        reason ? `${step} failed: ${lowerFirst(reason)}` : `${step} failed.`,
      retryingIn: (wait: string, attempt: number, of: number) =>
        `Retrying in ${wait} (attempt ${attempt} of ${of}).`,
      retryingSoon: (attempt: number, of: number) => `Retrying now (attempt ${attempt} of ${of}).`,
      sleepingUntil: (time: string) => `Sleeping until ${time}.`,
      children: (done: number, total: number) =>
        plural("en", total, {
          one: `${done} of 1 run done.`,
          other: `${done} of ${total} runs done.`,
        }),
      child: (name: string) => `Waiting for its ${name} run to end.`,
      childReview: (name: string) => `Its ${name} run is waiting for a review.`,
      childSleeping: (name: string, time: string) => `Its ${name} run is sleeping until ${time}.`,
      childRetrying: (name: string) => `Its ${name} run is retrying a step that failed.`,
      childFailed: (name: string, reason: string | undefined) =>
        reason ? `Its ${name} run failed: ${lowerFirst(reason)}` : `Its ${name} run failed.`,
      itemsFailed: (failed: number, total: number, name: string) =>
        `${failed} of ${total} ${name} runs didn't succeed.`,
      firstFailure: (item: string, reason: string) => `${item}: ${lowerFirst(reason)}`,
      review: "Waiting for a review.",
      agent: "Waiting for the AI task to answer.",
      agentFailed: (step: string) => `The AI task ${step} failed: the model didn't answer.`,
      waiting: "Waiting.",
      succeeded: (span: string) => `Finished in ${span}.`,
      endedEarly: (condition: string) => `Ended early: ${condition}.`,
      failedAt: (step: string) => `Failed at ${step}.`,
      failed: "Failed.",
      cancelled: (ago: string) => `Cancelled ${ago}. Steps already done stay done.`,
    },
    answerReview: "Answer review",
    answerIt: "Answer it",
    retryRestarts: (step: string) => `Retry restarts it at ${step}; the steps before it are kept.`,
    retryRestartsAfter: "Retry restarts it after its last step; the steps it ran are kept.",
    refusals: {
      not_failed: "Only a failed run can be retried.",
      workflow_removed: "This workflow is no longer deployed, so the run can't be retried.",
      workflow_changed:
        "The workflow changed since this run and a step it ran has moved, so it can't be retried.",
      agent_step: "It failed at an AI task, which a retry can't restart yet.",
      replaced: "A retry of its parent run started another run in its place.",
      parent_ended: "Its parent run no longer waits for it: retry the parent instead.",
      parent_busy: "Its parent's step is starting or ending its runs. Try again in a moment.",
      children_active: "The runs it started are still stopping. Try again in a moment.",
    },
    actions: {
      cancel: "Cancel run",
      retry: "Retry",
      runAgain: "Run again",
      runAgainTitle: "Start a new run with the same input",
      cancelTitle: (name: string) => `Cancel ${name}?`,
      cancelBody: (children: number) =>
        `${
          children === 0
            ? "This run stops."
            : plural("en", children, {
                one: "This run and its child run stop.",
                other: `This run and its ${children} child runs stop.`,
              })
        } Steps already done stay done.`,
      keepRunning: "Keep running",
      confirmCancel: "Cancel run",
      retryTitle: (name: string) => `Retry ${name}?`,
      retryBody: (name: string, step: string, kept: readonly string[]) =>
        kept.length === 0
          ? `${name} restarts at ${step}.`
          : `${name} restarts at ${step}; ${list(kept)} ${kept.length === 1 ? "keeps its result" : "keep their results"}.`,
      retryBodyAfter: (name: string) => `${name} restarts after its last step.`,
      retryForEach: (step: string, again: number, kept: number) =>
        `It restarts at ${step}: ${plural("en", again, {
          one: "the run that didn't succeed starts again",
          other: `the ${again} runs that didn't succeed start again`,
        })}, and ${plural("en", kept, {
          one: "the one that did is kept",
          other: `the ${kept} that did are kept`,
        })}.`,
      notNow: "Not now",
      confirmRetry: "Retry run",
      cancelled: "Run cancelled.",
      retried: "Run queued again.",
      started: "New run started.",
      cancelFailed: "The run couldn't be cancelled.",
      retryFailed: "The run couldn't be retried.",
      runAgainFailed: "The new run couldn't be started.",
    },
    startedBy: (name: string) => `Started by a ${name} run`,
    changed: "This workflow changed since this run. The steps below are the version it ran.",
    unrecorded:
      "This run started before runs recorded their workflow's version: its steps are shown against today's.",
    removed:
      "This workflow is no longer deployed. Its runs stay readable, and an active one can be cancelled.",
    stats: {
      queued: "Queued",
      started: "Started",
      took: "Took",
      finished: "Finished",
      notStarted: "Not started yet",
      runningFor: (span: string) => `Running for ${span}`,
      waitingFor: (span: string) => `Waiting for ${span}`,
    },
    input: "Run input",
    result: "Result",
    noResultYet: "No result yet",
    noResult: "No result",
    notReached: "Not reached",
    skippedEnded: "Skipped: the run ended early",
    skipped: (condition: string) => `Skipped: ${condition}`,
    endedHere: "Ended the run here",
    attemptOf: (attempt: number, of: number) => `Attempt ${attempt} of ${of}`,
    afterRetry: "after a retry",
    attemptFailed: (reason: string | undefined) =>
      reason ? `The last attempt failed: ${lowerFirst(reason)}` : "The last attempt failed.",
    failedReason: (reason: string) => `Failed: ${lowerFirst(reason)}`,
    earlierAttempts: (count: number) =>
      plural("en", count, { one: "1 earlier attempt", other: `${count} earlier attempts` }),
    runsWhen: (condition: string) => `Runs when ${condition}`,
    item: (position: number) => `Item ${position}`,
    childStatus: {
      queued: "queued",
      running: "running",
      waiting: "waiting",
      succeeded: "succeeded",
      failed: "failed",
      cancelled: "cancelled",
    },
    filterBy: (count: number, status: string) => `Show the ${count} ${status}`,
    notFound: (id: string) => `There's no run with the ID “${id}”.`,
    denied:
      "Seeing this run takes the right to run its workflow. Ask an admin to give you that right.",
  },
}

/** "Load ticket and List open tickets", or "A, B and C". */
function list(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ""
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

function lowerFirst(text: string): string {
  const trimmed = text.trim()
  const sentence = /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`
  return /^[A-Z][a-z]/.test(sentence)
    ? sentence.charAt(0).toLowerCase() + sentence.slice(1)
    : sentence
}

function listFr(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ""
  return `${names.slice(0, -1).join(", ")} et ${names.at(-1)}`
}

export type WorkflowMessages = typeof en

export const fr: Translation<WorkflowMessages> = {
  panel: { back: "Retour", close: "Fermer" },
  quote: (name: string) => `« ${name} »`,
  kinds: {
    start: "Départ",
    step: "Étape",
    action: "Action",
    intervention: "Validation",
    agent: "Tâche IA",
    sleep: "Pause",
    end: "Fin",
    workflow: "Workflow",
    forEach: "Pour chaque",
  },
  request: {
    open: "Lancer le workflow",
    title: "Lancer le workflow",
    description: (name: string) => `Lancer une exécution de ${name} maintenant.`,
    input: "Entrée de l’exécution",
    fields: (count: number) =>
      plural("fr", count, { one: `${count} champ`, other: `${count} champs` }),
    failed: "L’exécution n’a pas pu être lancée",
    cancel: "Annuler",
    uploading: "Envoi…",
    requesting: "Lancement…",
    submit: "Lancer le workflow",
  },
  review: {
    title: "Validation",
    requested: (ago: string) => `Demandée ${ago}`,
    loading: "Chargement de la validation…",
    toReview: "À vérifier",
    approve: "Approuver",
    reject: "Refuser",
    send: "Envoyer la réponse",
    sending: "Envoi…",
    uploading: "Envoi…",
    noFields: "Rien à remplir : envoyez pour continuer.",
    answered: "Réponse envoyée. L’exécution continue.",
    none: "Cette validation a reçu une réponse ou a été fermée.",
    failed: "La réponse n’a pas pu être envoyée",
    unavailable: "Cette validation ne peut pas recevoir de réponse ici",
    changed: "Le workflow a changé depuis que l’exécution l’a demandée.",
    unrecordedTitle: "Les validations ne sont pas enregistrées",
    unrecorded:
      "Le stockage de ce projet ne garde pas les validations : elles ne peuvent être ni listées ni traitées ici.",
  },
  list: {
    title: "Workflows",
    description:
      "Ce qui s’exécute tout seul, étape par étape : chaque workflow, son déroulé et ses exécutions.",
    count: (count: number) =>
      plural("fr", count, { one: `${count} workflow`, other: `${count} workflows` }),
    search: "Rechercher des workflows, dossiers, étapes ou entrées…",
    matches: (shown: number, total: number) => `${shown} workflows sur ${total}`,
    noneTitle: "Aucun workflow pour l’instant",
    noneDescription: "Exportez un workflow depuis un fichier de workflows/ pour le voir ici.",
    noMatchTitle: "Aucun workflow ne correspond",
    noMatchDescription: "Essayez un autre nom, dossier, étape ou entrée.",
    removedTitle: "Exécutions de workflows retirés",
    removedDescription:
      "Un déploiement a retiré ces workflows pendant des exécutions. Ouvrez une exécution pour l’annuler.",
  },
  card: {
    steps: (count: number) =>
      plural("fr", count, { one: `${count} étape`, other: `${count} étapes` }),
    triggers: (count: number) =>
      plural("fr", count, { one: `${count} déclencheur`, other: `${count} déclencheurs` }),
    latestRun: (when: string) => `Dernière exécution ${when}`,
    noRuns: "Aucune exécution pour l’instant",
  },
  when: {
    queued: (ago: string) => `mise en file ${ago}`,
    started: (ago: string) => `commencée ${ago}`,
    waiting: (ago: string) => `en attente depuis ${ago}`,
    finished: (ago: string) => `terminée ${ago}`,
  },
  concurrency: {
    limit: (limit: number, keyed: boolean) =>
      limit === 1
        ? keyed
          ? "Une exécution à la fois par clé"
          : "Une exécution à la fois"
        : keyed
          ? `Jusqu’à ${limit} exécutions à la fois par clé`
          : `Jusqu’à ${limit} exécutions à la fois`,
    join: "Une nouvelle demande rejoint l’exécution en attente de départ.",
  },
  canvas: {
    eyebrow: "Workflow",
    back: "Retour aux workflows",
    runs: "Exécutions",
    viewingRun: "Exécution affichée",
    exitRun: "Quitter l’exécution",
    canvasLabel: (name: string) => `Déroulé de ${name}`,
    overview: "Vue d’ensemble du déroulé",
    workflowInput: "Entrée du workflow",
    inputFields: (count: number) =>
      plural("fr", count, { one: `${count} champ d’entrée`, other: `${count} champs d’entrée` }),
    targets: (type: string) => `sur ${type}`,
    sleepsFor: (span: string) => `pendant ${span}`,
    sleepsUntil: "jusqu’à une heure calculée",
    endsRun: "termine l’exécution",
    runsWorkflow: (name: string) => `lance ${name}`,
    forEach: (limit: number) => `une exécution par élément, ${limit} à la fois`,
    attempts: (count: number) =>
      plural("fr", count, { one: "sans nouvelle tentative", other: `jusqu’à ${count} tentatives` }),
    timeLimit: (span: string) => `limite de ${span}`,
    allowFailures: "continue malgré les échecs",
    openWorkflow: (name: string) => `Ouvrir ${name}`,
    nodeLabel: (position: number, kind: string, name: string, facts: readonly string[]) =>
      [`${kind} ${position}`, name, ...facts].join(", "),
    runsWhen: "S’exécute si",
    endsWhen: "Termine l’exécution si",
    otherwiseSkipped: "Sinon, l’exécution continue sans elle.",
    descriptions: {
      start: "Ce dont une exécution a besoin pour commencer.",
      step: "Exécute du code, puis transmet sa sortie.",
      actionGlobal: "Demande une action.",
      actionOn: (type: string) => `Demande une action sur ${type}.`,
      intervention: "Attend que quelqu’un vérifie et réponde.",
      agent: "Interroge un modèle d’IA et vérifie sa réponse par rapport à un schéma.",
      sleep: "Met l’exécution en pause sans occuper de worker, puis transmet les données.",
      end: "Termine l’exécution plus tôt si sa condition est vraie.",
      workflow: "Lance un autre workflow et attend qu’il se termine.",
      forEach: (limit: number) =>
        `Lance un autre workflow pour chaque élément, ${limit} à la fois, et les attend tous.`,
    },
    sections: {
      inputFields: "Champs d’entrée",
      noInput: "Aucune entrée nécessaire",
      howRunsStart: "Comment les exécutions commencent",
      manual: "Sur demande",
      manualDescription: "Une exécution commence quand une personne, une app ou l’API la demande.",
      schedule: "Planification",
      scope: "Portée",
      params: "Paramètres",
      noParams: "Aucun paramètre",
      input: "Entrée",
      noInputFields: "Aucun champ d’entrée",
      output: "Sortie",
      noOutputFields: "Aucun champ de sortie",
      response: "Réponse",
      noResponseFields: "Aucun champ de réponse",
      structuredOutput: "Sortie structurée",
      runs: "Lance",
      wakes: "Reprise",
      wakesAfter: (span: string) => `Après ${span}`,
      wakesAt: "À l’heure que le workflow calcule à partir de ses étapes",
      policy: "En cas d’échec",
      retries: (attempts: number) =>
        attempts === 1
          ? "Elle n’est pas retentée : l’exécution échoue."
          : `Elle est retentée, jusqu’à ${attempts} tentatives en tout.`,
      limitPerAttempt: (span: string) => `Chaque tentative peut durer jusqu’à ${span}.`,
      fields: (count: number) =>
        plural("fr", count, { one: `${count} champ`, other: `${count} champs` }),
    },
    runsPanel: {
      eyebrow: "Exécutions",
      title: "Historique",
      description: "Sélectionnez une exécution pour l’afficher sur le canevas.",
      loadFailed: "Impossible de charger les exécutions de ce workflow.",
      emptyTitle: "Aucune exécution pour l’instant",
      emptyManual: "Lancez la première avec Lancer le workflow.",
      emptySchedule:
        "Sa planification lancera la prochaine, ou lancez-en une maintenant avec Lancer le workflow.",
    },
    runPanel: {
      eyebrow: "Exécution",
      loadFailed: "Impossible de charger cette exécution.",
      duration: "Durée",
      started: "Début",
      finished: "Fin",
      queued: "Mise en file",
      notStarted: "Pas encore commencée",
      notRecorded: "—",
      selectStep:
        "Sélectionnez une étape sur le canevas pour voir ce qu’elle a lu et écrit dans cette exécution.",
      openRun: "Ouvrir l’exécution",
      changed:
        "Cette exécution a suivi une version antérieure du workflow : le canevas montre la version actuelle.",
      notRun: "Pas exécutée",
      notRunDescription:
        "Cette étape ne s’est pas exécutée dans cette exécution. Sa définition est ci-dessous.",
      startedAgo: (ago: string) => `Commencée ${ago}`,
      finishedAgo: (ago: string) => `Terminée ${ago}`,
      runInput: "Entrée de l’exécution",
      runInputDescription: "Ce avec quoi cette exécution a commencé.",
      noInput: "Aucune entrée",
    },
    progress: {
      queued: (total: number) => `0 étape sur ${total}`,
      running: (current: number, total: number) => `Étape ${current} sur ${total}`,
      failed: (current: number, total: number) => `Échec à l’étape ${current} sur ${total}`,
      cancelled: (current: number, total: number) => `Annulée à l’étape ${current} sur ${total}`,
      done: (done: number, total: number) => `${done} étapes sur ${total}`,
    },
  },
  run: {
    now: {
      queued: "En attente qu’un worker la démarre.",
      heldOn: (count: number, subject: string) =>
        plural("fr", count, {
          one: `Attend que l’autre exécution sur ${subject} se termine.`,
          other: `Attend que ${count} autres exécutions sur ${subject} se terminent.`,
        }),
      held: (count: number) =>
        plural("fr", count, {
          one: "Attend qu’une autre exécution de même clé se termine.",
          other: `Attend que ${count} autres exécutions de même clé se terminent.`,
        }),
      running: (step: string) => `${step} en cours.`,
      runningAttempt: (step: string, attempt: number, of: number) =>
        `${step} en cours, tentative ${attempt} sur ${of}.`,
      stepFailed: (step: string, reason: string | undefined) =>
        reason ? `${step} a échoué : ${reason.trim()}` : `${step} a échoué.`,
      retryingIn: (wait: string, attempt: number, of: number) =>
        `Nouvelle tentative dans ${wait} (tentative ${attempt} sur ${of}).`,
      retryingSoon: (attempt: number, of: number) =>
        `Nouvelle tentative imminente (tentative ${attempt} sur ${of}).`,
      sleepingUntil: (time: string) => `En pause jusqu’à ${time}.`,
      children: (done: number, total: number) =>
        plural("fr", total, {
          one: `${done} exécution sur 1 terminée.`,
          other: `${done} exécutions sur ${total} terminées.`,
        }),
      child: (name: string) => `Attend la fin de son exécution de ${name}.`,
      childReview: (name: string) => `Son exécution de ${name} attend une validation.`,
      childSleeping: (name: string, time: string) =>
        `Son exécution de ${name} est en pause jusqu’à ${time}.`,
      childRetrying: (name: string) => `Son exécution de ${name} retente une étape qui a échoué.`,
      childFailed: (name: string, reason: string | undefined) =>
        reason
          ? `Son exécution de ${name} a échoué : ${reason.trim()}`
          : `Son exécution de ${name} a échoué.`,
      itemsFailed: (failed: number, total: number, name: string) =>
        `${failed} exécutions de ${name} sur ${total} n’ont pas réussi.`,
      firstFailure: (item: string, reason: string) => `${item} : ${reason.trim()}`,
      review: "En attente d’une validation.",
      agent: "En attente de la réponse de la tâche IA.",
      agentFailed: (step: string) => `La tâche IA ${step} a échoué : le modèle n’a pas répondu.`,
      waiting: "En attente.",
      succeeded: (span: string) => `Terminée en ${span}.`,
      endedEarly: (condition: string) => `Terminée plus tôt : ${condition}.`,
      failedAt: (step: string) => `Échec à ${step}.`,
      failed: "Échec.",
      cancelled: (ago: string) => `Annulée ${ago}. Les étapes déjà faites restent faites.`,
    },
    answerReview: "Répondre",
    answerIt: "Répondre",
    retryRestarts: (step: string) =>
      `Une relance la reprend à ${step} ; les étapes précédentes sont conservées.`,
    retryRestartsAfter:
      "Une relance la reprend après sa dernière étape ; les étapes exécutées sont conservées.",
    refusals: {
      not_failed: "Seule une exécution en échec peut être relancée.",
      workflow_removed: "Ce workflow n’est plus déployé : l’exécution ne peut pas être relancée.",
      workflow_changed:
        "Le workflow a changé depuis cette exécution et une étape exécutée a bougé : elle ne peut pas être relancée.",
      agent_step: "Elle a échoué sur une tâche IA, qu’une relance ne sait pas encore reprendre.",
      replaced: "Une relance de son exécution parente a lancé une autre exécution à sa place.",
      parent_ended: "Son exécution parente ne l’attend plus : relancez plutôt la parente.",
      parent_busy:
        "L’étape de son exécution parente lance ou termine ses exécutions. Réessayez dans un instant.",
      children_active:
        "Les exécutions qu’elle a lancées sont encore en train de s’arrêter. Réessayez dans un instant.",
    },
    actions: {
      cancel: "Annuler l’exécution",
      retry: "Relancer",
      runAgain: "Relancer à neuf",
      runAgainTitle: "Lancer une nouvelle exécution avec la même entrée",
      cancelTitle: (name: string) => `Annuler ${name} ?`,
      cancelBody: (children: number) =>
        `${
          children === 0
            ? "Cette exécution s’arrête."
            : plural("fr", children, {
                one: "Cette exécution et son exécution enfant s’arrêtent.",
                other: `Cette exécution et ses ${children} exécutions enfants s’arrêtent.`,
              })
        } Les étapes déjà faites restent faites.`,
      keepRunning: "Ne pas annuler",
      confirmCancel: "Annuler l’exécution",
      retryTitle: (name: string) => `Relancer ${name} ?`,
      retryBody: (name: string, step: string, kept: readonly string[]) =>
        kept.length === 0
          ? `${name} reprend à ${step}.`
          : `${name} reprend à ${step} ; ${listFr(kept)} ${kept.length === 1 ? "garde son résultat" : "gardent leurs résultats"}.`,
      retryBodyAfter: (name: string) => `${name} reprend après sa dernière étape.`,
      retryForEach: (step: string, again: number, kept: number) =>
        `Elle reprend à ${step} : ${plural("fr", again, {
          one: "l’exécution qui n’a pas réussi recommence",
          other: `les ${again} exécutions qui n’ont pas réussi recommencent`,
        })}, et ${plural("fr", kept, {
          one: "celle qui a réussi est conservée",
          other: `les ${kept} qui ont réussi sont conservées`,
        })}.`,
      notNow: "Pas maintenant",
      confirmRetry: "Relancer l’exécution",
      cancelled: "Exécution annulée.",
      retried: "Exécution remise en file.",
      started: "Nouvelle exécution lancée.",
      cancelFailed: "L’exécution n’a pas pu être annulée.",
      retryFailed: "L’exécution n’a pas pu être relancée.",
      runAgainFailed: "La nouvelle exécution n’a pas pu être lancée.",
    },
    startedBy: (name: string) => `Lancée par une exécution de ${name}`,
    changed:
      "Ce workflow a changé depuis cette exécution. Les étapes ci-dessous sont la version qu’elle a suivie.",
    unrecorded:
      "Cette exécution a commencé avant que les exécutions n’enregistrent la version de leur workflow : ses étapes sont montrées sur la version actuelle.",
    removed:
      "Ce workflow n’est plus déployé. Ses exécutions restent consultables, et une exécution active peut être annulée.",
    stats: {
      queued: "Mise en file",
      started: "Début",
      took: "Durée",
      finished: "Fin",
      notStarted: "Pas encore commencée",
      runningFor: (span: string) => `En cours depuis ${span}`,
      waitingFor: (span: string) => `${span} d’attente`,
    },
    input: "Entrée de l’exécution",
    result: "Résultat",
    noResultYet: "Pas encore de résultat",
    noResult: "Aucun résultat",
    notReached: "Pas atteinte",
    skippedEnded: "Ignorée : l’exécution s’est terminée plus tôt",
    skipped: (condition: string) => `Ignorée : ${condition}`,
    endedHere: "A terminé l’exécution ici",
    attemptOf: (attempt: number, of: number) => `Tentative ${attempt} sur ${of}`,
    afterRetry: "après une relance",
    attemptFailed: (reason: string | undefined) =>
      reason
        ? `La dernière tentative a échoué : ${reason.trim()}`
        : "La dernière tentative a échoué.",
    failedReason: (reason: string) => `Échec : ${reason.trim()}`,
    earlierAttempts: (count: number) =>
      plural("fr", count, {
        one: "1 tentative précédente",
        other: `${count} tentatives précédentes`,
      }),
    runsWhen: (condition: string) => `S’exécute si ${condition}`,
    item: (position: number) => `Élément ${position}`,
    childStatus: {
      queued: "en file",
      running: "en cours",
      waiting: "en attente",
      succeeded: "réussies",
      failed: "en échec",
      cancelled: "annulées",
    },
    filterBy: (count: number, status: string) => `Afficher les ${count} ${status}`,
    notFound: (id: string) => `Aucune exécution n’a l’identifiant « ${id} ».`,
    denied:
      "Voir cette exécution demande le droit de lancer son workflow. Demandez ce droit à un admin.",
  },
}

const workflowMessages = defineMessages<WorkflowMessages>({ en, fr })

export const useWorkflowMessages = workflowMessages.useMessages
