import { useObjectsQuery } from "@sixb/client/hooks"
import { objects } from "@sixb/client/query"
import { cn } from "@sixb/ui/lib/utils"
import { ChevronRight } from "lucide-react"
import { useMemo, useState } from "react"
import { Link } from "react-router-dom"
import { Technician } from "../../ontology/field-service/technician"
import { WorkOrder } from "../../ontology/field-service/work-order"
import { SearchField, SortSelect, ViewPills } from "../_components/list-controls"
import {
  formatDateTime,
  humanize,
  initials,
  PageHeader,
  QueryState,
  Section,
  StatusBadge,
} from "../_components/ui"
import type { QueryRow } from "../_lib/query-types"
import { openWorkOrders } from "../_lib/service-cases"
import { currentWork } from "../_lib/technicians"

const techniciansQuery = objects(Technician).query().orderBy(Technician.p.name, "asc").limit(100)
const workOrdersQuery = openWorkOrders
  .expand(WorkOrder.l.assignee)
  .expand(WorkOrder.l.serviceCase)
  .expand(WorkOrder.l.equipment)
  .orderBy(WorkOrder.p.scheduledStart, "asc")
  .limit(100)

const workUnderWay = new Set(["en_route", "on_site", "paused"])

const views = [
  ["all", "All"],
  ["available", "Available"],
  ["assigned", "Assigned"],
  ["off_duty", "Off duty"],
] as const

const sortOptions = [
  ["availability", "By availability"],
  ["name", "By name"],
  ["territory", "By territory"],
] as const

type View = (typeof views)[number][0]
type Sort = (typeof sortOptions)[number][0]
type TechnicianRow = QueryRow<typeof techniciansQuery>
type WorkOrderRow = QueryRow<typeof workOrdersQuery>

export default function TechniciansPage() {
  const technicians = useObjectsQuery(techniciansQuery)
  const workOrders = useObjectsQuery(workOrdersQuery)
  const [view, setView] = useState<View>("all")
  const [sort, setSort] = useState<Sort>("availability")
  const [search, setSearch] = useState("")
  const allTechnicians = useMemo(() => technicians.data?.objects ?? [], [technicians.data])
  // Each technician's current job, worked out once rather than per row.
  const assignments = useMemo(() => {
    const work = new Map<string, WorkOrderRow[]>()
    for (const workOrder of workOrders.data?.objects ?? []) {
      const assigneeId = workOrder.links.assignee?.primaryId
      if (assigneeId) work.set(assigneeId, [...(work.get(assigneeId) ?? []), workOrder])
    }
    return new Map(
      [...work].map(([technicianId, open]) => [technicianId, currentWork(open, workUnderWay)])
    )
  }, [workOrders.data])
  const rows = useMemo(() => {
    const normalized = search.trim().toLowerCase()
    return allTechnicians
      .filter((technician) => {
        if (view !== "all" && technician.properties.availability !== view) return false
        if (!normalized) return true
        const assignment = assignments.get(technician.primaryId)
        return [
          technician.properties.name,
          technician.properties.email,
          technician.properties.phone,
          humanize(technician.properties.territory),
          humanize(technician.properties.certification),
          assignment?.properties.number,
          assignment?.properties.title,
          assignment?.links.equipment?.properties.name,
        ].some((value) => value?.toLowerCase().includes(normalized))
      })
      .sort((left, right) => compareTechnicians(left, right, sort))
  }, [allTechnicians, assignments, search, sort, view])

  const counts = Object.fromEntries(
    views.map(([value]) => [
      value,
      allTechnicians.filter(
        (technician) => value === "all" || technician.properties.availability === value
      ).length,
    ])
  )

  return (
    <div>
      <PageHeader
        title="Technicians"
        description="Who is free, where they cover, and what each person is working on."
        action={
          <>
            <SearchField
              label="Search technicians"
              value={search}
              onChange={setSearch}
              placeholder="Search people, territories, work"
            />
            <SortSelect
              label="Sort technicians"
              value={sort}
              options={sortOptions}
              onChange={setSort}
            />
          </>
        }
      >
        <ViewPills
          label="Technician views"
          views={views}
          value={view}
          counts={counts}
          onChange={setView}
        />
      </PageHeader>

      <Section className="overflow-hidden">
        <QueryState
          loading={technicians.isLoading || workOrders.isLoading}
          error={technicians.isError || workOrders.isError}
          empty={rows.length === 0}
          emptyMessage={
            search ? "No technicians match that search." : "No technicians in this view."
          }
        >
          <ul>
            {rows.map((technician) => (
              <TechnicianListRow
                key={technician.primaryId}
                technician={technician}
                assignment={assignments.get(technician.primaryId)}
              />
            ))}
          </ul>
        </QueryState>
      </Section>
    </div>
  )
}

