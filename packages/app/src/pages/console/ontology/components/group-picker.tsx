/**
 * Pick among the groups the project defines, for a `ref.group()` value and for a list of them.
 *
 * One group's form value is its id. A list's is a JSON array of ids, so that a list emptied on
 * purpose (`[]`) stays apart from a field left alone (`""`). Listing groups needs
 * `can.view(project.users)`; without it both fall back to typed ids.
 */
import { Combobox, Input } from "@sixb/ui/components"
import { defineMessages, type MessageTree, type Translation } from "@sixb/ui/lib/i18n"
import { useState } from "react"
import { projectGroupLabel, useProjectGroups } from "../../../project-groups"
import { GroupPicker as GroupToggles } from "../../../settings/controls"
import { groupIdsFromFormValue, groupIdsToFormValue } from "../lib/group-ids"

export const en = {
  select: "Select a group...",
  search: "Search groups...",
  loading: "Loading...",
  noMatch: "No groups match.",
  noGroups: "This project has no groups.",
  loadFailed: "The groups could not be loaded.",
  groupId: "Group ID",
  groupIds: "Group IDs, separated by commas",
} satisfies MessageTree

export const fr: Translation<typeof en> = {
  select: "Choisir un groupe...",
  search: "Rechercher un groupe...",
  loading: "Chargement...",
  noMatch: "Aucun groupe ne correspond.",
  noGroups: "Ce projet n’a aucun groupe.",
  loadFailed: "Les groupes n’ont pas pu être chargés.",
  groupId: "ID du groupe",
  groupIds: "ID des groupes, séparés par des virgules",
}

const usePickerMessages = defineMessages<typeof en>({ en, fr }).useMessages

interface PickerProps {
  readonly id: string
  readonly value: string
  readonly onChange: (value: string) => void
  readonly disabled?: boolean
  readonly required?: boolean
  /** Names a list's field: its buttons form a group, which a `<label>` cannot name. */
  readonly "aria-label": string
  readonly "aria-describedby"?: string
}

/** The field of a `ref.group()` value or, with `many`, of a list of them. */
export function GroupField({ many, ...props }: PickerProps & { readonly many: boolean }) {
  return many ? <GroupsPicker {...props} /> : <GroupPicker {...props} />
}

function GroupPicker({ id, value, onChange, disabled, required, ...aria }: PickerProps) {
  const messages = usePickerMessages()
  const directory = useProjectGroups()

  if (directory.denied) {
    return (
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required={required}
        disabled={disabled}
        aria-describedby={aria["aria-describedby"]}
        placeholder={messages.groupId}
      />
    )
  }

  const emptyLabel = directory.loading
    ? messages.loading
    : directory.failed
      ? messages.loadFailed
      : directory.groups.length === 0
        ? messages.noGroups
        : messages.noMatch

  return (
    <Combobox
      id={id}
      value={value.trim()}
      options={directory.groups.map((group) => ({
        value: group.id,
        label: projectGroupLabel(group),
      }))}
      onValueChange={onChange}
      required={required}
      disabled={disabled}
      aria-describedby={aria["aria-describedby"]}
      // An id the project no longer defines still shows, as a run started again may hold one.
      placeholder={value.trim() || messages.select}
      searchPlaceholder={messages.search}
      emptyLabel={emptyLabel}
    />
  )
}

function GroupsPicker({ id, value, onChange, disabled, required, ...aria }: PickerProps) {
  const messages = usePickerMessages()
  const directory = useProjectGroups()

  if (directory.denied) {
    return (
      <GroupIdsInput
        id={id}
        value={value}
        onChange={onChange}
        required={required}
        disabled={disabled}
        {...aria}
        placeholder={messages.groupIds}
      />
    )
  }

  const selected = groupIdsFromFormValue(value)
  // As above: an id the project no longer defines stays visible, and can be taken out.
  const unlisted = selected
    .filter((groupId) => !directory.byId.has(groupId))
    .map((groupId) => ({ id: groupId, label: groupId }))

  return (
    <div id={id} role="group" {...aria}>
      <GroupToggles
        groups={[...directory.groups, ...unlisted]}
        selectedGroupIds={selected}
        onChange={(groupIds) => onChange(groupIdsToFormValue(groupIds))}
        disabled={disabled}
        emptyMessage={
          directory.loading
            ? messages.loading
            : directory.failed
              ? messages.loadFailed
              : messages.noGroups
        }
      />
    </div>
  )
}

/**
 * Keeps the text as it is typed, since a list of ids alone would drop the comma that starts the
 * next one, but only while it reads as the form's value: a form reset shows what it will send.
 */
function GroupIdsInput({
  value,
  onChange,
  ...input
}: PickerProps & { readonly placeholder: string }) {
  const [typed, setTyped] = useState("")
  const text = formValueOf(typed) === value ? typed : groupIdsFromFormValue(value).join(", ")

  return (
    <Input
      {...input}
      value={text}
      onChange={(event) => {
        setTyped(event.target.value)
        onChange(formValueOf(event.target.value))
      }}
    />
  )
}

/** The form value of typed ids: nothing typed is a field left alone. */
function formValueOf(text: string): string {
  const groupIds = text.split(",").flatMap((groupId) => groupId.trim() || [])
  return groupIds.length > 0 ? groupIdsToFormValue(groupIds) : ""
}
