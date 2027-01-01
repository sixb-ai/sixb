import type {
  GetAuthMembershipOptionsResponse,
  ListAuthMembersResponse,
  UpdateAuthMemberData,
} from "@sixb/client"
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@sixb/ui/components"
import { Loader2, X } from "lucide-react"
import { type SubmitEvent, useState } from "react"
import { UserPicker } from "../console/ontology/components/user-picker"
import { Field, fieldHintId } from "../section-ui"
import { UserRefChip } from "../values"
import { FormError } from "./controls"
import { useSettingsMessages } from "./messages"

type Member = ListAuthMembersResponse["members"][number]
type MemberUser = Member["user"]
type AttributeValue = MemberUser["attributes"][string]
type MemberChanges = UpdateAuthMemberData["body"]

/** One of the project's user attributes: a job title, a manager. */
export type UserAttribute = GetAuthMembershipOptionsResponse["userAttributes"][number]

/** The project waits for their first sign-in: until then, their name and email can be corrected. */
export const isPending = (user: MemberUser) => user.status === "pending"

const labelOf = (attribute: UserAttribute) => attribute.label ?? attribute.id

/** What the project knows about a member, one row per attribute it declares. */
export function MemberAttributes({
  user,
  attributes,
}: {
  readonly user: MemberUser
  readonly attributes: readonly UserAttribute[]
}) {
  const messages = useSettingsMessages().members.profile

  return (
    <dl className="grid grid-cols-2 gap-4 text-[0.8125rem]">
      {attributes.map((attribute) => {
        const value = user.attributes[attribute.id]
        return (
          <div key={attribute.id} className="min-w-0">
            <dt className="text-muted-foreground">{labelOf(attribute)}</dt>
            <dd className="mt-1 font-medium break-words">
              {value === undefined ? (
                <span className="font-normal text-muted-foreground">{messages.notSet}</span>
              ) : (
                <AttributeValueView value={value} />
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

function AttributeValueView({ value }: { readonly value: AttributeValue }) {
  const messages = useSettingsMessages().members.profile

  if (typeof value === "object") return <UserRefChip user={value} />
  if (typeof value === "boolean") return value ? messages.yes : messages.no
  return String(value)
}

/** Edits what the project knows about a member and, until they sign in, their name and email. */
export function EditProfileDialog({
  member,
  invited,
  attributes,
  isSubmitting,
  errorMessage,
  onClose,
  onSubmit,
}: {
  readonly member: Member | null
  /** Whether an invitation was sent to the address they have now. */
  readonly invited: boolean
  readonly attributes: readonly UserAttribute[]
  readonly isSubmitting: boolean
  readonly errorMessage: string | null
  readonly onClose: () => void
  readonly onSubmit: (changes: MemberChanges) => void
}) {
  return (
    <Dialog open={member !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="gap-6 sm:max-w-[28rem]">
        {member ? (
          // Keyed by member, so each opening starts from the values that person has.
          <EditProfileForm
            key={member.user.id}
            member={member}
            invited={invited}
            attributes={attributes}
            isSubmitting={isSubmitting}
            errorMessage={errorMessage}
            onClose={onClose}
            onSubmit={onSubmit}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function EditProfileForm({
  member,
  invited,
  attributes,
  isSubmitting,
  errorMessage,
  onClose,
  onSubmit,
}: {
  readonly member: Member
  readonly invited: boolean
  readonly attributes: readonly UserAttribute[]
  readonly isSubmitting: boolean
  readonly errorMessage: string | null
  readonly onClose: () => void
  readonly onSubmit: (changes: MemberChanges) => void
}) {
  const allMessages = useSettingsMessages()
  const messages = allMessages.members.profile
  const { user } = member
  const [name, setName] = useState(user.displayName ?? "")
  const [email, setEmail] = useState(user.email)
  const [values, setValues] = useState<Readonly<Record<string, string>>>(() =>
    Object.fromEntries(
      attributes.map((attribute) => [attribute.id, formValue(user.attributes[attribute.id])])
    )
  )

  const changedAttributes = attributes.filter(
    ({ id }) => values[id]?.trim() !== formValue(user.attributes[id])
  )
  const changes: MemberChanges = {
    ...(name.trim() === (user.displayName ?? "") ? {} : { displayName: name.trim() || null }),
    ...(email.trim() === user.email ? {} : { email: email.trim() }),
    ...(changedAttributes.length === 0
      ? {}
      : {
          attributes: Object.fromEntries(
            changedAttributes.map((attribute) => [
              attribute.id,
              attributeValue(attribute, values[attribute.id] ?? ""),
            ])
          ),
        }),
  }
  const canChangeEmail = isPending(user) && member.capabilities.changeEmail
  const emailHint = !canChangeEmail
    ? messages.emailLocked
    : invited && changes.email !== undefined
      ? messages.emailChanged
      : undefined
  const canSubmit = Object.keys(changes).length > 0 && email.trim() !== "" && !isSubmitting

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSubmit) onSubmit(changes)
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-6">
      <DialogHeader>
        <DialogTitle>{messages.title}</DialogTitle>
        <DialogDescription>
          {canChangeEmail
            ? messages.pendingDescription
            : messages.description(user.displayName ?? user.email)}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-5">
        {isPending(user) ? (
          <>
            <Field label={messages.name} htmlFor="member-name">
              <Input
                id="member-name"
                value={name}
                autoComplete="off"
                onChange={(event) => setName(event.target.value)}
                disabled={isSubmitting}
              />
            </Field>
            <Field label={messages.email} htmlFor="member-email" hint={emailHint}>
              <Input
                id="member-email"
                type="email"
                value={email}
                autoComplete="off"
                required
                aria-describedby={emailHint && fieldHintId("member-email")}
                onChange={(event) => setEmail(event.target.value)}
                disabled={!canChangeEmail || isSubmitting}
              />
            </Field>
          </>
        ) : null}
        {attributes.map((attribute) => {
          const id = `member-${attribute.id}`
          const managed = member.managedAttributeIds.includes(attribute.id)
          const hint = managed ? messages.managed : attribute.description
          return (
            <Field key={id} label={labelOf(attribute)} htmlFor={id} hint={hint}>
              <AttributeInput
                id={id}
                describedBy={hint && fieldHintId(id)}
                attribute={attribute}
                value={values[attribute.id] ?? ""}
                disabled={managed || isSubmitting}
                onChange={(value) => setValues((held) => ({ ...held, [attribute.id]: value }))}
              />
            </Field>
          )
        })}
        {errorMessage ? <FormError>{errorMessage}</FormError> : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
          {allMessages.common.cancel}
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          {isSubmitting ? <Loader2 className="animate-spin" /> : null}
          {messages.save}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** A select cannot hold an empty value, so "not set" has one of its own. */
const NOT_SET = "__not_set__"

function AttributeInput({
  id,
  describedBy,
  attribute,
  value,
  disabled,
  onChange,
}: {
  readonly id: string
  readonly describedBy?: string
  readonly attribute: UserAttribute
  readonly value: string
  readonly disabled: boolean
  readonly onChange: (value: string) => void
}) {
  const messages = useSettingsMessages().members.profile
  const { schema } = attribute

  if (schema === "userRef") {
    return (
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <UserPicker
            id={id}
            aria-describedby={describedBy}
            value={value}
            onChange={onChange}
            disabled={disabled}
          />
        </div>
        {value && !disabled ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={messages.clear(labelOf(attribute))}
            onClick={() => onChange("")}
          >
            <X />
          </Button>
        ) : null}
      </div>
    )
  }

  if (schema === "boolean" || typeof schema === "object") {
    const options =
      schema === "boolean"
        ? [
            { value: "true", label: messages.yes },
            { value: "false", label: messages.no },
          ]
        : schema.values.map((option) => ({ value: String(option), label: String(option) }))

    return (
      <Select
        value={value || NOT_SET}
        onValueChange={(next) => onChange(next === NOT_SET ? "" : next)}
        disabled={disabled}
      >
        <SelectTrigger id={id} aria-describedby={describedBy} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NOT_SET}>{messages.notSet}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  const numeric = schema !== "string"
  return (
    <Input
      id={id}
      aria-describedby={describedBy}
      type={numeric ? "number" : "text"}
      step={schema === "double" ? "any" : undefined}
      value={value}
      autoComplete="off"
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
    />
  )
}

/** A value as its field holds it: text, and a person by their id. */
function formValue(value: AttributeValue | undefined): string {
  if (value === undefined) return ""
  return typeof value === "object" ? value.id : String(value)
}

/** What a field's text sets, or `null` when it was emptied. */
function attributeValue({ schema }: UserAttribute, text: string): AttributeValue | null {
  const value = text.trim()
  if (!value) return null
  if (schema === "string") return value
  if (schema === "userRef") return { type: "user", id: value }
  if (schema === "boolean") return value === "true"
  if (typeof schema === "object" && schema.valueType === "string") return value
  return Number(value)
}
