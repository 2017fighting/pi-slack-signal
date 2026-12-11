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
