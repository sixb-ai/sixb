import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

/** Source catalog of the Console's run pages and logs. */
export const en = {
  lateEvents: {
    /** `target` is what events start: "pipeline:daily-sales". `age` is relative: "12 minutes ago". */
    notice: (count: number, formatted: string, target: string, age: string) =>
      plural("en", count, {
        one: `The orchestrator is 1 event behind for ${target}: it was logged ${age}. Its runs may be late.`,
        other: `The orchestrator is ${formatted} events behind for ${target}: the oldest was logged ${age}. Its runs may be late.`,
      }),
    missed: (target: string) =>
      `The orchestrator was behind for too long: events it had not read for ${target} are gone. The runs they start did not start.`,
  },
  run: {
    started: "Started",
    took: "Took",
    input: "Input",
    output: "Output",
    noInput: "No input",
    noOutput: "No output",
    steps: "Steps",
    stepsDescription:
      "Every step of the version it ran, in order. Open one to see what it read and wrote.",
    noSteps: "No step has started yet.",
    /** A node that runs workflows: "37 of 120 runs done". */
    childrenDone: (done: number, total: number) =>
      plural("en", total, {
        one: `${done} of 1 run done`,
        other: `${done} of ${total} runs done`,
      }),
    children: "Runs it started",
    childrenPage: (from: number, to: number, total: number) => `${from}–${to} of ${total}`,
    previous: "Previous",
    next: "Next",
    sleepingUntil: (time: string) => `Sleeping until ${time}`,
    attempt: (attempt: number) => `Attempt ${attempt}`,
    agentTrace: "What the agent did",
    agentLoading: "Loading what the agent did…",
    agentUnavailable: "What the agent did could not be loaded.",
    agentSummary: (model: string, attempt: number) => `${model} · attempt ${attempt}`,
    modelUnknown: "Model not reported",
    tokens: (count: string) => `${count} tokens`,
  },
  action: {
    runs: "Action runs",
    subject: "Subject",
    noSubject: "No subject",
    phase: "Phase",
    failedIn: (phase: string) => `Failed during ${phase}`,
    /** A validator declined the request; its message follows. */
    rejected: "Request rejected",
    /** As a label, such as the Phase figure. */
    phaseNames: {
      validation: "Validation",
      writeback: "Writeback",
      edits: "Edits",
      commit: "Commit",
      effects: "Effects",
    },
    /** Inside a sentence, such as "Failed during …". */
    phases: {
      validation: "validation",
      writeback: "writeback",
      edits: "edits",
      commit: "commit",
      effects: "effects",
    },
    params: "Params",
    writeback: "Writeback",
    noWriteback: "No writeback",
    /** On a branch, beside the run's status: its writeback was simulated. */
    simulatedWriteback: {
      label: "Simulated writeback",
      byAction: "The branch answered in its place: the real system wasn't called.",
      byRequest: "The request gave the reply: the real system wasn't called.",
    },
    effects: "Effects",
    noEffects: "No effects",
    effectsPending: "Effects are running. Their outcome is recorded when they end.",
    effectsUnrecorded:
      "The effects' outcome was not recorded. They may have been interrupted; check what they were meant to do.",
  },
} satisfies MessageTree

export type ConsoleMessages = typeof en

export const fr: Translation<ConsoleMessages> = {
  lateEvents: {
    notice: (count, formatted, target, age) =>
      plural("fr", count, {
        one: `L’orchestrateur a 1 événement de retard pour ${target}, enregistré ${age}. Ses exécutions peuvent être retardées.`,
        other: `L’orchestrateur a ${formatted} événements de retard pour ${target}, le plus ancien enregistré ${age}. Ses exécutions peuvent être retardées.`,
      }),
    missed: (target) =>
      `L’orchestrateur a eu trop de retard : des événements qu’il n’avait pas lus pour ${target} ont été effacés. Les exécutions qu’ils déclenchent n’ont pas démarré.`,
  },
  run: {
    started: "Début",
    took: "Durée",
    input: "Entrée",
    output: "Sortie",
    noInput: "Aucune entrée",
    noOutput: "Aucune sortie",
    steps: "Étapes",
    stepsDescription:
      "Chaque étape de la version suivie, dans l’ordre. Ouvrez-en une pour voir ce qu’elle a lu et écrit.",
    noSteps: "Aucune étape n’a encore commencé.",
    childrenDone: (done: number, total: number) =>
      plural("fr", total, {
        one: `${done} exécution sur 1 terminée`,
        other: `${done} exécutions sur ${total} terminées`,
      }),
    children: "Exécutions lancées",
    childrenPage: (from: number, to: number, total: number) => `${from}–${to} sur ${total}`,
    previous: "Précédentes",
    next: "Suivantes",
    sleepingUntil: (time: string) => `En pause jusqu’à ${time}`,
    attempt: (attempt: number) => `Tentative ${attempt}`,
    agentTrace: "Ce qu’a fait l’agent",
    agentLoading: "Chargement de ce qu’a fait l’agent…",
    agentUnavailable: "Impossible de charger ce qu’a fait l’agent.",
    agentSummary: (model: string, attempt: number) => `${model} · tentative ${attempt}`,
    modelUnknown: "Modèle non indiqué",
    tokens: (count: string) => `${count} jetons`,
  },
  action: {
    runs: "Exécutions d’actions",
    subject: "Sujet",
    noSubject: "Aucun sujet",
    phase: "Phase",
    failedIn: (phase: string) => `Échec pendant ${phase}`,
    rejected: "Demande refusée",
    phaseNames: {
      validation: "Validation",
      writeback: "Écriture en retour",
      edits: "Modifications",
      commit: "Validation finale",
      effects: "Effets",
    },
    phases: {
      validation: "la validation",
      writeback: "l’écriture en retour",
      edits: "les modifications",
      commit: "la validation finale",
      effects: "les effets",
    },
    params: "Paramètres",
    writeback: "Écriture en retour",
    noWriteback: "Aucune écriture en retour",
    simulatedWriteback: {
      label: "Écriture en retour simulée",
      byAction: "La branche a répondu à sa place : le vrai système n’a pas été appelé.",
      byRequest: "La demande a fourni la réponse : le vrai système n’a pas été appelé.",
    },
    effects: "Effets",
    noEffects: "Aucun effet",
    effectsPending: "Les effets sont en cours. Leur résultat est enregistré à leur fin.",
    effectsUnrecorded:
      "Le résultat des effets n’a pas été enregistré. Ils ont peut-être été interrompus ; vérifiez ce qu’ils devaient faire.",
  },
}

const consoleMessages = defineMessages<ConsoleMessages>({ en, fr })

export const useConsoleMessages = consoleMessages.useMessages
