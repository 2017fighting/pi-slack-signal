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
      { label: "Postgres.js", description: "Fast and small.", hasPreview: false },
      { label: "node-postgres", description: "Wide ecosystem.", hasPreview: false },
    ],
  },
]

describe("a session that ends", () => {
  test("edits every pending question of that instance to Session ended and refuses later actions", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "done before exit" })
    await harness.waitForPosts(1)

    harness.openQuestion({ toolCallId: "call-end-1", questions: singleQuestion })
    await harness.waitForPosts(2)
    const noticePost = harness.slack.posts[0]!
    const post = harness.slack.posts[1]!

    await harness.endSession()
    await harness.waitForUpdates(1)

    // The message is edited in place, and no longer offers the button.
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)
    expect(harness.updateTexts()[0]).toContain("Session ended")
    expect(harness.updateTexts()[0]).toContain("Which database driver should we use?")

    // `session.end` is the only new frame, and it carries the version like every other.
    const endFrames = harness.frames.filter((f) => f.frame.type === "session.end")
    expect(endFrames).toHaveLength(1)
    expect(endFrames[0]!.frame).toMatchObject({
      v: FRAME_VERSION,
      type: "session.end",
      instanceId: harness.signal().instanceId,
    })

    // A click after the session ended opens no modal and says why.
    await harness.clickAnswer(1)
    await harness.waitForEphemerals(1)
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")

    // The instance is no longer live: replying to its notice is refused and injects nothing.
    await harness.replyToMessage("still there?", { postIndex: 0 })
    await harness.waitForEphemerals(2)
    expect(harness.slack.ephemerals[1]!.channel).toBe(noticePost.channel)
    expect(harness.slack.ephemerals[1]!.text.toLowerCase()).toContain("session has ended")
    expect(harness.userMessages).toHaveLength(0)
    await waitUntil(
      () => harness!.logLines.some((line) => line.event === "disconnect" && line.instanceId === harness!.signal().instanceId),
      "ended session disconnect",
    )
    expect((await harness.health()).body.instances).toBe(0)

    const expire = harness.logLines.find((line) => line.event === "ask.expire")
    expect(expire).toMatchObject({ instanceId: harness.signal().instanceId, toolCallId: "call-end-1", state: "expired" })
    expect(JSON.stringify([...harness.logLines, ...harness.extensionLog()])).not.toContain(TEST_TOKEN)
  })
})

describe("an instance that goes silent", () => {
  test("is expired like a session end, and its presence record is removed", async () => {
    // No ping inside the test's life, so the presence record written at connect
    // is never refreshed: exactly what a killed pi leaves behind. The sweep runs
    // on its own fast cadence so the window is reachable without waiting 15 s.
    harness = await startHarness({
      env: { PISIG_DELAY_SECONDS: "0.02" },
      relayHeartbeatMs: 5_000,
      sweepMs: 25,
      staleAfterMs: 100,
    })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "before going silent" })
    await harness.waitForPosts(1)
    harness.openQuestion({ toolCallId: "call-stale-1", questions: singleQuestion })
    await harness.waitForPosts(2)
    const post = harness.slack.posts[1]!

    await harness.waitForUpdates(1)
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)
    expect(harness.updateTexts()[0]).toContain("Session ended")

    const stale = harness.logLines.find((line) => line.event === "presence.stale")
    expect(stale).toBeDefined()
    const expire = harness.logLines.find((line) => line.event === "ask.expire")
    expect(expire).toMatchObject({ toolCallId: "call-stale-1", state: "expired", reason: "stale" })

    // A click before the plugin has dialled again is refused, not answered.
    await harness.clickAnswer(1)
    await harness.waitForEphemerals(1)
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")

    // The silent instance is no longer live: replying to its notice is refused.
    await harness.replyToMessage("still alive?", { postIndex: 0 })
    await harness.waitForEphemerals(2)
    expect(harness.slack.ephemerals[1]!.text.toLowerCase()).toContain("session has ended")
    expect(harness.userMessages).toHaveLength(0)
    expect((await harness.health()).body.instances).toBe(0)
  })
})

