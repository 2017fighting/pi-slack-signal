import { afterEach, describe, expect, test } from "bun:test"
import { flatBlocks, startHarness, type AskPromptQuestion, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

const singleSelectQuestion: AskPromptQuestion[] = [
  {
    question: "Which database driver should we use?",
    header: "Driver",
    multiSelect: false,
    options: [
      {
        label: "Postgres.js",
        description: "Pure JavaScript client with tagged templates and fast pipelining.",
        hasPreview: false,
      },
      {
        label: "node-postgres",
        description: "Battle-tested pg driver with wide ecosystem tooling and pool support.",
        hasPreview: false,
      },
    ],
  },
]

function findButtons(blocks: unknown): Array<{ action_id?: string; text?: { text?: string }; value?: string }> {
  const buttons: Array<{ action_id?: string; text?: { text?: string }; value?: string }> = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (!node || typeof node !== "object") return
    const record = node as Record<string, unknown>
    if (record.type === "button") {
      buttons.push(record as { action_id?: string; text?: { text?: string }; value?: string })
    }
    for (const value of Object.values(record)) walk(value)
  }
  walk(blocks)
  return buttons
}

describe("a pending question after the configured delay", () => {
  test("posts exactly one DM carrying the question, every option label and full description, and one Answer button", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.05" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-db-1", questions: singleSelectQuestion })

    // Still inside the delay window: nothing should be posted yet.
    await Bun.sleep(15)
    expect(harness.slack.posts).toHaveLength(0)

    await harness.waitForPosts(1)

    const post = harness.slack.posts[0]!
    const text = harness.postTexts()[0]!
    expect(text).toContain("dev-box")
    expect(text).toContain(harness.cwd)
    expect(text).toContain(harness.shortSessionId)
    expect(text).toContain("Which database driver should we use?")
    expect(text).toContain("Postgres.js")
    expect(text).toContain("Pure JavaScript client with tagged templates and fast pipelining.")
    expect(text).toContain("node-postgres")
    expect(text).toContain("Battle-tested pg driver with wide ecosystem tooling and pool support.")

    const buttons = findButtons(post.blocks)
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.text?.text).toBe("Answer")
    expect(buttons[0]!.value).toBe("call-db-1")

    // Waiting longer does not post a second message.
    await Bun.sleep(120)
    expect(harness.slack.posts).toHaveLength(1)
  })

  test("sends ask.open with indexed questions and indexed options, versioned at v1", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-shape-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    const openFrame = harness.frames.find((f) => f.frame.type === "ask.open")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(openFrame).toBeDefined()
    expect(openFrame.v).toBe(1)
    expect(openFrame.toolCallId).toBe("call-shape-1")
    expect(openFrame.questions).toEqual([
      {
        index: 0,
        question: "Which database driver should we use?",
        header: "Driver",
        multiSelect: false,
        options: [
          {
            index: 0,
            label: "Postgres.js",
            description: "Pure JavaScript client with tagged templates and fast pipelining.",
            hasPreview: false,
          },
          {
            index: 1,
            label: "node-postgres",
            description: "Battle-tested pg driver with wide ecosystem tooling and pool support.",
            hasPreview: false,
          },
        ],
      },
    ])

    // Post after delay writes a structured log line on both sides.
    expect(harness.extensionLog().some((line) => line.event === "ask.open")).toBe(true)
    expect(harness.logLines.some((line) => line.event === "ask.post")).toBe(true)
    // No flat block contains a second action button.
    expect(flatBlocks(harness.slack.posts[0]!.blocks).join("\n")).toContain("Answer")
  })

  test("posts nothing when answered or cancelled in the terminal before the delay elapses", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.08" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-cancel-early", questions: singleSelectQuestion })
    await Bun.sleep(20)
    handle.closeFromTerminal()

    // Wait well past the configured delay.
    await Bun.sleep(150)

    expect(harness.slack.posts).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.open")).toBe(false)
    expect(harness.extensionLog().some((line) => line.event === "ask.cancelled")).toBe(true)
  })

  test("does not post a question in a non-tui session", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("rpc")
    harness.openQuestion({ toolCallId: "call-rpc-1", questions: singleSelectQuestion })

    await Bun.sleep(100)
    expect(harness.slack.posts).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.open")).toBe(false)
  })
})

