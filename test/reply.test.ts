import { afterEach, describe, expect, test } from "bun:test"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import { handleSocketModeEvent } from "../packages/relay/src/slack-live.ts"
import { startHarness, TEST_TOKEN, TEST_USER, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

const question: AskPromptQuestion[] = [
  {
    question: "Which database driver should we use?",
    header: "Driver",
    multiSelect: false,
    options: [{ label: "Postgres.js", description: "Fast and small.", hasPreview: false }],
  },
]

/** A settled run whose notice is the DM's only message. */
async function settleOneRun(h: Harness): Promise<void> {
  h.startSession("tui")
  await h.waitForConnect()
  await h.settle({ text: "All tests pass. The branch is clean." })
  await h.waitForPosts(1)
}

describe("a reply in the settled notice's thread", () => {
  test("continues the same session: the reply becomes a user message and the message is edited to Continued", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    const post = harness.slack.posts[0]!
    await harness.replyToMessage("now rebase it onto main\nand push")

    await harness.waitForUpdates(1)

    // The reply reached the plugin as one versioned `reply` frame.
    const replyFrame = harness.frames.find((f) => f.frame.type === "reply")?.frame as unknown as Record<
      string,
      unknown
    >
    expect(replyFrame).toMatchObject({ v: FRAME_VERSION, type: "reply", instanceId: harness.signal().instanceId })
    expect(replyFrame.text).toBe("now rebase it onto main\nand push")

    // It became a user message, verbatim, and never a command.
    expect(harness.userMessages).toHaveLength(1)
    const injected = harness.userMessages[0]!
    expect(injected.content).toBe("now rebase it onto main\nand push")
    expect(injected.options?.expandPromptTemplates).toBe(false)

    // The notice is edited in place to Continued, with the reply's first line.
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    const edited = harness.updateTexts()[0]!
    expect(edited).toContain("Continued")
    expect(edited).toContain("now rebase it onto main")
    expect(edited).not.toContain("and push")

    expect(harness.logLines.map((line) => line.event)).toContain("reply.accepted")
  })

  test("keeps the truncation marker when Slack's section limit is what cut the notice", async () => {
    // PISIG_NOTICE_CHARS allows 5000, so only the relay's own 3000-character
    // clamp cuts this 4000-character answer — on the post and on the edit.
    harness = await startHarness({ env: { PISIG_NOTICE_CHARS: "5000" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "z".repeat(4000) })
    await harness.waitForPosts(1)

    await harness.replyToMessage("continue")
    await harness.waitForUpdates(1)

    const blocks = harness.slack.updates[0]!.blocks as Array<{ text?: { text?: string } }>
    const body = blocks[2]!.text!.text!
    expect(body.length).toBeLessThanOrEqual(3000)
    expect(body).toContain("z".repeat(2900))
    expect(body.toLowerCase()).toContain("truncated")
  })

  test("a second reply to the same notice is refused with an ephemeral note and injects nothing", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    await harness.replyToMessage("first reply")
    await harness.waitForUpdates(1)

    await harness.replyToMessage("second reply")
    await harness.waitForEphemerals(1)
    await Bun.sleep(60)

    expect(harness.userMessages).toHaveLength(1)
    expect(harness.userMessages[0]!.content).toBe("first reply")
    expect(harness.slack.updates).toHaveLength(1)
    expect(harness.slack.ephemerals[0]!.text).toMatch(/already|continued|expired/i)
    expect(harness.logLines.filter((line) => line.event === "reply.refused")).toHaveLength(1)
  })

  test("a reply while pi is running again is refused with an ephemeral note and injects nothing", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    // A new run started — from the terminal — after the notice was posted.
    harness.startRun()
    await Bun.sleep(20)

    await harness.replyToMessage("too late")
    await harness.waitForEphemerals(1)
    await Bun.sleep(60)

    expect(harness.slack.ephemerals[0]!.text).toBe("pi is running — this notice has expired")
    expect(harness.userMessages).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
  })

  test("a reply once the session has ended is refused with an ephemeral note", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    harness.endSession()
    await Bun.sleep(80)

    await harness.replyToMessage("anyone there?")
    await harness.waitForEphemerals(1)
    await Bun.sleep(60)

    expect(harness.slack.ephemerals[0]!.text).toContain("this notice has expired")
    expect(harness.userMessages).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
  })

  test("a reply from a Slack user outside the allowlist is ignored silently", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    await harness.replyToMessage("please do something", { userId: "U9INTRUDER" })
    await Bun.sleep(120)

    expect(harness.userMessages).toHaveLength(0)
    expect(harness.slack.ephemerals).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "reply")).toBe(false)
  })

  test("a thread reply under a question message is refused; answers only travel through the modal", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-reply-1", questions: question })
    await harness.waitForPosts(1)

    await harness.replyToMessage("Postgres.js", { postIndex: 0 })
    await harness.waitForEphemerals(1)
    await Bun.sleep(60)

    const note = harness.slack.ephemerals[0]!
    expect(note.text.toLowerCase()).toContain("answer")
    expect(note.text.toLowerCase()).toContain("modal")
    expect(harness.userMessages).toHaveLength(0)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)

    // The question is still pending and answerable through the button.
    const ack = await harness.clickAnswer(0)
    expect(ack.acked).toBe(true)
    expect(harness.slack.modals).toHaveLength(1)
  })
})