describe("a reconnect inside the window", () => {
  test("re-announces the open questionnaires and reuses the message, with no duplicate posted", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-recon-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    harness.dropConnections()
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "hello").length === 2,
      "the plugin to dial again",
    )
    await harness.waitForConnect()
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "ask.open").length === 2,
      "the questionnaire to be re-announced",
    )
    await Bun.sleep(60)

    // Same toolCallId, same ts, still pending: one message, one button.
    expect(harness.slack.posts).toHaveLength(1)
    expect(harness.slack.updates).toHaveLength(0)

    // The re-announced questionnaire is the one that already exists: the post is
    // skipped, and that dedupe hit is a structured line rather than a silence.
    expect(harness.logLines.some((line) => line.event === "ask.post.skipped")).toBe(true)

    // Answering the original card still delivers the answer to pi and edits the same ts.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)
    expect(handle.externalAnswer).toMatchObject({
      toolCallId: "call-recon-1",
      answers: [{ questionIndex: 0, optionIndexes: [0] }],
    })
    expect(harness.slack.updates[0]!.channel).toBe(post.channel)
    expect(harness.slack.updates[0]!.ts).toBe(post.ts)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")
  })

  test("returns a message expired by a stale sweep to pending on the same ts, with no second message", async () => {
    harness = await startHarness({
      env: { PISIG_DELAY_SECONDS: "0.02" },
      relayHeartbeatMs: 5_000,
      sweepMs: 25,
      staleAfterMs: 100,
    })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-recon-2", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // The instance is swept as gone: the message is expired, the button gone.
    await harness.waitForUpdates(1)
    expect(harness.updateTexts()[0]).toContain("Session ended")
    expect(findButtons(harness.slack.updates[0]!.blocks)).toHaveLength(0)

    // Clicking while expired refuses ephemerally and opens no modal.
    await harness.clickAnswer(0)
    await harness.waitForEphemerals(1)
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")

    // pi is fine after all and dials again inside the heartbeat window.
    harness.dropConnections()
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "hello").length === 2,
      "the plugin to dial again",
    )
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "ask.open").length === 2,
      "the questionnaire to be re-announced",
    )
    await harness.waitForUpdates(2)

    // The same message is restored to pending, button and all, and nothing new was posted.
    expect(harness.slack.posts).toHaveLength(1)
    const restore = harness.slack.updates[1]!
    expect(restore.channel).toBe(post.channel)
    expect(restore.ts).toBe(post.ts)
    expect(findButtons(restore.blocks)).toHaveLength(1)
    expect(harness.updateTexts()[1]).toContain("Which database driver should we use?")

    const reopen = harness.logLines.find((line) => line.event === "ask.reopen")
    expect(reopen).toMatchObject({ toolCallId: "call-recon-2", channel: post.channel, messageTs: post.ts })

    // The restored card is answerable again and edits the same ts in place.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)
    await harness.submitModal({ optionIndex: 1 })
    await harness.waitForUpdates(3)
    expect(handle.externalAnswer).toMatchObject({
      toolCallId: "call-recon-2",
      answers: [{ questionIndex: 0, optionIndexes: [1] }],
    })
    expect(harness.slack.updates[2]!.channel).toBe(post.channel)
    expect(harness.slack.updates[2]!.ts).toBe(post.ts)
    expect(harness.updateTexts()[2]).toContain("Answered in Slack")
    expect(harness.updateTexts()[2]).toContain("node-postgres")
  })
})

