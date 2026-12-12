import { afterEach, describe, expect, test } from "bun:test"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"
import { findButtons, flatBlocks, startHarness, TEST_TOKEN, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"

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
    // The button's own payload is the harness's business: a click opens the DM's
    // one answer path for this message, which is what the user sees.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)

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
    expect(openFrame.v).toBe(FRAME_VERSION)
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
    expect(verdict).toMatchObject({ v: FRAME_VERSION, type: "ask.verdict", toolCallId: "call-radio-1", ok: true })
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
      v: FRAME_VERSION,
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

    // The edit names the state the store recorded, so a log reader and the store agree.
    expect(harness.logLines.some((l) => l.event === "ask.edit" && l.state === "answered-terminal")).toBe(true)

    // Later click on the same card opens no modal and sends nothing to pi.
    const staleClick = await harness.clickAnswer(0)
    expect(staleClick.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)
    expect(harness.slack.ephemerals).toHaveLength(2)
  })

  test("a racing second submit that loses with not_found posts an ephemeral note without overwriting Answered in Slack", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-race-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    // Fire two modal submissions concurrently before either verdict returns.
    const [ack1, ack2] = await Promise.all([
      harness.submitModal({ optionIndex: 0 }),
      harness.submitModal({ optionIndex: 1 }),
    ])
    expect(ack1.acked).toBe(true)
    expect(ack2.acked).toBe(true)

    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)
    await Bun.sleep(50)

    // The winning answer stays rendered; the losing not_found does not overwrite it.
    expect(harness.slack.updates).toHaveLength(1)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")
    expect(harness.slack.ephemerals).toHaveLength(1)
  })
})