function TechnicianListRow({
  technician,
  assignment,
}: {
  technician: TechnicianRow
  assignment: WorkOrderRow | undefined
}) {
  const { availability } = technician.properties
  const offDuty = availability === "off_duty"
  // Without a job: off shift, assigned but not yet scheduled, or free.
  const idle =
    availability === "off_duty"
      ? { detail: "Not on shift", when: "Off shift" }
      : availability === "assigned"
        ? { detail: "Assigned; no visit scheduled yet", when: "Awaiting a visit" }
        : { detail: "Ready for dispatch", when: "Available now" }
  const assignmentDetail = assignment
    ? [
        assignment.properties.number,
        humanize(assignment.properties.status),
        assignment.links.equipment?.properties.name,
        assignment.links.serviceCase?.properties.number,
      ]
        .filter(Boolean)
        .join(" · ")
    : idle.detail

  return (
    <li className="border-t border-border/70 first:border-t-0">
      <Link
        to={`/technicians/${encodeURIComponent(technician.primaryId)}`}
        className="group flex items-center gap-4 px-5 py-4 transition-colors hover:bg-black/[0.02] focus-visible:bg-black/[0.03] focus-visible:outline-none sm:px-6 dark:hover:bg-white/[0.03]"
      >
        <span
          className={cn(
            "flex size-11 shrink-0 items-center justify-center rounded-full text-[15px] font-semibold tracking-[-0.01em]",
            offDuty ? "bg-muted text-muted-foreground" : "bg-[var(--northline-tint)] text-primary"
          )}
          aria-hidden="true"
        >
          {initials(technician.properties.name)}
        </span>

        <span className="grid min-w-0 flex-1 gap-x-8 gap-y-2.5 md:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] md:items-center">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 items-center justify-between gap-3">
              <span
                className={cn(
                  "truncate text-[16px] font-semibold tracking-[-0.01em] group-hover:text-primary",
                  offDuty && "text-foreground/60"
                )}
              >
                {technician.properties.name}
              </span>
              <span className="md:hidden">
                <StatusBadge value={technician.properties.availability} />
              </span>
            </span>
            <span className="truncate text-[13.5px] text-muted-foreground">
              {humanize(technician.properties.territory)} ·{" "}
              {humanize(technician.properties.certification)} certified
            </span>
          </span>

          <span className="flex min-w-0 flex-col gap-0.5">
            <span
              className={cn(
                "truncate text-[14.5px] font-medium",
                assignment ? "text-foreground" : "text-foreground/60"
              )}
            >
              {assignment ? assignment.properties.title : "No current assignment"}
            </span>
            <span className="truncate text-[13px] text-muted-foreground tabular-nums">
              {assignmentDetail}
              {assignment ? (
                <span className="md:hidden">
                  {" "}
                  · {formatDateTime(assignment.properties.scheduledStart)}
                </span>
              ) : null}
            </span>
          </span>
        </span>

        <span className="hidden w-44 shrink-0 flex-col items-end gap-1.5 md:flex">
          <StatusBadge value={technician.properties.availability} />
          <span className="text-[13px] text-muted-foreground tabular-nums">
            {assignment ? formatDateTime(assignment.properties.scheduledStart) : idle.when}
          </span>
        </span>

        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground/50 group-hover:text-muted-foreground"
          aria-hidden="true"
        />
      </Link>
    </li>
  )
}

function compareTechnicians(left: TechnicianRow, right: TechnicianRow, sort: Sort): number {
  if (sort === "name") return left.properties.name.localeCompare(right.properties.name)
  if (sort === "territory") {
    return (
      left.properties.territory.localeCompare(right.properties.territory) ||
      left.properties.name.localeCompare(right.properties.name)
    )
  }
  const availability =
    availabilityPriority(right.properties.availability) -
    availabilityPriority(left.properties.availability)
  return (
    availability ||
    left.properties.territory.localeCompare(right.properties.territory) ||
    left.properties.name.localeCompare(right.properties.name)
  )
}

function availabilityPriority(status: string): number {
  return { available: 30, assigned: 20, off_duty: 0 }[
    status as "available" | "assigned" | "off_duty"
  ]
}