describe("a relay restart", () => {
  test("rebuilds from the store: buttons keep working and a re-announced questionnaire posts no second message", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const firstHandle = harness.openQuestion({ toolCallId: "call-restart-lifecycle-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // The fresh relay has empty in-memory maps; only the store remembers.
    await harness.restartRelay()
    expect(harness.slack.posts).toHaveLength(1)

    // The reconnect that follows the restart re-announces the questionnaire, and
    // the new relay must find the message the old one posted rather than make one.
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "ask.open").length === 2,
      "the questionnaire to be re-announced after the restart",
    )
    await Bun.sleep(80)
    expect(harness.slack.posts).toHaveLength(1)

    // The button on the original pre-restart message still opens the modal and
    // answers the pi that asked, editing the original ts in place.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)
    expect(firstHandle.externalAnswer).toMatchObject({
      toolCallId: "call-restart-lifecycle-1",
      answers: [{ questionIndex: 0, optionIndexes: [0] }],
    })
    expect(harness.slack.updates[0]!.channel).toBe(post.channel)
    expect(harness.slack.updates[0]!.ts).toBe(post.ts)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
    expect(harness.updateTexts()[0]).toContain("Postgres.js")

    // New questions after the restart continue to work as normal.
    const handle = harness.openQuestion({ toolCallId: "call-restart-lifecycle-2", questions: singleQuestion })
    await harness.waitForPosts(2)
    await harness.clickAnswer(1)
    expect(harness.slack.modals).toHaveLength(2)
    await harness.submitModal({ optionIndex: 1 })
    await harness.waitForUpdates(2)
    expect(handle.externalAnswer).toMatchObject({
      toolCallId: "call-restart-lifecycle-2",
      answers: [{ questionIndex: 0, optionIndexes: [1] }],
    })
    expect(harness.slack.updates[1]!.ts).toBe(harness.slack.posts[1]!.ts)
    expect(harness.updateTexts()[1]).toContain("Answered in Slack")
    expect(harness.updateTexts()[1]).toContain("node-postgres")
  })
})

describe("a Slack event delivered twice", () => {
  test("is handled once when the same event_id arrives twice", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-dupe-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    const reply = {
      channel: post.channel,
      ts: "17.000200",
      threadTs: post.ts,
      userId: "U0ALLOWLIST",
      text: "answered twice",
    }

    // Slack redelivers the same envelope: same event_id, same body.
    expect(await harness.relay.handleMessageEvent({ ...reply, eventId: "Ev0001" })).toBe("handled")
    expect(await harness.relay.handleMessageEvent({ ...reply, eventId: "Ev0001" })).toBe("duplicate")

    // The reply under a question is refused once, not twice.
    await harness.waitForEphemerals(1)
    await Bun.sleep(80)
    expect(harness.slack.ephemerals).toHaveLength(1)
    const dupe = harness.logLines.find((line) => line.event === "slack.dedupe")
    expect(dupe).toMatchObject({ eventId: "Ev0001" })
  })
})

describe("a Slack call that fails", () => {
  test("retries a rate-limited post with backoff, logs the retry, and still posts", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    // The first `chat.postMessage` is rate-limited; the retry succeeds.
    harness.slack.failNextPost({ retryAfterMs: 20, times: 1 })

    await harness.settle({ text: "after a rate limit" })
    await harness.waitForPosts(1)

    expect(harness.postTexts()[0]).toContain("after a rate limit")
    expect(harness.slack.postAttempts).toBe(2)

    const retry = harness.logLines.find((line) => line.event === "slack.retry")
    expect(retry).toMatchObject({ action: "postMessage", attempt: 1, reason: "rate_limited", retryAfterMs: 20 })
    expect(JSON.stringify(harness.logLines)).not.toContain(TEST_TOKEN)
  })

  test("gives up after the last attempt without taking the relay or the terminal down", async () => {
    harness = await startHarness({ retry: { attempts: 3, baseBackoffMs: 10, maxBackoffMs: 20 } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.slack.failNextPost({ times: 3 })
    await harness.settle({ text: "never lands" })
    await Bun.sleep(300)

    // The failure is logged with its stage, and the socket still carries the next frame.
    const failed = harness.logLines.find((line) => line.event === "slack.failed")
    expect(failed).toMatchObject({ action: "postMessage" })

    await harness.settle({ text: "the next run still works" })
    await harness.waitForPosts(1)
    expect(harness.postTexts()[0]).toContain("the next run still works")
  })
})

describe("a missing key", () => {
  test("a click on a message whose record expired answers ephemerally instead of erroring", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-gone-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    // Let a modal open while the record still exists, so the submission that
    // follows is the one a slow human produces.
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)

    // Then the seven-day TTL takes the record, and the modal's submit lands.
    harness.advanceStoreClock(7 * 24 * 60 * 60 * 1000 + 1_000)

    const ack = await harness.submitModal({ optionIndex: 0 })
    expect(ack.acked).toBe(true)
    await Bun.sleep(60)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)

    // And a click on the button the message still carries answers ephemerally.
    await harness.clickAnswer(0)
    await harness.waitForEphemerals(1)
    const note = harness.slack.ephemerals[0]!
    expect(note.channel).toBe(post.channel)
    expect(note.text).toContain("no longer available")
    expect(harness.slack.modals).toHaveLength(1)
  })

  test("actions on a pending question whose instance presence TTL elapsed report the session offline", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-offline-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)

    // Past the 90 s presence TTL, the question record still exists (7-day TTL)
    // but the instance is no longer live.
    harness.advanceStoreClock(91_000)

    const submitAck = await harness.submitModal({ optionIndex: 0 })
    expect(submitAck.acked).toBe(true)
    await harness.waitForEphemerals(1)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.slack.ephemerals[0]!.channel).toBe(post.channel)
    expect(harness.slack.ephemerals[0]!.text).toContain("not currently connected")

    await harness.clickAnswer(0)
    await harness.waitForEphemerals(2)
    expect(harness.slack.modals).toHaveLength(1)
    expect(harness.slack.ephemerals[1]!.text).toContain("not currently connected")
  })
})

