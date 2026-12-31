import { describe, expect, test } from "bun:test"
import type { SpeechRecognizer, SpeechRecognizerHandlers } from "@sixb/ui/lib/speech"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render } from "@testing-library/react"
import { Composer, type ComposerProps } from "../src/agent/components/composer"
import { installDom } from "./helpers/dom"
import { composerLayout } from "./helpers/layout"

installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "MutationObserver",
  "ResizeObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

type FakeSession = {
  readonly handlers: SpeechRecognizerHandlers
  stopped: boolean
  aborted: boolean
}

/** A recognizer the test plays: each session's handlers are called by hand. */
function fakeRecognizer() {
  const sessions: FakeSession[] = []
  const recognizer: SpeechRecognizer = {
    id: "fake",
    isSupported: () => true,
    start: (_options, handlers) => {
      const session: FakeSession = { handlers, stopped: false, aborted: false }
      sessions.push(session)
      return {
        stop: () => {
          session.stopped = true
        },
        abort: () => {
          session.aborted = true
          handlers.onEnd?.()
        },
      }
    },
  }

  return { recognizer, sessions }
}

function renderComposer(props: Partial<ComposerProps>) {
  const queryClient = new QueryClient()
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Composer onSend={() => {}} {...props} />
    </QueryClientProvider>
  )
  const rerender = (next: Partial<ComposerProps>) =>
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <Composer onSend={() => {}} {...props} {...next} />
      </QueryClientProvider>
    )
  const input = () => view.getByLabelText("Message") as HTMLTextAreaElement
  return { ...view, rerender, input }
}

/** Types as the reader does: the draft is kept once the key is up. */
function type(view: ReturnType<typeof renderComposer>, value: string) {
  fireEvent.input(view.input(), { target: { value } })
  fireEvent.keyUp(view.input(), { key: value.at(-1) ?? "a" })
}

/** Presses the microphone and opens it: the recording bar is up. */
function startDictation(view: ReturnType<typeof renderComposer>, session: () => FakeSession) {
  fireEvent.click(view.getByLabelText("Start dictation"))
  act(() => session().handlers.onStart?.())
  expect(view.getByLabelText("Done")).toBeTruthy()
}

describe("Composer dictation", () => {
  // Removal proof: drop onAudioEnd from useSpeechRecognition; the bar still says it listens.
  test("a recording that stops on its own shows as transcribing", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer })
    startDictation(view, () => sessions[0]!)

    act(() => sessions[0]?.handlers.onAudioEnd?.())

    expect(view.input().placeholder).toBe("Transcribing…")
    expect(view.getByLabelText("Done").getAttribute("aria-disabled")).toBe("true")
  })

  test("the transcript lands in the input, focused with the caret after it", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer })
    startDictation(view, () => sessions[0]!)

    act(() => {
      sessions[0]?.handlers.onResult?.({ transcript: "Remind Alice", isFinal: true })
      sessions[0]?.handlers.onEnd?.()
    })

    expect(view.input().value).toBe("Remind Alice")
    expect(document.activeElement).toBe(view.input())
    expect(view.input().selectionStart).toBe("Remind Alice".length)
  })

  // Removal proof: drop the effect that refocuses the input; the focus stays on the body.
  test("a cancelled dictation gives the focus back to the input", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer })
    startDictation(view, () => sessions[0]!)

    fireEvent.click(view.getByLabelText("Cancel dictation"))

    expect(sessions[0]?.aborted).toBe(true)
    expect(view.queryByLabelText("Done")).toBeNull()
    expect(document.activeElement).toBe(view.input())
  })

  // Removal proof: pass the composer's `disabled` to useDictation; the recording is aborted.
  test("someone else's turn disabling the composer keeps the recording going", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer })
    startDictation(view, () => sessions[0]!)

    view.rerender({ disabled: true })

    expect(sessions[0]?.aborted).toBe(false)
    fireEvent.click(view.getByLabelText("Done"))
    expect(sessions[0]?.stopped).toBe(true)
  })

  // Removal proof: drop the layout effect that aborts the dictation when `draftKey` changes; B's
  // input becomes A's text and transcript, under the recording bar A started.
  test("opening another conversation ends a dictation, leaving that conversation's draft alone", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer, draftKey: "thr_b" })
    type(view, "Relancer Globex")
    view.rerender({ draftKey: "thr_a" })
    type(view, "Note :")
    startDictation(view, () => sessions[0]!)
    fireEvent.click(view.getByLabelText("Done"))

    view.rerender({ draftKey: "thr_b" })
    act(() => {
      sessions[0]?.handlers.onResult?.({ transcript: "appeler Alice", isFinal: true })
      sessions[0]?.handlers.onEnd?.()
    })

    expect(view.input().value).toBe("Relancer Globex")
    expect(view.queryByLabelText("Done")).toBeNull()
    expect(sessions[0]?.aborted).toBe(true)
    view.rerender({ draftKey: "thr_a" })
    expect(view.input().value).toBe("Note :")
  })

  test("a disabled composer does not start a dictation", () => {
    const { recognizer, sessions } = fakeRecognizer()
    const view = renderComposer({ dictation: recognizer, disabled: true })

    fireEvent.click(view.getByLabelText("Start dictation"))

    expect(sessions).toHaveLength(0)
  })

  // Removal proof: drop the `voice.isActive` check from the composer's `textWraps`, and the field
  // an empty box hides while dictating measures 0 wide, so the box folds around the bar; or drop
  // `voice.isActive` from the ResizeObserver effect's dependencies, and it keeps watching the
  // spacer dictation took away, so the box never unfolds.
  test("an empty box dictates on one row, and folds with the room once dictation ends", () => {
    let room = 80
    const layout = composerLayout(() => room)

    try {
      const { recognizer, sessions } = fakeRecognizer()
      const view = renderComposer({ dictation: recognizer, placeholder: "Ask anything" })
      const expanded = () =>
        view.input().closest(".sixb-composer-surface")?.hasAttribute("data-expanded")
      expect(expanded()).toBe(true)

      startDictation(view, () => sessions[0]!)
      layout.resize()
      expect(expanded()).toBe(false)

      fireEvent.click(view.getByLabelText("Cancel dictation"))
      layout.resize()
      expect(expanded()).toBe(true)

      room = 220
      layout.resize()
      expect(expanded()).toBe(false)
    } finally {
      layout.restore()
    }
  })

  // Removal proof: compare the room itself in `textWraps`, without `SEND_ROOM_PX`; the empty box
  // stays on one row, then folds at the first letter as send appears.
  test("the first letter typed keeps the box's shape as send appears", () => {
    const send = () => document.querySelector('[aria-label="Send message"]')
    const layout = composerLayout(() => (send() ? 148 : 190))

    try {
      const { recognizer } = fakeRecognizer()
      const view = renderComposer({ dictation: recognizer, placeholder: "Ask anything" })
      const expanded = () =>
        view.input().closest(".sixb-composer-surface")?.hasAttribute("data-expanded")
      expect(send() === null).toBe(true)
      expect(expanded()).toBe(true)

      type(view, "H")
      layout.resize()
      expect(send() === null).toBe(false)
      expect(expanded()).toBe(true)
    } finally {
      layout.restore()
    }
  })
})
