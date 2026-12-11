import { afterEach, describe, expect, test } from "bun:test"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"
import { findButtons, startHarness, TEST_TOKEN, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

const singleQuestion: AskPromptQuestion[] = [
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

const multiQuestion: AskPromptQuestion[] = [
  ...singleQuestion,
  {
    question: "Which environments should be enabled?",
    header: "Envs",
    multiSelect: true,
    options: [
      { label: "Staging", description: "Deploy to staging first.", hasPreview: false },
      { label: "Production", description: "Roll out to production.", hasPreview: false },
    ],
  },
  {
    question: "Any migration note?",
    header: "Note",
    multiSelect: false,
    options: [
      { label: "None", description: "Standard migration.", hasPreview: false },
      { label: "Manual", description: "Run migration manually.", hasPreview: false },
    ],
  },
]

describe("when the terminal answers first", () => {
  test("waits for tool_result rather than editing on blocked alone, then edits the DM to Answered in the terminal with each question and its answer", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-term-ans-1", questions: multiQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // Terminal dialog closes: `blocked { active: false }` fires before `tool_result`.
    handle.closeFromTerminal()
    await Bun.sleep(60)

    // No edit yet because the extension waits for the tool result so answers are present.
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.closed")).toBe(false)

    // Pi now fires `tool_result` carrying the structured QuestionnaireResult.
    handle.deliverResult({
      cancelled: false,
      answers: [
        { questionIndex: 0, kind: "option", answer: "Postgres.js" },
        { questionIndex: 1, kind: "multi", selected: ["Staging", "Production"], answer: "plus canary" },
        { questionIndex: 2, kind: "custom", answer: "Run during maintenance window" },
      ],
    })

    await harness.waitForUpdates(1)

    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)

    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Answered in the terminal")
    expect(editedText).toContain("Which database driver should we use?")
    expect(editedText).toContain("Postgres.js")
    expect(editedText).toContain("Which environments should be enabled?")
    expect(editedText).toContain("Staging, Production")
    expect(editedText).toContain("plus canary")
    expect(editedText).toContain("Any migration note?")
    expect(editedText).toContain("Run during maintenance window")

    const closedFrame = harness.frames.find((f) => f.frame.type === "ask.closed")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(closedFrame).toBeDefined()
    expect(closedFrame.v).toBe(FRAME_VERSION)
    expect(closedFrame.toolCallId).toBe("call-term-ans-1")
    expect(closedFrame.outcome).toBe("answered")

    const stored = await harness.store.getQuestion("call-term-ans-1")
    expect(stored?.state).toBe("answered-terminal")

    // Structured log lines exist on both sides and carry no token.
    const extLogs = harness.extensionLog()
    const relayLogs = harness.logLines
    expect(extLogs.some((l) => l.event === "ask.closed" && l.outcome === "answered")).toBe(true)
    expect(relayLogs.some((l) => l.event === "ask.closed" && l.outcome === "answered")).toBe(true)
    expect(relayLogs.some((l) => l.event === "ask.edit" && l.state === "answered-terminal")).toBe(true)
    expect(JSON.stringify([...extLogs, ...relayLogs])).not.toContain(TEST_TOKEN)
  })

  test("answering in Slack does not send ask.closed or overwrite Answered in Slack when tool_result follows", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-slack-wins-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)
    await harness.submitModal({ optionIndex: 0 })

    await harness.waitForUpdates(1)
    await Bun.sleep(60)

    expect(harness.slack.updates).toHaveLength(1)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")
    expect(harness.frames.some((f) => f.frame.type === "ask.closed")).toBe(false)
  })
})

describe("when the terminal cancels first", () => {
  test("Esc in the terminal edits the DM to Cancelled in the terminal, removes the Answer button, and logs the transition without tokens", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-term-cancel-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    handle.settleInTerminal({ cancelled: true, answers: [] })

    await harness.waitForUpdates(1)

    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)

    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Cancelled in the terminal")
    expect(editedText).toContain("Which database driver should we use?")
    expect(editedText).not.toContain("Answered in the terminal")

    const closedFrame = harness.frames.find((f) => f.frame.type === "ask.closed")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(closedFrame).toMatchObject({
      v: FRAME_VERSION,
      type: "ask.closed",
      toolCallId: "call-term-cancel-1",
      outcome: "cancelled",
    })
    expect("answers" in closedFrame).toBe(false)

    const stored = await harness.store.getQuestion("call-term-cancel-1")
    expect(stored?.state).toBe("cancelled-terminal")

    const extLogs = harness.extensionLog()
    const relayLogs = harness.logLines
    expect(extLogs.some((l) => l.event === "ask.closed" && l.outcome === "cancelled")).toBe(true)
    expect(relayLogs.some((l) => l.event === "ask.closed" && l.outcome === "cancelled")).toBe(true)
    expect(relayLogs.some((l) => l.event === "ask.edit" && l.state === "cancelled-terminal")).toBe(true)
    expect(JSON.stringify([...extLogs, ...relayLogs])).not.toContain(TEST_TOKEN)
  })
})