describe("two pi processes on one machine", () => {
  test("register as two live instances, and each one's messages and answers stay with its own session", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    const second = harness.secondSession()

    harness.startSession("tui")
    second.startSession("tui")
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "session").length >= 2,
      "both sessions to connect",
    )

    // Two live instances on the wire, not one: the machine is not the instance.
    expect(harness.signal().instanceId).not.toBe(second.instanceId)
    const sessionFrames = harness.frames
      .filter((f) => f.frame.type === "session")
      .map((f) => f.frame as unknown as { instanceId: string; sessionId: string })
    expect(sessionFrames.map((f) => f.instanceId).sort()).toEqual(
      [harness.signal().instanceId, second.instanceId].sort(),
    )
    expect((await harness.health()).body.instances).toBe(2)

    const firstQ = harness.openQuestion({ toolCallId: "call-proc-a", questions: singleQuestion })
    const secondQ = second.openQuestion({
      toolCallId: "call-proc-b",
      questions: [
        {
          question: "Which branch?",
          header: "Branch",
          multiSelect: false,
          options: [{ label: "main", description: "Ship it.", hasPreview: false }],
        },
      ],
    })
    await harness.waitForPosts(2)

    // Each message names its own short session id, so they can be told apart.
    const texts = harness.postTexts()
    expect(texts[0]).toContain(harness.shortSessionId)
    expect(texts[1]).toContain(second.sessionId.slice(0, 8))

    // Answering the second session's message reaches the second session only.
    await harness.clickAnswer(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)

    expect(secondQ.externalAnswer).toMatchObject({ toolCallId: "call-proc-b" })
    expect(firstQ.externalAnswer).toBeUndefined()
    expect(second.emittedAnswers).toHaveLength(1)
    expect(harness.emittedAnswers).toHaveLength(0)

    // Ending one session expires its pending message and leaves the other's answerable.
    second.openQuestion({
      toolCallId: "call-proc-b2",
      questions: [
        {
          question: "Tag the release?",
          header: "Tag",
          multiSelect: false,
          options: [{ label: "Yes", description: "Create tag.", hasPreview: false }],
        },
      ],
    })
    await harness.waitForPosts(3)
    const secondPendingPost = harness.slack.posts[2]!

    second.stop()
    await harness.waitForUpdates(2)
    await waitUntil(
      () => harness!.logLines.some((line) => line.event === "disconnect" && line.instanceId === second.instanceId),
      "second session disconnect",
    )
    expect(harness.slack.updates[1]!.channel).toBe(secondPendingPost.channel)
    expect(harness.slack.updates[1]!.ts).toBe(secondPendingPost.ts)
    expect(harness.updateTexts()[1]).toContain("Session ended")
    expect((await harness.health()).body.instances).toBe(1)

    await harness.clickAnswer(2)
    await harness.waitForEphemerals(1)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")

    // The first session's pending question still opens its modal and accepts an answer.
    await harness.clickAnswer(0)
    const openedModal = harness.slack.modals.at(-1)!
    expect(JSON.stringify(openedModal.view.blocks)).toContain("Which database driver should we use?")
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(3)
    expect(firstQ.externalAnswer).toMatchObject({
      toolCallId: "call-proc-a",
      answers: [{ questionIndex: 0, optionIndexes: [0] }],
    })
    expect(harness.slack.updates[2]!.ts).toBe(harness.slack.posts[0]!.ts)
    expect(harness.updateTexts()[2]).toContain("Answered in Slack")
    expect(harness.updateTexts()[2]).toContain("Postgres.js")
  })
})

