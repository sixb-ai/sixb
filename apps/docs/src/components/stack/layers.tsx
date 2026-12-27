import type { ReactNode } from "react"
import { type ScenarioPhase, scenario } from "../useStackScenario"
import { matrix, path, planes, project, route } from "./camera"
import { APPROVE, ROW, SCREEN, SLAB, STEP, stepNames, threads } from "./layout"
import { Disc, EdgeLabel, FILTERS, Ground, Shadow, Sheet, Slab } from "./solids"

// The four layers, each drawn around its own origin: the front-left corner of its slab's top face.
// Things further away come first, so nearer ones cover them.

const SIXB_MARK =
  "M15.94,471.64l67.46,455.36,599.79-189.73,380.88-355.72L368.99,153C243.22,266.91,122.33,375.93,15.94,471.64Z"

const outline = (z: number) =>
  path([project(8, 4, z), project(SLAB.w, 4, z), project(SLAB.w, SLAB.d, z), project(8, SLAB.d, z)])

/** The soft pool of shade under a slab: on the page for the lowest, on the slab below for others. */
function Float({ model = false }: { model?: boolean }) {
  return (
    <path
      className={model ? "stack-float stack-float-blue" : "stack-float"}
      d={outline(-52)}
      filter={`url(#${FILTERS.float})`}
    />
  )
}

const CELL = 25

function Base({ under, children }: { under?: "paper" | "blue"; children?: ReactNode }) {
  const { w, d, h, r } = SLAB
  return (
    <>
      <Slab x={0} y={0} z={-h} w={w} d={d} h={h} r={r} material={children ? "blue" : "paper"}>
        {children ?? <path className="stack-grid" d={GRID} />}
      </Slab>
      {/* The slab above shades this one, not the things standing on it. */}
      {under && (
        <g transform={`translate(0 ${-STEP})`}>
          <Float model={under === "blue"} />
        </g>
      )}
    </>
  )
}

// The model's cells, still empty, on every other slab.
const GRID = [
  ...Array.from({ length: SLAB.w / CELL - 1 }, (_, i) => `M${(i + 1) * CELL} 0V${SLAB.d}`),
  ...Array.from({ length: SLAB.d / CELL - 1 }, (_, i) => `M0 ${(i + 1) * CELL}H${SLAB.w}`),
].join("")

/** Work on its way: a small block that rides the thread. */
export function Carrier({
  along,
  duration,
  delay = 0,
}: {
  along: string
  duration: number
  delay?: number
}) {
  const [w, d, h] = [9, 9, 9]
  const at = (x: number, y: number, z: number) => project(x - w / 2, y - d / 2, z - h / 2)
  return (
    <g
      className="stack-carrier"
      style={{
        offsetPath: `path("${along}")`,
        animationDuration: `${duration}ms`,
        animationDelay: `${delay}ms`,
      }}
    >
      <path
        className="stack-carrier-top"
        d={path([at(0, 0, h), at(w, 0, h), at(w, d, h), at(0, d, h)])}
      />
      <path
        className="stack-carrier-near"
        d={path([at(0, 0, h), at(w, 0, h), at(w, 0, 0), at(0, 0, 0)])}
      />
      <path
        className="stack-carrier-far"
        d={path([at(w, 0, h), at(w, d, h), at(w, d, 0), at(w, 0, 0)])}
      />
    </g>
  )
}

/** The name of the step between two layers, beside the thread that makes it. */
function Step({ x, y, children }: { x: number; y: number; children: string }) {
  return (
    <text className="stack-step-name" x={x} y={y}>
      {children}
    </text>
  )
}

/** Grey bars standing in for text nobody needs to read. */
function Bar({ x, y, w, h = 4.6 }: { x: number; y: number; w: number; h?: number }) {
  return <rect className="stack-bar" x={x} y={y} width={w} height={h} rx={h / 2} />
}