describe("when tool_result never arrives", () => {
  test("degrades to a status-only edit within the bounded wait and removes the Answer button", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" }, resultWaitMs: 80 })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-missing-res-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    const closedAt = Date.now()
    handle.closeFromTerminal()

    // Still inside the wait window: no status-only degradation yet.
    await Bun.sleep(20)
    expect(harness.slack.updates).toHaveLength(0)

    await harness.waitForUpdates(1)
    expect(Date.now() - closedAt).toBeLessThan(1000)

    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)

    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Closed in the terminal")
    expect(editedText).toContain("Which database driver should we use?")
    expect(editedText).not.toContain("Postgres.js")
    expect(editedText).not.toContain("node-postgres")

    const closedFrames = harness.frames.filter((f) => f.frame.type === "ask.closed")
    expect(closedFrames).toHaveLength(1)
    expect(closedFrames[0]!.frame).toMatchObject({
      v: FRAME_VERSION,
      type: "ask.closed",
      toolCallId: "call-missing-res-1",
      outcome: "unknown",
    })

    const stored = await harness.store.getQuestion("call-missing-res-1")
    expect(stored?.state).not.toBe("pending")

    // A late tool_result after degradation must not emit a duplicate ask.closed or edit.
    handle.deliverResult({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Postgres.js" }],
    })
    await Bun.sleep(50)
    expect(harness.frames.filter((f) => f.frame.type === "ask.closed")).toHaveLength(1)
    expect(harness.slack.updates).toHaveLength(1)
  })
})

describe("post/answer race", () => {
  test("a message posted while the terminal answer lands is still edited with the answer and leaves no orphan pending card", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const pausedPost = harness.slack.pauseNextPost()
    const handle = harness.openQuestion({ toolCallId: "call-post-race-1", questions: singleQuestion })

    // Wait until the relay has started `slack.postMessage` (HTTP in flight).
    await pausedPost.started

    // Terminal answers while `postMessage` is still in flight.
    handle.settleInTerminal({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "node-postgres" }],
    })

    // Confirm `ask.closed` has already reached the relay before `postMessage` resolves.
    await waitUntil(() => harness!.frames.some((f) => f.frame.type === "ask.closed"), "ask.closed frame")
    await Bun.sleep(20)

    // Now Slack finishes posting the message.
    pausedPost.release()

    await harness.waitForPosts(1)
    await harness.waitForUpdates(1)

    const post = harness.slack.posts[0]!
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)

    const editedText = harness.updateTexts()[0]!
    expect(editedText).toContain("Answered in the terminal")
    expect(editedText).toContain("node-postgres")

    const stored = await harness.store.getQuestion("call-post-race-1")
    expect(stored?.state).toBe("answered-terminal")
  })

  test("a message posted while a terminal cancel lands is still edited to Cancelled in the terminal", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const pausedPost = harness.slack.pauseNextPost()
    const handle = harness.openQuestion({ toolCallId: "call-post-race-cancel", questions: singleQuestion })
    await pausedPost.started

    handle.settleInTerminal({ cancelled: true, answers: [] })
    await waitUntil(() => harness!.frames.some((f) => f.frame.type === "ask.closed"), "ask.closed frame")
    await Bun.sleep(20)

    pausedPost.release()

    await harness.waitForPosts(1)
    await harness.waitForUpdates(1)

    const update = harness.slack.updates[0]!
    expect(findButtons(update.blocks)).toHaveLength(0)
    expect(harness.updateTexts()[0]).toContain("Cancelled in the terminal")
    expect((await harness.store.getQuestion("call-post-race-cancel"))?.state).toBe("cancelled-terminal")
  })
})