describe("the Slack message timestamp in the log", () => {
  test("is kept under messageTs, distinct from the line's own ISO ts", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    await harness.settle({ text: "a notice the log must locate" })
    await harness.waitForPosts(1)
    harness.openQuestion({ toolCallId: "call-log-ts", questions: singleQuestion })
    await harness.waitForPosts(2)
    await harness.clickAnswer(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)

    const h = harness!
    const notice = h.slack.posts[0]!
    const question = h.slack.posts[1]!
    const postLine = h.logLines.find((line) => line.event === "post")!
    const askLine = h.logLines.find((line) => line.event === "ask.post")!
    const editLine = h.logLines.find((line) => line.event === "ask.edit")!

    expect(postLine).toMatchObject({ channel: notice.channel, messageTs: notice.ts })
    expect(askLine).toMatchObject({ toolCallId: "call-log-ts", channel: question.channel, messageTs: question.ts })
    expect(editLine).toMatchObject({
      toolCallId: "call-log-ts",
      channel: question.channel,
      messageTs: question.ts,
      state: "answered-slack",
    })

    for (const line of [postLine, askLine, editLine]) {
      expect(line.ts).not.toBe(line.messageTs)
      expect(Number.isNaN(Date.parse(line.ts))).toBe(false)
      expect(Number(line.messageTs as string)).toBeGreaterThan(0)
    }
  })
})

describe("the transitions this ticket owns, in the log", () => {
  test("expire, retry and dedupe-hit each write one structured line and no line carries a token", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" }, retry: { attempts: 2, baseBackoffMs: 5, maxBackoffMs: 5 } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // retry: a rate-limited post that then succeeds.
    harness.slack.failNextPost({ times: 1, retryAfterMs: 5 })
    await harness.settle({ text: "post after a limit" })
    await harness.waitForPosts(1)

    // dedupe-hit: the same Slack envelope delivered twice.
    const post = harness.slack.posts[0]!
    const reply = {
      channel: post.channel,
      ts: "17.000300",
      threadTs: post.ts,
      userId: "U0ALLOWLIST",
      text: "twice",
      eventId: "Ev-log-1",
    }
    await harness.relay.handleMessageEvent(reply)
    await harness.relay.handleMessageEvent(reply)
    await harness.waitForUpdates(1)

    // expire: a pending question whose session ends.
    harness.openQuestion({ toolCallId: "call-log-expire", questions: singleQuestion })
    await harness.waitForPosts(2)
    harness.endSession()
    await harness.waitForUpdates(2)

    const h = harness!
    const byEvent = (event: string) => h.logLines.filter((line) => line.event === event)
    expect(byEvent("slack.retry")).toHaveLength(1)
    expect(byEvent("slack.dedupe")).toHaveLength(1)
    expect(byEvent("ask.expire")).toHaveLength(1)

    for (const line of [...h.logLines, ...h.extensionLog()]) {
      expect(typeof line.ts).toBe("string")
      expect(Number.isNaN(Date.parse(line.ts))).toBe(false)
      expect(["debug", "info", "warn", "error"]).toContain(line.level)
      expect(typeof line.event).toBe("string")
    }
    expect(JSON.stringify([...h.logLines, ...h.extensionLog()])).not.toContain(TEST_TOKEN)
  })
})

