import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"

const en = {
  title: "Actions",
  runsTitle: "Action runs",
  emptyTitle: "No actions",
  emptyDescription: "Define one in actions/ to request changes to the project’s objects.",
  request: "Request",
  description: "Description",
  objectType: "Object type",
  noObjectType: "None",
} satisfies MessageTree

const fr: Translation<typeof en> = {
  title: "Actions",
  runsTitle: "Exécutions d’actions",
  emptyTitle: "Aucune action",
  emptyDescription:
    "Définissez-en une dans actions/ pour demander des changements aux objets du projet.",
  request: "Demander",
  description: "Description",
  objectType: "Type d’objet",
  noObjectType: "Aucun",
}

export const useActionMessages = defineMessages<typeof en>({ en, fr }).useMessages