describe("stale clicks after a terminal state", () => {
  test("clicking a stale Answer button after answered-terminal, cancelled-terminal, or degraded close answers ephemerally and sends nothing to pi", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" }, resultWaitMs: 60 })
    harness.startSession("tui")
    await harness.waitForConnect()

    // 1. Answered in terminal
    const h1 = harness.openQuestion({ toolCallId: "call-stale-ans", questions: singleQuestion })
    await harness.waitForPosts(1)
    h1.settleInTerminal({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Postgres.js" }],
    })
    await harness.waitForUpdates(1)

    const click1 = await harness.clickAnswer(0)
    expect(click1.acked).toBe(true)

    // 2. Cancelled in terminal
    const h2 = harness.openQuestion({ toolCallId: "call-stale-cancel", questions: singleQuestion })
    await harness.waitForPosts(2)
    h2.settleInTerminal({ cancelled: true, answers: [] })
    await harness.waitForUpdates(2)

    const click2 = await harness.clickAnswer(1)
    expect(click2.acked).toBe(true)

    // 3. Degraded missing result
    const h3 = harness.openQuestion({ toolCallId: "call-stale-missing", questions: singleQuestion })
    await harness.waitForPosts(3)
    h3.closeFromTerminal()
    await harness.waitForUpdates(3)

    const click3 = await harness.clickAnswer(2)
    expect(click3.acked).toBe(true)

    await Bun.sleep(40)

    // Every stale click opened no modal, sent nothing to pi, and posted an ephemeral `already answered`.
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.answer")).toBe(false)
    expect(harness.slack.ephemerals).toHaveLength(3)
    for (const eph of harness.slack.ephemerals) {
      expect(eph.text.toLowerCase()).toContain("already answered")
    }
  })
})