describe("what counts as retryable", () => {
  test("retries a rate limit carrying a Retry-After header and caps the wait at maxBackoffMs", async () => {
    harness = await startHarness({ retry: { attempts: 3, baseBackoffMs: 5, maxBackoffMs: 25 } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.slack.failNextPost({
      times: 1,
      error: Object.assign(new Error("ratelimited"), { code: "ratelimited", headers: { "retry-after": "0.02" } }),
    })
    await harness.settle({ text: "after header hint" })
    await harness.waitForPosts(1)

    expect(harness.postTexts()[0]).toContain("after header hint")
    expect(harness.logLines.find((line) => line.event === "slack.retry")).toMatchObject({
      action: "postMessage",
      attempt: 1,
      reason: "rate_limited",
      retryAfterMs: 20,
      waitMs: 20,
    })

    // A Slack hint past maxBackoffMs is capped rather than sleeping for a minute.
    const started = Date.now()
    harness.slack.failNextPost({
      times: 1,
      error: Object.assign(new Error("ratelimited"), { code: "ratelimited", retryAfter: 60 }),
    })
    await harness.settle({ text: "after capped hint" })
    await harness.waitForPosts(2)

    expect(Date.now() - started).toBeLessThan(1_000)
    expect(harness.postTexts()[1]).toContain("after capped hint")
    const retries = harness.logLines.filter((line) => line.event === "slack.retry")
    expect(retries.at(-1)).toMatchObject({
      action: "postMessage",
      attempt: 1,
      reason: "rate_limited",
      retryAfterMs: 60_000,
      waitMs: 25,
    })
  })

  test("retries transient 5xx and ECONNRESET errors with doubling backoff up to maxBackoffMs", async () => {
    harness = await startHarness({ retry: { attempts: 4, baseBackoffMs: 5, maxBackoffMs: 15 } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.slack.failNextPost({ times: 3, error: Object.assign(new Error("upstream 503"), { status: 503 }) })
    await harness.settle({ text: "after 503 burst" })
    await harness.waitForPosts(1)

    expect(harness.postTexts()[0]).toContain("after 503 burst")
    const firstRetries = harness.logLines.filter((line) => line.event === "slack.retry")
    expect(firstRetries.map((line) => line.reason)).toEqual(["transient", "transient", "transient"])
    expect(firstRetries.map((line) => line.waitMs)).toEqual([5, 10, 15])

    harness.slack.failNextPost({
      times: 1,
      error: Object.assign(new Error("socket reset"), { original: { code: "ECONNRESET" } }),
    })
    await harness.settle({ text: "after socket reset" })
    await harness.waitForPosts(2)

    expect(harness.postTexts()[1]).toContain("after socket reset")
    expect(harness.logLines.filter((line) => line.event === "slack.retry").at(-1)).toMatchObject({
      action: "postMessage",
      reason: "transient",
      waitMs: 5,
    })
  })

  test("does not retry permanent Slack errors and keeps the relay healthy for later runs", async () => {
    harness = await startHarness({ retry: { attempts: 3, baseBackoffMs: 5, maxBackoffMs: 20 } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.slack.failNextPost({
      times: 1,
      error: Object.assign(new Error("channel_not_found"), { code: "channel_not_found" }),
    })
    await harness.settle({ text: "missing channel" })
    await waitUntil(
      () => harness!.logLines.filter((line) => line.event === "slack.failed").length >= 1,
      "permanent channel_not_found failure",
    )

    expect(harness.slack.postAttempts).toBe(1)
    expect(harness.logLines.filter((line) => line.event === "slack.retry")).toHaveLength(0)
    expect(harness.logLines.find((line) => line.event === "slack.failed")).toMatchObject({
      action: "postMessage",
      attempt: 1,
      reason: "permanent",
    })

    harness.slack.failNextPost({ times: 1, error: new Error("boom") })
    await harness.settle({ text: "generic error" })
    await waitUntil(
      () => harness!.logLines.filter((line) => line.event === "slack.failed").length >= 2,
      "permanent generic failure",
    )

    expect(harness.slack.postAttempts).toBe(2)
    expect(harness.logLines.filter((line) => line.event === "slack.retry")).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)

    await harness.settle({ text: "later run still posts" })
    await harness.waitForPosts(1)
    expect(harness.postTexts()[0]).toContain("later run still posts")
  })
})
