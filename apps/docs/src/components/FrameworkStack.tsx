import { type ReactNode, useId } from "react"
import { extrude, planes, project } from "./stack/camera"
import { Build, Carrier, Connect, Model, Prepare } from "./stack/layers"
import { LEVELS, SLAB, STEP, type StackLayer, stepNames, threads, VIEW } from "./stack/layout"
import { FILTERS, TOP } from "./stack/solids"
import type { ScenarioPhase } from "./useStackScenario"
import "./frameworkStack.css"

const top = extrude(planes.top, project(0, SLAB.d), SLAB.w, SLAB.d, SLAB.r, [0, SLAB.h]).face

export function FrameworkStack({
  activeLayer,
  phase,
}: {
  activeLayer: StackLayer | null
  phase: ScenarioPhase
}) {
  const id = useId()

  return (
    <svg
      className="framework-stack"
      viewBox={`${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`}
      role="img"
      aria-labelledby={`${id}-title ${id}-description`}
      data-active={activeLayer ?? "none"}
      data-phase={phase}
    >
      <title id={`${id}-title`}>From customer context to an approved quote</title>
      <desc id={`${id}-description`}>
        Pipedrive, CompanyCam, Google Drive, and PandaDoc connect to a shared model of customers,
        sites, quotes, and contracts. Prepared data flows up to an app, an agent, and an approval
        workflow. Approving the quote sends an action back down to PandaDoc. This is an interactive
        illustration with fictional data; it does not create an external document.
      </desc>
      <defs>
        <clipPath id={TOP}>
          <path d={top} />
        </clipPath>
        <Blur id={FILTERS.contact} amount={1} />
        <Blur id={FILTERS.cast} amount={4.5} />
        <Blur id={FILTERS.float} amount={17} />
      </defs>
      {/* Lowest first: every slab covers the threads that rise behind it. */}
      <Stage layer="connect">
        <Connect phase={phase} />
      </Stage>
      <Stage layer="prepare">
        <Prepare phase={phase} />
      </Stage>
      <Stage layer="model">
        <Model phase={phase} />
      </Stage>
      <Stage layer="build">
        <Build phase={phase} />
      </Stage>
      <g className="stack-return">
        <path className="stack-thread" d={threads.writeBack} />
        <text
          className="stack-step-name stack-step-name-on-thread"
          textAnchor="middle"
          transform={`translate(${stepNames.action.x} ${stepNames.action.y}) rotate(-90)`}
          y="3.6"
        >
          action
        </text>
        {/* After the word, so the block passes in front of it. */}
        {phase === "publishing" && (
          <Carrier along={threads.writeBack} duration={2000} delay={1000} />
        )}
      </g>
    </svg>
  )
}

function Stage({ layer, children }: { layer: StackLayer; children: ReactNode }) {
  return (
    <g transform={`translate(0 ${LEVELS[layer] * STEP})`}>
      <g className="stack-stage" data-layer={layer}>
        {children}
      </g>
    </g>
  )
}

function Blur({ id, amount }: { id: string; amount: number }) {
  return (
    <filter id={id} x="-40%" y="-80%" width="180%" height="260%">
      <feGaussianBlur stdDeviation={amount} />
    </filter>
  )
}
