import { agent, can, defineRole, every, project } from "@sixb/core"
import { acknowledgeNote } from "../../actions/acknowledge-note"
import { teamNotesDataset } from "../../datasets/auth-data"
import { Note } from "../../ontology/note"
import { securityAdmins } from "../groups/security-admins"
import { teamMembers } from "../groups/team-members"

// Team members read and act, but do not write objects directly: `acknowledgeNote` is the governed
// path, and it records a run. This is the shape to copy for most human roles.
export const teamMemberAccess = defineRole("team-member.access", {
  grantedTo: [teamMembers],
  grants: [can.view(Note), can.view(teamNotesDataset), can.apply(acknowledgeNote)],
})

export const securityAdminFullAccess = defineRole("security-admin.full-access", {
  grantedTo: [securityAdmins],
  grants: [
    can.view(every.object()),
    can.view(every.dataset()),
    // Direct writes over the HTTP object, link, and telemetry routes. Without these, an admin
    // session gets 403 there and has to go through an action.
    can.edit(every.object()),
    can.append(every.object()),
    can.apply(every.action()),
    can.run(every.workflow()),
    // Names and pictures in the app, and the manager picker in Settings › Members.
    can.view(project.users),
    // The Console; each of its pages still takes the grants above.
    can.observe(project.console),
    can.observe(project.logs),
    can.observe(agent.usage),
    can.manage(agent.usage),
  ],
})