describe("the Answer button and modal", () => {
  test("opens a modal with a radio group, one optional text field, and no decline action", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-modal-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    const ack = await harness.clickAnswer(0, { triggerId: "trig-open-1" })
    expect(ack.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)

    const opened = harness.slack.modals[0]!
    expect(opened.triggerId).toBe("trig-open-1")
    const view = opened.view as {
      type: string
      blocks: Array<{
        type: string
        optional?: boolean
        label?: { text?: string }
        element?: {
          type?: string
          options?: Array<{ value: string; text: { text: string }; description?: { text: string } }>
        }
      }>
    }
    expect(view.type).toBe("modal")

    const radioBlock = view.blocks.find((b) => b.element?.type === "radio_buttons")
    expect(radioBlock).toBeDefined()
    expect(radioBlock!.label?.text).toContain("Which database driver should we use?")
    expect(radioBlock!.element?.options?.map((o) => ({ value: o.value, label: o.text.text }))).toEqual([
      { value: "0", label: "Postgres.js" },
      { value: "1", label: "node-postgres" },
    ])

    const textBlock = view.blocks.find((b) => b.element?.type === "plain_text_input")
    expect(textBlock).toBeDefined()
    expect(textBlock!.optional).toBe(true)
    expect(textBlock!.label?.text?.toLowerCase()).toContain("or answer in your own words")

    // No decline button or decline control exists in the modal.
    expect(findButtons(view.blocks)).toHaveLength(0)
    expect(JSON.stringify(view).toLowerCase()).not.toContain("decline")
  })

  test("closing the modal without submitting changes nothing and leaves the button working", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-close-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)

    const closed = await harness.closeModal()
    expect(closed.acked).toBe(true)

    await Bun.sleep(50)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.answer")).toBe(false)

    // The message is still pending in the store, so clicking Answer again opens a modal.
    const reopened = await harness.clickAnswer(0, { triggerId: "trig-reopen-1" })
    expect(reopened.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(2)
    expect(harness.slack.modals[1]!.triggerId).toBe("trig-reopen-1")
  })

  test("ignores a button click from a Slack user outside the allowlist", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-auth-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    const ack = await harness.clickAnswer(0, { userId: "U9INTRUDER" })
    expect(ack.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.emittedAnswers).toHaveLength(0)
  })
})

describe("submitting an answer from the modal", () => {
  test("a radio choice emits rpiv:ask-user:answer with optionIndexes and no text, and an ok verdict edits the DM", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-radio-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    expect(ack.response).toBeUndefined()

    await harness.waitForUpdates(1)

    // Verify exact upstream event payload emitted on pi.events.
    expect(harness.emittedAnswers).toHaveLength(1)
    const emitted = harness.emittedAnswers[0]!
    expect(emitted.toolCallId).toBe("call-radio-1")
    expect(typeof emitted.requestId).toBe("string")
    expect(emitted.answers).toEqual([{ questionIndex: 0, optionIndexes: [1] }])
    expect("text" in (emitted.answers as Array<Record<string, unknown>>)[0]!).toBe(false)
    expect(handle.externalAnswer).toEqual(emitted)

    // Verify the DM was edited in place to Answered in Slack with the chosen label and no button.
    const post = harness.slack.posts[0]!
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Answered in Slack")
    expect(editedText).toContain("node-postgres")
    expect(findButtons(update.blocks)).toHaveLength(0)

    // Wire frames for this path are versioned ask.answer and ask.verdict.
    const verdict = harness.frames.find((f) => f.frame.type === "ask.verdict")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(verdict).toMatchObject({ v: 1, type: "ask.verdict", toolCallId: "call-radio-1", ok: true })
  })

  test("non-blank free text emits text and no optionIndexes (overriding any radio choice) and edits the DM", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-text-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    // Even if a radio option is also selected, non-blank custom text wins for single-select.
    const ack = await harness.submitModal({ optionIndex: 0, text: "Use Bun native SQL instead" })
    expect(ack.acked).toBe(true)
    expect(ack.response).toBeUndefined()

    await harness.waitForUpdates(1)

    expect(harness.emittedAnswers).toHaveLength(1)
    const emitted = harness.emittedAnswers[0]!
    expect(emitted.toolCallId).toBe("call-text-1")
    expect(emitted.answers).toEqual([{ questionIndex: 0, text: "Use Bun native SQL instead" }])
    expect("optionIndexes" in (emitted.answers as Array<Record<string, unknown>>)[0]!).toBe(false)
    expect(handle.externalAnswer).toEqual(emitted)

    const update = harness.slack.updates[0]!
    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Answered in Slack")
    expect(editedText).toContain("Use Bun native SQL instead")
    expect(findButtons(update.blocks)).toHaveLength(0)
  })

  test("submitting with neither a radio choice nor non-blank text returns a modal validation error and sends nothing", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-empty-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const ack = await harness.submitModal({ text: "   " })
    expect(ack.acked).toBe(true)
    expect(ack.response).toMatchObject({ response_action: "errors" })

    await Bun.sleep(50)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.answer")).toBe(false)
  })

  test("a not_found refusal edits the DM to Already answered, acks within Slack's window, and posts one ephemeral note", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-refused-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    // The terminal closes the questionnaire before the Slack submit arrives.
    handle.closeFromTerminal()

    const ack = await harness.submitModal({ optionIndex: 0 })
    expect(ack.acked).toBe(true)
    expect(ack.response).toBeUndefined()
    // Slack's interactive acknowledgement window is 3000 ms.
    expect(ack.elapsedMs).toBeLessThan(3000)

    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)

    const verdict = harness.frames.find((f) => f.frame.type === "ask.verdict")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(verdict).toMatchObject({
      v: 1,
      type: "ask.verdict",
      toolCallId: "call-refused-1",
      ok: false,
      code: "not_found",
    })

    const post = harness.slack.posts[0]!
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Already answered")
    expect(findButtons(update.blocks)).toHaveLength(0)

    expect(harness.slack.ephemerals).toHaveLength(1)
    expect(harness.slack.ephemerals[0]!.channel).toBe(post.channel)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("already answered")

    // Later click on the same card opens no modal and sends nothing to pi.
    const staleClick = await harness.clickAnswer(0)
    expect(staleClick.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)
    expect(harness.slack.ephemerals).toHaveLength(2)
  })
})