describe("a relay restart between the reply and its ack", () => {
  test("replays the stored reply on reconnect, then renders the ack's Continued edit instead of leaving the thread silent", async () => {
    harness = await startHarness()
    // The real extension only supplies the reconnect a restart waits on; the
    // plugin under test is the raw socket below.
    harness.startSession("tui")
    await harness.waitForConnect()

    // A raw plugin posts the notice, so this test controls when the ack is sent
    // and can make it arrive after the restart rather than before it.
    const peer = await harness.dialRaw()
    peer.send(hello("raw-plugin-b"))
    await helloOk(harness, "raw-plugin-b", 1)
    peer.send({
      v: FRAME_VERSION,
      type: "settled",
      instanceId: "raw-plugin-b",
      sessionId: "session-raw-plugin-b",
      machine: "raw-box",
      cwd: "/raw",
      noticeId: "notice-restart-reply-1",
      status: "completed",
      text: "All tests pass.",
      truncated: false,
      settledAt: 1,
    })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.replyToMessage("now rebase it onto main")
    const first = await replyFrameTo(harness, "raw-plugin-b", 1)

    // A fresh relay with empty in-process maps: only the store still knows the
    // reply is owed an ack.
    await harness.restartRelay()

    const returning = await harness.dialRaw()
    returning.send(hello("raw-plugin-b"))
    // The handshake completes before the next frame, as the plugin's socket does.
    await helloOk(harness, "raw-plugin-b", 2)
    returning.send({
      v: FRAME_VERSION,
      type: "session",
      instanceId: "raw-plugin-b",
      sessionId: "session-raw-plugin-b",
      machine: "raw-box",
      cwd: "/raw",
      name: null,
    })

    // The restart must not cost the reply: it is re-sent with the same id.
    const replayed = await replyFrameTo(harness, "raw-plugin-b", 2)
    expect(replayed.replyId).toBe(first.replyId)
    expect(replayed.text).toBe("now rebase it onto main")

    returning.send({
      v: FRAME_VERSION,
      type: "reply.ack",
      instanceId: "raw-plugin-b",
      noticeId: "notice-restart-reply-1",
      replyId: replayed.replyId as string,
      ok: true,
    })
    await harness.waitForUpdates(1)

    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(harness.updateTexts()[0]).toContain("Continued")
    expect(harness.updateTexts()[0]).toContain("now rebase it onto main")
    expect(harness.slack.ephemerals).toHaveLength(0)

    // The reply is settled, not owed: a second ack cannot move the DM again.
    returning.send({
      v: FRAME_VERSION,
      type: "reply.ack",
      instanceId: "raw-plugin-b",
      noticeId: "notice-restart-reply-1",
      replyId: first.replyId as string,
      ok: true,
    })
    await Bun.sleep(60)
    expect(harness.slack.updates).toHaveLength(1)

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

/** Wait for the relay's answer to the hello on the socket this instance dialled. */
async function helloOk(h: Harness, instanceId: string, count: number): Promise<void> {
  await waitUntil(
    () =>
      h.frames.filter(
        (entry) =>
          entry.direction === "out" &&
          entry.frame.type === "hello.ok" &&
          (entry.frame as unknown as Record<string, unknown>).instanceId === instanceId,
      ).length >= count,
    `hello.ok ${count} for ${instanceId}`,
  )
}

/** The nth `reply` the relay sent to one instance, so a replay is the second. */
async function replyFrameTo(h: Harness, instanceId: string, count: number): Promise<Record<string, unknown>> {
  const sent = (): Array<Record<string, unknown>> =>
    h.frames
      .filter((entry) => entry.direction === "out" && entry.frame.type === "reply")
      .map((entry) => entry.frame as unknown as Record<string, unknown>)
      .filter((frame) => frame.instanceId === instanceId)
  await waitUntil(() => sent().length >= count, `reply frame ${count} to ${instanceId}`)
  return sent()[count - 1]!
}

describe("the reply frames on the wire", () => {
  test("only reply and reply.ack carry a reply, both versioned", async () => {
    harness = await startHarness()
    await settleOneRun(harness)
    await harness.replyToMessage("go on")
    await harness.waitForUpdates(1)

    const replyFrames = harness.frames.filter((f) => f.frame.type === "reply" || f.frame.type === "reply.ack")
    expect(replyFrames.map((f) => `${f.direction}:${f.frame.type}`).sort()).toEqual(["in:reply.ack", "out:reply"])

    const ack = replyFrames.find((f) => f.frame.type === "reply.ack")!.frame as unknown as Record<string, unknown>
    expect(ack).toMatchObject({ v: FRAME_VERSION, ok: true, instanceId: harness.signal().instanceId })
    expect(ack.noticeId).toBe((replyFrames.find((f) => f.frame.type === "reply")!.frame as unknown as Record<string, unknown>).noticeId)
    expect(ack.replyId).toBe((replyFrames.find((f) => f.frame.type === "reply")!.frame as unknown as Record<string, unknown>).replyId)
    for (const { frame } of harness.frames) expect(frame.v).toBe(FRAME_VERSION)
  })

  test("the message state follows the plugin's ack, never the click", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    harness.startRun()
    await Bun.sleep(20)
    await harness.replyToMessage("late")
    await harness.waitForEphemerals(1)

    const ack = harness.frames.find((f) => f.frame.type === "reply.ack")?.frame as unknown as Record<string, unknown>
    // The plugin was reached and refused, so the DM was not optimistically edited.
    expect(ack).toMatchObject({ v: FRAME_VERSION, ok: false, code: "expired" })
    expect(harness.slack.updates).toHaveLength(0)

    // The refusal did not spend the notice's one reply: once a run settles and
    // the notice is answerable again, the same thread still accepts one.
    await harness.settle({ text: "a later run" })
    await harness.waitForPosts(2)
    await harness.replyToMessage("after the later run")
    await harness.waitForUpdates(1)
    expect(harness.updateTexts()[0]).toContain("Continued")
    expect(harness.userMessages).toHaveLength(1)
    expect(harness.userMessages[0]!.content).toBe("after the later run")
  })
})

describe("logging a reply", () => {
  test("each transition writes one structured line and no line carries the token", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    await harness.replyToMessage("continue please")
    await harness.waitForUpdates(1)
    await harness.replyToMessage("again")
    await harness.waitForEphemerals(1)
    await harness.replyToMessage("from a stranger", { userId: "U9INTRUDER" })
    await Bun.sleep(80)

    const events = harness.logLines.map((line) => line.event)
    expect(events).toContain("reply.accepted")
    expect(events.filter((event) => event === "reply.refused").length).toBeGreaterThanOrEqual(1)
    expect(events).toContain("reply.ignored")

    expect(JSON.stringify([...harness.logLines, ...harness.extensionLog()])).not.toContain(TEST_TOKEN)
    for (const line of harness.logLines) {
      expect(typeof line.ts).toBe("string")
      expect(["debug", "info", "warn", "error"]).toContain(line.level)
    }
  })
})

describe("a reply that is not a thread reply", () => {
  test("a plain DM message with no thread injects nothing", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    await harness.relay.handleMessageEvent({
      channel: "D1",
      ts: "9.000100",
      userId: "U0ALLOWLIST",
      text: "a loose message",
    })
    await Bun.sleep(100)

    expect(harness.userMessages).toHaveLength(0)
    expect(harness.slack.ephemerals).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
  })
})

describe("a DM arriving at the Slack boundary", () => {
  test("one from someone who is not the allowlisted user ends as reply.ignored", async () => {
    harness = await startHarness()
    await settleOneRun(harness)

    const slackLogs: LogLine[] = []
    let acks = 0
    await handleSocketModeEvent(
      {
        botToken: "xoxb-test",
        appToken: "xapp-test",
        logger: createLogger({ source: "relay", sink: { write: (line) => slackLogs.push(line) } }),
        allowedUserId: TEST_USER,
        onMessage: async (event) => {
          await harness!.relay.handleMessageEvent(event)
        },
      },
      {
        type: "events_api",
        body: {
          event_id: "EvSTRANGER01",
          event: {
            type: "message",
            channel: harness.slack.posts[0]!.channel,
            ts: `${harness.slack.posts[0]!.ts}.000100`,
            thread_ts: harness.slack.posts[0]!.ts,
            user: "U9STRANGER",
            text: "continue please",
          },
        },
        ack: async () => {
          acks += 1
        },
      },
    )
    await Bun.sleep(100)

    expect(acks).toBe(1)
    const ignored = harness.logLines.find((line) => line.event === "reply.ignored")
    expect(ignored).toMatchObject({ user: "U9STRANGER", reason: "not_allowed" })
    expect(slackLogs.map((line) => line.event)).not.toContain("slack.not_allowed")
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.slack.ephemerals).toHaveLength(0)
    expect(harness.userMessages).toHaveLength(0)
  })
})