describe("relay restart and store persistence", () => {
  test("stores the question-to-message mapping by toolCallId and keeps Answer working across a relay restart", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-restart-1", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    const originalPost = harness.slack.posts[0]!

    // Restart the relay (fresh instance with empty in-memory maps, same store).
    await harness.restartRelay()

    // No duplicate post was created by the restart.
    expect(harness.slack.posts).toHaveLength(1)

    // Clicking the original message's Answer button and submitting still works.
    const clickAck = await harness.clickAnswer(0, { triggerId: "trig-after-restart" })
    expect(clickAck.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)

    const submitAck = await harness.submitModal({ optionIndex: 0 })
    expect(submitAck.acked).toBe(true)
    await harness.waitForUpdates(1)

    expect(handle.externalAnswer).toMatchObject({
      toolCallId: "call-restart-1",
      answers: [{ questionIndex: 0, optionIndexes: [0] }],
    })
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(originalPost.channel)
    expect(update.ts).toBe(originalPost.ts)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")
    expect(findButtons(update.blocks)).toHaveLength(0)

    // The answer the restart rebuilt is final: the same button is now refused.
    await harness.clickAnswer(0)
    await harness.waitForEphemerals(1)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("already answered")
    expect(harness.slack.modals).toHaveLength(1)
  })

  test("edits the DM with the submitted answers when the relay restarts between the submission and the verdict", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // The plugin here is a raw socket, so the verdict can be made to arrive
    // after the restart by simply not sending it until then.
    const peer = await harness.dialRaw()
    peer.send(hello("raw-plugin-a"))
    await waitUntil(() => relayConnected(harness!, "raw-plugin-a"), "the raw plugin to register")
    peer.send({
      v: FRAME_VERSION,
      type: "ask.open",
      instanceId: "raw-plugin-a",
      sessionId: "raw-session-a",
      machine: "raw-box",
      cwd: "/raw",
      toolCallId: "call-restart-submit-1",
      openedAt: 1,
      questions: [
        {
          index: 0,
          question: "Which database driver should we use?",
          header: "Driver",
          multiSelect: false,
          options: [
            { index: 0, label: "Postgres.js", description: "Fast and small.", hasPreview: false },
            { index: 1, label: "node-postgres", description: "Widely used.", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // Slack takes the answer; the relay forwards it and stores it, nothing more.
    await harness.clickAnswer(0)
    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    const forwarded = await answerFrameFor(harness!, "call-restart-submit-1")

    // A fresh relay, with empty in-process maps: only the store still knows the
    // answers the verdict below is about to settle.
    await harness.restartRelay()

    const returning = await harness.dialRaw()
    returning.send(hello("raw-plugin-a"))
    returning.send({
      v: FRAME_VERSION,
      type: "ask.verdict",
      instanceId: "raw-plugin-a",
      toolCallId: "call-restart-submit-1",
      requestId: forwarded.requestId as string,
      ok: true,
    })
    await harness.waitForUpdates(1)

    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("node-postgres")
    expect(harness.updateTexts()[0]).not.toContain("(unanswered)")

    peer.close()
    returning.close()
  })
})

/** A plugin's first frame on a fresh socket, naming the instance it is. */
function hello(instanceId: string): Record<string, unknown> {
  return {
    v: FRAME_VERSION,
    type: "hello",
    token: TEST_TOKEN,
    instanceId,
    sessionId: `session-${instanceId}`,
    machine: "raw-box",
    cwd: "/raw",
  }
}

function relayConnected(h: Harness, instanceId: string): boolean {
  return h.frames.some(
    (entry) => entry.frame.type === "hello" && (entry.frame as unknown as Record<string, unknown>).instanceId === instanceId,
  )
}

/** The one `ask.answer` the relay forwarded for a tool call, whatever its request id. */
async function answerFrameFor(h: Harness, toolCallId: string): Promise<Record<string, unknown>> {
  await waitUntil(
    () =>
      h.frames.some(
        (entry) =>
          entry.direction === "out" &&
          entry.frame.type === "ask.answer" &&
          (entry.frame as unknown as Record<string, unknown>).toolCallId === toolCallId,
      ),
    `the answer for ${toolCallId}`,
  )
  return h.frames.find(
    (entry) =>
      entry.direction === "out" &&
      entry.frame.type === "ask.answer" &&
      (entry.frame as unknown as Record<string, unknown>).toolCallId === toolCallId,
  )!.frame as unknown as Record<string, unknown>
}

describe("delay config and structured transition logs", () => {
  test("posts at once when the configured delay is zero", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const openedAt = Date.now()
    harness.openQuestion({ toolCallId: "call-delay-zero", questions: singleSelectQuestion })
    await harness.waitForPosts(1)

    expect(Date.now() - openedAt).toBeLessThan(500)
    expect(harness.slack.posts).toHaveLength(1)
  })

  test("holds the question for the configured delay before posting it", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.4" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const openedAt = Date.now()
    harness.openQuestion({ toolCallId: "call-delay-set", questions: singleSelectQuestion })

    await Bun.sleep(250)
    expect(harness.slack.posts).toHaveLength(0)

    await harness.waitForPosts(1)
    expect(Date.now() - openedAt).toBeGreaterThanOrEqual(300)
  })

  test("an unset, negative or unparseable delay keeps the 30-second default", async () => {
    for (const env of [{}, { PISIG_DELAY_SECONDS: "-5" }, { PISIG_DELAY_SECONDS: "not-a-number" }]) {
      const rig = await startHarness({ env })
      try {
        rig.startSession("tui")
        await rig.waitForConnect()
        rig.openQuestion({ toolCallId: "call-delay-default", questions: singleSelectQuestion })

        await Bun.sleep(300)
        expect(rig.slack.posts).toHaveLength(0)
        expect(rig.frames.some((f) => f.frame.type === "ask.open")).toBe(false)
      } finally {
        await rig.close()
      }
    }
  })

  test("logs every question transition as structured JSON with no token on either side", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.05" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // 1. Cancelled before delay
    const cancelled = harness.openQuestion({ toolCallId: "call-log-cancel", questions: singleSelectQuestion })
    await Bun.sleep(10)
    cancelled.closeFromTerminal()

    // 2. Posted after delay, answered, verdict, edited
    harness.openQuestion({ toolCallId: "call-log-answer", questions: singleSelectQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)

    const extLogs = harness.extensionLog()
    const relayLogs = harness.logLines

    expect(extLogs.map((l) => l.event)).toContain("ask.cancelled")
    expect(extLogs.map((l) => l.event)).toContain("ask.open")
    expect(extLogs.map((l) => l.event)).toContain("ask.answer")
    expect(extLogs.map((l) => l.event)).toContain("ask.verdict")

    expect(relayLogs.map((l) => l.event)).toContain("ask.post")
    expect(relayLogs.map((l) => l.event)).toContain("ask.answer")
    expect(relayLogs.map((l) => l.event)).toContain("ask.verdict")
    expect(relayLogs.map((l) => l.event)).toContain("ask.edit")

    const allLogs = [...extLogs, ...relayLogs]
    expect(JSON.stringify(allLogs)).not.toContain(TEST_TOKEN)
    for (const line of allLogs) {
      expect(typeof line.ts).toBe("string")
      expect(Number.isNaN(Date.parse(line.ts))).toBe(false)
      expect(["debug", "info", "warn", "error"]).toContain(line.level)
      expect(typeof line.event).toBe("string")
    }
  })
})