describe("Slack submit losing the race to a terminal answer", () => {
  test("is refused by the plugin verdict and edits the DM to Answered in the terminal with the terminal answer once tool_result arrives", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-lose-race-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // User opens the modal in Slack while the question is still pending.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)

    // Terminal answers first, closing the question plugin's gate before tool_result arrives.
    handle.closeFromTerminal()

    // User submits the already-open modal from Slack right after the terminal answered.
    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    expect(ack.elapsedMs).toBeLessThan(3000)

    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)

    // The question plugin refused the losing submit; Slack's answer was never applied.
    expect(handle.externalAnswer).toBeUndefined()
    const verdict = harness.frames.find((f) => f.frame.type === "ask.verdict")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(verdict).toMatchObject({
      v: FRAME_VERSION,
      type: "ask.verdict",
      toolCallId: "call-lose-race-1",
      ok: false,
      code: "not_found",
    })
    // Button is removed immediately on the not_found verdict so no stale click can open a modal.
    expect(findButtons(harness.slack.updates[0]!.blocks)).toHaveLength(0)

    // Pi now fires tool_result for the terminal answer, emitting ask.closed.
    handle.deliverResult({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Postgres.js" }],
    })
    await waitUntil(
      () => Boolean(harness!.updateTexts().at(-1)?.includes("Answered in the terminal")),
      "DM edit with terminal answer",
    )

    // The DM is edited in place with `Answered in the terminal` and the terminal answer, never Slack's losing pick.
    const finalUpdate = harness.slack.updates.at(-1)!
    expect(finalUpdate.channel).toBe(post.channel)
    expect(finalUpdate.ts).toBe(post.ts)
    expect(findButtons(finalUpdate.blocks)).toHaveLength(0)

    const finalText = harness.updateTexts().at(-1)!
    expect(finalText).toContain("Answered in the terminal")
    expect(finalText).toContain("Which database driver should we use?")
    expect(finalText).toContain("Postgres.js")
    expect(finalText).not.toContain("node-postgres")
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("already answered")

    // A later stale click opens no modal and answers ephemerally.
    const staleClick = await harness.clickAnswer(0)
    expect(staleClick.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)
    expect(harness.slack.ephemerals).toHaveLength(2)
    expect(harness.slack.ephemerals[1]!.text.toLowerCase()).toContain("already answered")
  })

  test("edits the DM with every terminal answer across a multi-question questionnaire when Slack loses the race", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-lose-race-multi", questions: multiQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.clickAnswer(0)
    handle.closeFromTerminal()

    const ack = await harness.submitModal({
      answers: [{ optionIndexes: [1] }, { optionIndexes: [0] }, { optionIndexes: [0] }],
    })
    expect(ack.acked).toBe(true)
    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)

    handle.deliverResult({
      cancelled: false,
      answers: [
        { questionIndex: 0, kind: "option", answer: "Postgres.js" },
        { questionIndex: 1, kind: "multi", selected: ["Staging", "Production"], answer: "plus canary" },
        { questionIndex: 2, kind: "custom", answer: "Run during maintenance window" },
      ],
    })
    await waitUntil(
      () => Boolean(harness!.updateTexts().at(-1)?.includes("Answered in the terminal")),
      "DM edit with multi-question terminal answers",
    )

    const finalUpdate = harness.slack.updates.at(-1)!
    expect(finalUpdate.channel).toBe(post.channel)
    expect(finalUpdate.ts).toBe(post.ts)
    expect(findButtons(finalUpdate.blocks)).toHaveLength(0)

    const finalText = harness.updateTexts().at(-1)!
    expect(finalText).toContain("Answered in the terminal")
    expect(finalText).toContain("Which database driver should we use?")
    expect(finalText).toContain("Postgres.js")
    expect(finalText).toContain("Which environments should be enabled?")
    expect(finalText).toContain("Staging, Production")
    expect(finalText).toContain("plus canary")
    expect(finalText).toContain("Any migration note?")
    expect(finalText).toContain("Run during maintenance window")
    expect(finalText).not.toContain("node-postgres")
  })

  test("edits the DM to Cancelled in the terminal when Slack loses the race to Esc in the terminal", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-lose-race-cancel", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.clickAnswer(0)
    handle.closeFromTerminal()

    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)

    handle.deliverResult({ cancelled: true, answers: [] })
    await waitUntil(
      () => Boolean(harness!.updateTexts().at(-1)?.includes("Cancelled in the terminal")),
      "DM edit with terminal cancellation",
    )

    const finalUpdate = harness.slack.updates.at(-1)!
    expect(finalUpdate.channel).toBe(post.channel)
    expect(finalUpdate.ts).toBe(post.ts)
    expect(findButtons(finalUpdate.blocks)).toHaveLength(0)

    const finalText = harness.updateTexts().at(-1)!
    expect(finalText).toContain("Cancelled in the terminal")
    expect(finalText).toContain("Which database driver should we use?")
    expect(finalText).not.toContain("Answered in the terminal")
    expect(finalText).not.toContain("node-postgres")
  })

  test("still edits the DM with terminal answers when the relay restarts between not_found and tool_result", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" }, resultWaitMs: 5_000 })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-lose-race-restart", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.clickAnswer(0)
    handle.closeFromTerminal()

    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    await harness.waitForUpdates(1)
    await harness.waitForEphemerals(1)

    // Fresh relay with empty in-memory maps shares only the Store; reconnect must not reopen the card.
    await harness.restartRelay()
    expect(harness.slack.posts).toHaveLength(1)

    handle.deliverResult({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Postgres.js" }],
    })
    await waitUntil(
      () => Boolean(harness!.updateTexts().at(-1)?.includes("Answered in the terminal")),
      "DM edit with terminal answer after relay restart",
    )

    const finalUpdate = harness.slack.updates.at(-1)!
    expect(finalUpdate.channel).toBe(post.channel)
    expect(finalUpdate.ts).toBe(post.ts)
    expect(findButtons(finalUpdate.blocks)).toHaveLength(0)

    const finalText = harness.updateTexts().at(-1)!
    expect(finalText).toContain("Answered in the terminal")
    expect(finalText).toContain("Postgres.js")
    expect(finalText).not.toContain("node-postgres")
  })

  test("submitting an already-open modal after ask.closed already edited the card tells Slack it lost and sends nothing to pi", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-lose-race-2", questions: singleQuestion })
    await harness.waitForPosts(1)

    await harness.clickAnswer(0)
    handle.settleInTerminal({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Postgres.js" }],
    })
    await harness.waitForUpdates(1)

    const ack = await harness.submitModal({ optionIndex: 1 })
    expect(ack.acked).toBe(true)
    await harness.waitForEphemerals(1)
    await Bun.sleep(40)

    expect(handle.externalAnswer).toBeUndefined()
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.answer")).toBe(false)
    expect(harness.slack.updates).toHaveLength(1)
    expect(harness.updateTexts()[0]).toContain("Answered in the terminal")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("already answered")
  })
})
