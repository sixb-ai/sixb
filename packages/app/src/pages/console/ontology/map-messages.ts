import { defineMessages, type MessageTree, plural, type Translation } from "@sixb/ui/lib/i18n"

const en = {
  title: "Object types",
  views: { label: "View", list: "List", map: "Map" },
  /** The counts a map opens with, joined as "77 types, 134 links, 78,683 objects". */
  types: (count: number, formatted: string) =>
    plural("en", count, { one: `${formatted} type`, other: `${formatted} types` }),
  links: (count: number, formatted: string) =>
    plural("en", count, { one: `${formatted} link`, other: `${formatted} links` }),
  objects: (count: number, formatted: string) =>
    plural("en", count, { one: `${formatted} object`, other: `${formatted} objects` }),
  find: "Find a type",
  clearFind: "Clear the search",
  noMatch: (query: string) => `No type matches “${query}”.`,
  emptyTitle: "No object types",
  emptyDescription: "Define one in ontology/ and it appears here.",
  /** The area of types outside any folder, when others have one. */
  noFolder: "No folder",
  /** A type's own types fold on a phone. */
  unfold: (type: string) => `Show the types under ${type}`,
  fold: (type: string) => `Hide the types under ${type}`,
  linksHere: "Links here",
  linksTo: "Links to",
  noLinks: "No links in or out",
  anyType: "Any type",
  many: "many",
  figures: { objects: "Objects", properties: "Properties", actions: "Actions" },
  browse: "Browse objects",
  open: "Open type",
  extends: "Extends",
  extendedBy: "Extended by",
  source: "Where its data comes from",
  noSource: "No projection writes it",
  moreProjections: (count: number) =>
    plural("en", count, { one: "and 1 more projection", other: `and ${count} more projections` }),
  properties: "Properties",
  actions: "Actions",
  more: (count: number) => `${count} more`,
} satisfies MessageTree

const fr: Translation<typeof en> = {
  title: "Types d’objets",
  views: { label: "Affichage", list: "Liste", map: "Carte" },
  types: (count: number, formatted: string) =>
    plural("fr", count, { one: `${formatted} type`, other: `${formatted} types` }),
  links: (count: number, formatted: string) =>
    plural("fr", count, { one: `${formatted} lien`, other: `${formatted} liens` }),
  objects: (count: number, formatted: string) =>
    plural("fr", count, { one: `${formatted} objet`, other: `${formatted} objets` }),
  find: "Trouver un type",
  clearFind: "Effacer la recherche",
  noMatch: (query: string) => `Aucun type ne correspond à « ${query} ».`,
  emptyTitle: "Aucun type d’objet",
  emptyDescription: "Définissez-en un dans ontology/ et il apparaît ici.",
  noFolder: "Sans dossier",
  unfold: (type: string) => `Afficher les types sous ${type}`,
  fold: (type: string) => `Masquer les types sous ${type}`,
  linksHere: "Liens entrants",
  linksTo: "Liens sortants",
  noLinks: "Aucun lien entrant ni sortant",
  anyType: "Tout type",
  many: "plusieurs",
  figures: { objects: "Objets", properties: "Propriétés", actions: "Actions" },
  browse: "Parcourir les objets",
  open: "Ouvrir le type",
  extends: "Étend",
  extendedBy: "Étendu par",
  source: "D’où viennent ses données",
  noSource: "Aucune projection ne l’écrit",
  moreProjections: (count: number) =>
    plural("fr", count, { one: "et 1 autre projection", other: `et ${count} autres projections` }),
  properties: "Propriétés",
  actions: "Actions",
  more: (count: number) => `${count} de plus`,
}

export const useMapMessages = defineMessages<typeof en>({ en, fr }).useMessages