function Tick({ x, y, r = 6.5 }: { x: number; y: number; r?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${r / 6.5})`}>
      <circle className="stack-accent" r="6.5" />
      <path className="stack-tick" d="m-2.9 .2 2 2 3.9 -4.2" />
    </g>
  )
}

const connectors = [
  { name: "PandaDoc", logo: "pandadoc.png", x: 10 },
  { name: "Pipedrive", logo: "pipedrive.png", x: 100 },
  { name: "CompanyCam", logo: "companycam.png", x: 190 },
  { name: "Google Drive", logo: "google-drive.svg", x: 280 },
]

export function Connect({ phase }: { phase: ScenarioPhase }) {
  return (
    <>
      <Float />
      <Base under="paper" />
      <Ground>
        {connectors.map(({ name, x }) => (
          <Shadow key={name} x={x + 9} y={64} w={38} d={12} height={50} />
        ))}
      </Ground>
      <path className="stack-thread" d={threads.sync} />
      {phase === "ingest" && <Carrier along={threads.sync} {...scenario.ingest.carrier} />}
      {connectors.map(({ name, logo, x }) => (
        <g key={name}>
          <Sheet x={x} y={64} w={56} h={56} d={12} r={14} material="tile">
            <image href={`/assets/landing/${logo}`} x="13" y="13" width="30" height="30" />
            {name === "PandaDoc" && (
              <g className="stack-appear" data-on={phase === "created"}>
                <circle className="stack-badge" cx="51" cy="5" r="9.5" />
                <Tick x={51} y={5} r={7.5} />
              </g>
            )}
          </Sheet>
          <EdgeLabel x={x + 27}>{name}</EdgeLabel>
        </g>
      ))}
      <Step {...stepNames.sync}>sync</Step>
    </>
  )
}

// The same six records before and after the pipeline: scattered, then in columns.
const columns = [10, 49, 86]
const widths = [
  [22, 26, 16],
  [26, 20, 20],
  [18, 26, 18],
  [24, 24, 22],
  [20, 18, 20],
  [26, 24, 16],
]
const scatter = [
  [5, 2, 6],
  [-3, 0, 6],
  [5, 3, 6],
  [-3, 6, 3],
  [2, -7, 8],
  [7, 3, -3],
]
const missing = new Set(["1-2", "4-0", "3-1"])
const QUOTE_ROW = 2

function Table({ x, y, raw = false, lit }: { x: number; y: number; raw?: boolean; lit: boolean }) {
  const w = 118
  const row = 14.6
  return (
    <>
      <Shadow x={x} y={y} w={w} d={112} height={16} />
      <Slab x={x} y={y} w={w} d={112} h={ROW.z} r={7}>
        <path className="stack-hairline" d={`M0 19H${w}`} />
        {columns.map((u) => (
          <rect key={u} className="stack-head" x={u} y="7.4" width="17" height="4.6" rx="2.3" />
        ))}
        {!raw && (
          <rect
            className="stack-row"
            data-on={lit}
            x="4"
            y={21.4 + QUOTE_ROW * row}
            width={w - 8}
            height="12.6"
            rx="4"
          />
        )}
        {widths.flatMap((line, i) =>
          line.map((width, j) =>
            raw && missing.has(`${i}-${j}`) ? null : (
              <rect
                key={`${i}-${columns[j]}`}
                className="stack-value"
                data-on={lit && i === QUOTE_ROW}
                x={columns[j]! + (raw ? scatter[i]![j]! : 0)}
                y={25.4 + i * row + (raw ? scatter[i]![j]! * 0.34 : 0)}
                width={width}
                height="4.6"
                rx="2.3"
              />
            )
          )
        )}
      </Slab>
    </>
  )
}

/** Where the thread leaves a surface. */
function Port({ x, y, z }: { x: number; y: number; z: number }) {
  return (
    <g transform={matrix(planes.top, project(x, y, z))}>
      <circle className="stack-port" r="4.2" />
    </g>
  )
}

export function Prepare({ phase }: { phase: ScenarioPhase }) {
  return (
    <>
      <Base under="blue" />
      <Table x={20} y={44} raw lit={phase !== "ingest"} />
      <Table x={228} y={44} lit={phase !== "ingest" && phase !== "prepare"} />
      <path className="stack-thread" d={threads.pipeline} />
      {phase === "prepare" && <Carrier along={threads.pipeline} {...scenario.prepare.carrier} />}
      <Shadow x={162} y={78} w={42} d={42} height={34} />
      <Slab x={162} y={78} w={42} d={42} h={34} r={9} />
      <g transform={matrix(planes.front, project(183, 78, 17))}>
        <path
          className="stack-braces"
          d="M-5 -8.5C-8.6 -8.5 -8 -5.6 -8 -3.6S-8.8 -.4 -10.6 0C-8.8 .4 -8 1.6 -8 3.6S-8.6 8.5 -5 8.5M5 -8.5C8.6 -8.5 8 -5.6 8 -3.6S8.8 -.4 10.6 0C8.8 .4 8 1.6 8 3.6S8.6 8.5 5 8.5"
        />
      </g>
      <Port {...ROW} />
      <path className="stack-thread" d={threads.projection} />
      {phase === "model" && <Carrier along={threads.projection} {...scenario.model.carrier} />}
      <Step {...stepNames.projection}>projection</Step>
      <EdgeLabel x={44}>Dataset</EdgeLabel>
      <EdgeLabel x={164}>Pipeline</EdgeLabel>
      <EdgeLabel x={252}>Dataset</EdgeLabel>
    </>
  )
}

const cells = Array.from({ length: (SLAB.w / CELL) * (SLAB.d / CELL) }, (_, n) => {
  const i = n % (SLAB.w / CELL)
  const j = Math.floor(n / (SLAB.w / CELL))
  // A fixed scramble, so the mosaic is the same on every render.
  let h = Math.imul(i + 11, 374761393) ^ Math.imul(j + 5, 668265263)
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  const pick = ((h ^ (h >>> 16)) >>> 0) / 2 ** 32
  const tint = pick > 0.86 ? "light" : pick < 0.2 ? "deep" : pick < 0.45 ? "violet" : "plain"
  // How far the cell is from where the projection arrives.
  const reach = Math.hypot((i + 0.5) * CELL - ROW.x, SLAB.d - (j + 0.5) * CELL - ROW.y)
  return { key: `${i}-${j}`, x: i * CELL, y: j * CELL, tint, reach }
})

function Mosaic() {
  return (
    <>
      <clipPath id="stack-model">
        <rect width={SLAB.w} height={SLAB.d} rx={SLAB.r} />
      </clipPath>
      <g clipPath="url(#stack-model)">
        {cells.map(({ key, x, y, tint, reach }) => (
          <rect
            key={key}
            className={`stack-cell stack-cell-${tint}`}
            x={x + 0.4}
            y={y + 0.4}
            width={CELL - 0.8}
            height={CELL - 0.8}
            rx="1.4"
            style={{ animationDelay: `${Math.round(620 + reach * 3)}ms` }}
          />
        ))}
      </g>
    </>
  )
}

function Building({ x, y, z }: { x: number; y: number; z: number }) {
  const [w, d, h] = [40, 32, 80]
  const floors = [9, 21.5, 34, 46.5]
  return (
    <>
      <Slab x={x} y={y} z={z} w={w} d={d} h={h} r={2.5} material="plaster">
        <rect className="stack-roof-wall" x="4" y="4" width={w - 8} height={d - 8} rx="1" />
        <rect className="stack-roof" x="4" y="7" width={w - 8} height={d - 11} rx="1" />
      </Slab>
      <g className="stack-window" transform={matrix(planes.front, project(x, y, z + h))}>
        {floors.flatMap((v) =>
          [6, 16.5, 27].map((u) => (
            <rect key={`${u}-${v}`} x={u} y={v} width="7" height="8" rx="1" />
          ))
        )}
        <rect className="stack-accent" x="15" y="61" width="10" height="19" rx="1.2" />
        <rect x="6" y="61" width="5" height="11" rx="1" />
        <rect x="29" y="61" width="5" height="11" rx="1" />
      </g>
      <g className="stack-window-far" transform={matrix(planes.side, project(x + w, y, z + h))}>
        {[...floors, 61].flatMap((v) =>
          [6, 19].map((u) => <rect key={`${u}-${v}`} x={u} y={v} width="9" height="8" rx="1" />)
        )}
      </g>
    </>
  )
}

const BODY = "M-12.5 1C-13 -14 -13.5 -34 0 -34S13 -14 12.5 1C12.5 7.8 -12.5 7.8 -12.5 1Z"

/** Someone, as the Why Sixb story draws people. */
function Person({ x, y, z }: { x: number; y: number; z: number }) {
  const [cx, cy] = project(x, y, z)
  return (
    <g transform={`translate(${cx.toFixed(2)} ${cy.toFixed(2)})`}>
      <linearGradient id="stack-person" x1="0" x2="1" y1="0" y2="0">
        <stop offset="0" style={{ stopColor: "var(--stack-person-near)" }} />
        <stop offset=".3" style={{ stopColor: "var(--stack-person-glint)" }} />
        <stop offset="1" style={{ stopColor: "var(--stack-person-far)" }} />
      </linearGradient>
      <radialGradient id="stack-person-head" cx=".36" cy=".3" r=".75">
        <stop offset="0" style={{ stopColor: "var(--stack-person-glint)" }} />
        <stop offset="1" style={{ stopColor: "var(--stack-person-far)" }} />
      </radialGradient>
      <path d={BODY} fill="url(#stack-person)" />
      <clipPath id="stack-person-body">
        <path d={BODY} />
      </clipPath>
      <circle
        className="stack-person-neck"
        cx="1"
        cy="-39"
        r="11.5"
        clipPath="url(#stack-person-body)"
      />
      <circle cx="0" cy="-41.5" r="11" fill="url(#stack-person-head)" />
    </g>
  )
}

export function Model({ phase }: { phase: ScenarioPhase }) {
  return (
    <>
      <Base under="paper">
        <Mosaic />
      </Base>
      <g className="stack-link">
        <path
          d={route(
            [
              [60, 132],
              [250, 132],
            ],
            0
          )}
        />
        <path
          d={route(
            [
              [134, 58],
              [134, 132],
            ],
            0
          )}
        />
        <path
          d={route(
            [
              [134, 58],
              [250, 58],
              [250, 100],
            ],
            14
          )}
        />
        <path
          d={route(
            [
              [250, 100],
              [334, 100],
            ],
            0
          )}
        />
      </g>
      <path className="stack-thread stack-riser" d={threads.use} />
      {phase === "ready" && <Carrier along={threads.use} {...scenario.ready.carrier} />}
      <g className="stack-on-blue">
        <Shadow x={29} y={101} w={62} d={62} height={26} circle />
        <Disc x={60} y={132} radius={32} h={5} />
        <Shadow x={40} y={117} z={5} w={40} d={32} height={10} />
        <Building x={40} y={117} z={5} />

        <Shadow x={210} y={60} w={80} d={80} height={26} circle />
        <Disc x={250} y={100} radius={42} h={5} />
        <Shadow x={217} y={97} z={5} w={66} d={7} height={12} />
        <g className="stack-quote">
          <Sheet x={213} y={97} z={5} w={74} h={90} d={7} r={5} material="plaster">
            <text x="9" y="20" className="stack-title">
              Q-1042
            </text>
            <Bar x={9} y={31} w={46} />
            <Bar x={9} y={41} w={34} />
            <Bar x={9} y={51} w={52} />
            <path className="stack-hairline" d="M9 64H65" />
            <text x="9" y="80" className="stack-title stack-blue-text">
              $12,400
            </text>
          </Sheet>
        </g>

        <Shadow x={307} y={73} w={54} d={54} height={20} circle />
        <Disc x={334} y={100} radius={29} h={5} />
        <Shadow x={313} y={97} z={5} w={42} d={6} height={10} />
        <Sheet x={310} y={97} z={5} w={48} h={62} d={6} r={4} material="plaster">
          <Bar x={8} y={10} w={18} h={4} />
          <Bar x={8} y={19} w={32} h={4} />
          <Bar x={8} y={27.5} w={27} h={4} />
          <path
            className="stack-signature"
            d="M8.5 50C13 38 16.5 36 14.5 46.500S20.5 43 22 45.500S27 48.5 31 45.5"
          />
        </Sheet>

        <Shadow x={110} y={34} w={48} d={48} height={20} circle />
        <Disc x={134} y={58} radius={24} h={5} />
        <Shadow x={122} y={46} z={5} w={24} d={24} height={12} circle />
        <Person x={134} y={58} z={5} />

        <EdgeLabel x={92}>Site</EdgeLabel>
        <EdgeLabel x={136}>Customer</EdgeLabel>
        <EdgeLabel x={262}>Quote</EdgeLabel>
        <EdgeLabel x={332}>Contract</EdgeLabel>
      </g>
    </>
  )
}

const steps = ["Draft", "Approve", "Send"]
const doneSteps: Record<ScenarioPhase, number> = {
  idle: 1,
  ingest: 0,
  prepare: 0,
  model: 0,
  ready: 1,
  publishing: 2,
  created: 3,
}
const reply: Record<ScenarioPhase, string> = {
  idle: "is ready.",
  ingest: "in progress.",
  prepare: "in progress.",
  model: "in progress.",
  ready: "is ready.",
  publishing: "approved.",
  created: "sent.",
}

export function Build({ phase }: { phase: ScenarioPhase }) {
  const done = doneSteps[phase]
  return (
    <>
      <Base />
      <Ground>
        <Shadow x={24} y={66} w={118} d={9} height={84} />
        <Shadow x={174} y={66} w={94} d={9} height={76} />
        <Shadow x={300} y={66} w={78} d={9} height={84} />
      </Ground>
      <path className="stack-thread" d={threads.surfaces} />
      {phase === "publishing" && (
        <Carrier along={threads.surfaces} {...scenario.publishing.carrier} />
      )}

      <Sheet {...SCREEN} d={9} r={10} material="screen">
        <text x="13" y="23.5" className="stack-title">
          Quotes
        </text>
        <rect className="stack-wash" x="6" y="33" width="122" height="25" rx="6" />
        <text x="13" y="50" className="stack-copy">
          Q-1042
        </text>
        <text x="121" y="50" className="stack-copy stack-blue-text" textAnchor="end">
          $12,400
        </text>
        <Bar x={13} y={67.5} w={36} />
        <Bar x={97} y={67.5} w={24} />
        <g className="stack-approve" data-state={done === 0 ? "off" : done === 1 ? "on" : "done"}>
          <rect x={APPROVE.x} y={APPROVE.y} width={APPROVE.w} height={APPROVE.h} rx="6" />
          <text x="96" y="95.6" className="stack-small" textAnchor="middle">
            {done > 1 ? "Approved" : "Approve"}
          </text>
        </g>
      </Sheet>
      <EdgeLabel x={46}>Apps</EdgeLabel>

      <Sheet x={166} y={66} w={110} h={100} d={9} r={10} material="screen">
        <rect className="stack-accent" x="17" y="9.5" width="85" height="20" rx="8" />
        <text x="59.5" y="23.4" className="stack-small stack-white-text" textAnchor="middle">
          Draft a quote
        </text>
        <g className="stack-ink" transform="translate(9.5 36.5) scale(.0125)">
          <path d={SIXB_MARK} />
        </g>
        <text x="27" y="47.5" className="stack-copy">
          Q-1042
        </text>
        <text x="27" y="62.5" className="stack-copy stack-quiet-text">
          {reply[phase]}
        </text>
        <rect className="stack-field" x="8" y="74" width="94" height="18" rx="9" />
        <circle className="stack-ink" cx="93" cy="83" r="5.5" />
        <path className="stack-send" d="M93 85.800V80.500M90.7 82.6 93 80.3 95.3 82.6" />
      </Sheet>
      <EdgeLabel x={196}>Agents</EdgeLabel>

      <Sheet x={292} y={66} w={92} h={108} d={9} r={10} material="screen">
        {steps.map((step, i) => {
          const y = 23 + i * 31
          return (
            <g key={step}>
              {i < 2 && (
                <path className="stack-step-line" data-on={done > i} d={`M19 ${y + 9}V${y + 22}`} />
              )}
              <circle className="stack-step" data-on={done === i} cx="19" cy={y} r="5.7" />
              <g className="stack-appear" data-on={done > i}>
                <Tick x={19} y={y} />
              </g>
              <text
                x="33"
                y={y + 4.6}
                className={done >= i ? "stack-copy" : "stack-copy stack-quiet-text"}
              >
                {step}
              </text>
            </g>
          )
        })}
      </Sheet>
      <EdgeLabel x={318}>Workflows</EdgeLabel>
    </>
  )
}
