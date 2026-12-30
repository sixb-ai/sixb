import type { JsonValue } from "../../json"
import type { LogRecord } from "../../logging/types"

/** Finds the lines that say something, in any case: in what they tell, and in what wrote them. */
export class LogSearch {
  /**
   * What the stored JSON of every line found holds, in lower case, so a SQL storage can pass over
   * the others unread. Null when a database's lower case may not be this one's.
   */
  readonly stored: string | null
  private readonly wanted: string

  constructor(search: string) {
    this.wanted = search.toLowerCase()
    this.stored = /^[\x20-\x7e]*$/.test(search) ? JSON.stringify(this.wanted).slice(1, -1) : null
  }

  finds({ message, context, fields }: LogRecord): boolean {
    const { run, stepId } = context
    return (
      this.isIn(message) ||
      this.isIn(run.definitionId) ||
      this.isIn(run.id) ||
      this.isIn(stepId) ||
      (fields !== undefined && this.isInJson(fields))
    )
  }

  private isIn(text: string | undefined): boolean {
    return text?.toLowerCase().includes(this.wanted) ?? false
  }

  /** The names of fields count too. */
  private isInJson(value: JsonValue): boolean {
    if (typeof value !== "object" || value === null) return this.isIn(String(value))
    if (Array.isArray(value)) return value.some((item) => this.isInJson(item))
    return Object.entries(value).some(([name, held]) => this.isIn(name) || this.isInJson(held))
  }
}
