import type { ProjectMarkHttp } from "../http"
import type {
  ProjectMarkWorkforceTeamMember,
  ProjectMarkWorkforceTeamMembersResource,
  ProjectMarkWorkforceTeamsResource,
} from "../types"
import { integer, isRecord, nonEmpty, recordId } from "../validation"

/** The teams of an opportunity or a project. `path` is the record's collection. */
export function createWorkforceTeamsResource(
  http: ProjectMarkHttp,
  path: string,
  idLabel: string
): ProjectMarkWorkforceTeamsResource {
  const teams = (id: string) => `${path}/${recordId(id, idLabel)}/workforces`
  const team = (id: string, teamId: string) => `${teams(id)}/${recordId(teamId, "team id")}`

  return {
    async list(id) {
      return http.records("GET", teams(id))
    },

    async get(id, teamId) {
      return http.record("GET", team(id, teamId))
    },

    // ProjectMark names the team's parent `opportunityId` in the body, for a project too.
    async create(id, input) {
      return http.record("POST", teams(id), {
        body: {
          ...input,
          id: recordId(input.id, "team id"),
          opportunityId: id,
          companyId: integer(input.companyId, 1, "companyId"),
          name: nonEmpty(input.name, "name"),
        },
      })
    },

    async update(id, teamId, input) {
      return http.record("PUT", team(id, teamId), {
        body: {
          ...input,
          id: teamId,
          opportunityId: id,
          companyId: integer(input.companyId, 1, "companyId"),
          name: nonEmpty(input.name, "name"),
        },
      })
    },

    async delete(id, teamId) {
      await http.send("DELETE", team(id, teamId))
    },

    members: createMembersResource(http, team),
  }
}

function createMembersResource(
  http: ProjectMarkHttp,
  team: (id: string, teamId: string) => string
): ProjectMarkWorkforceTeamMembersResource {
  const members = (id: string, teamId: string) => `${team(id, teamId)}/member`

  const member = (id: string, teamId: string, memberId: string) =>
    `${members(id, teamId)}/${recordId(memberId, "member id")}`

  return {
    async add(id, teamId, input) {
      const path = members(id, teamId)

      const body = await http.send("POST", path, {
        body: { ...input, professionalId: integer(input.professionalId, 1, "professionalId") },
      })

      return memberList(body, `POST ${path}`)
    },

    async update(id, teamId, memberId, input) {
      if (!Array.isArray(input.customFields))
        throw new Error("[SixbProjectMark] customFields must be an array.")

      const path = member(id, teamId, memberId)
      const body = await http.send("PUT", path, { body: { customFields: input.customFields } })

      return memberList(body, `PUT ${path}`)
    },

    async remove(id, teamId, memberId) {
      await http.send("DELETE", member(id, teamId, memberId))
    },
  }
}

/**
 * ProjectMark documents the answer to a member write as an array of members, and shows it wrapped
 * in a second array on one route: both read as the same list.
 */
function memberList(body: unknown, operation: string): ProjectMarkWorkforceTeamMember[] {
  const members = Array.isArray(body) ? body.flat() : undefined

  if (!members?.every(isRecord))
    throw new Error(
      `[SixbProjectMark] Invalid ProjectMark response to ${operation}: expected an array of members.`
    )

  return members as unknown as ProjectMarkWorkforceTeamMember[]
}
