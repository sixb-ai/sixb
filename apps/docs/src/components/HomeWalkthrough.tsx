"use client"

import { ArrowDown, ArrowRight, ArrowUpRight, Check, Copy } from "lucide-react"
import Link from "next/link"
import { useRef, useState } from "react"
import { BuildWithAI } from "./BuildWithAI"
import { FrameworkStack } from "./FrameworkStack"
import { FrameworkStory, type FrameworkStoryHandle } from "./FrameworkStory"
import { approveTarget, layerShape, layerTop, type StackLayer } from "./stack/layout"
import { useClipboard } from "./useClipboard"
import { useStackScenario } from "./useStackScenario"
import "./homeWalkthrough.css"

const createCommand = "bun create sixb my-app"

const layers: { id: StackLayer; name: string; caption: string }[] = [
  { id: "build", name: "Build", caption: "Put that model to work" },
  { id: "model", name: "Model", caption: "Define objects, relationships, and actions" },
  { id: "prepare", name: "Prepare", caption: "Shape data for your model" },
  { id: "connect", name: "Connect", caption: "Bring your existing systems together" },
]

export function HomeWalkthrough() {
  const [hovered, setHovered] = useState<StackLayer | null>(null)
  const scenario = useStackScenario()
  const story = useRef<FrameworkStoryHandle>(null)
  const { status: copyStatus, copy: copyCommand } = useClipboard(createCommand)

  function showExample() {
    story.current?.goTo("connect")
  }

  function selectLayer(id: StackLayer) {
    story.current?.goTo(id === "build" ? "operate" : id)
  }

  return (
    <div className="framework-home">
      <section className="framework-hero" aria-labelledby="framework-title">
        <div className="framework-intro">
          <h1 id="framework-title">
            <span>Model your domain.</span>
            <span>Put it to work.</span>
          </h1>
          <p className="framework-summary">
            A TypeScript framework for <span>ontology-powered apps and AI.</span>
          </p>
          <div className="framework-starting-point">
            <div className="framework-intro-links">
              <Link className="framework-start" href="/get-started">
                Get Started <ArrowRight size={15} aria-hidden="true" />
              </Link>
              <BuildWithAI />
            </div>
            <div className="framework-command">
              <code>
                bun create sixb <span>my-app</span>
              </code>
              <button
                type="button"
                className="framework-copy"
                onClick={copyCommand}
                aria-label={copyStatus === "copied" ? "Command copied" : "Copy create command"}
              >
                {copyStatus === "copied" ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
                <span>{copyStatus === "copied" ? "Copied" : "Copy"}</span>
              </button>
              <span
                className={copyStatus === "error" ? "framework-copy-message" : "sr-only"}
                role="status"
              >
                {copyStatus === "copied"
                  ? "Create command copied to clipboard."
                  : copyStatus === "error"
                    ? "Select the command to copy it manually."
                    : ""}
              </span>
            </div>
            <div className="framework-live-example">
              <p>Live example</p>
              <nav aria-label="Live Northline example">
                {[
                  ["Northline", "https://northline.sixb.ai/"],
                  ["API docs", "https://northline.sixb.ai/docs"],
                ].map(([label, href]) => (
                  <a key={href} href={href} target="_blank" rel="noopener noreferrer">
                    {label} <ArrowUpRight size={13} aria-hidden="true" />
                  </a>
                ))}
              </nav>
            </div>
          </div>
        </div>

        <div className="framework-visual" ref={scenario.visual} data-playing={scenario.playing}>
          <div className="framework-picture">
            <FrameworkStack activeLayer={hovered} phase={scenario.phase} />
            <button
              type="button"
              className="framework-approve"
              style={approveTarget()}
              aria-label="Approve quote Q-1042 in the demo"
              disabled={!scenario.approvable}
              onClick={scenario.approve}
            />
          </div>
          <div className="framework-layers">
            {layers.map(({ id, name, caption }) => (
              <button
                key={id}
                type="button"
                className="framework-layer"
                aria-controls="explore-the-code"
                onMouseEnter={() => setHovered(id)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(id)}
                onBlur={() => setHovered(null)}
                onClick={() => selectLayer(id)}
              >
                {/* The slab itself is part of the button. */}
                <span
                  className="framework-layer-shape"
                  style={{ clipPath: layerShape(id) }}
                  aria-hidden="true"
                />
                <span className="framework-layer-text" style={{ top: layerTop(id) }}>
                  <span className="framework-layer-name">
                    {name} <ArrowDown size={13} aria-hidden="true" />
                  </span>
                  <span className="framework-layer-caption">{caption}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </section>

      <div className="framework-explore">
        <button
          type="button"
          className="framework-scroll-cue"
          onClick={showExample}
          aria-label="Explore the framework"
          aria-controls="explore-the-code"
          title="Explore the framework"
        >
          <ArrowDown size={20} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>

      <FrameworkStory ref={story} />
    </div>
  )
}
