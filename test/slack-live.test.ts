import { describe, expect, test } from "bun:test"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import { handleSocketModeEvent, type LiveSlackOptions } from "../packages/relay/src/slack-live.ts"
import type { SlackInteraction, SlackMessageEvent } from "../packages/relay/src/slack.ts"

const TEST_USER = "U0ALLOWLIST"

/**
 * The Socket Mode envelope, driven straight at the handler: everything below
 * this is the boundary Slack actually calls, so a test here says what the relay
 * sees, not how it is wired to the socket.
 */
function boundary() {
  const logLines: LogLine[] = []
  const received: SlackMessageEvent[] = []
  const interactions: SlackInteraction[] = []
  let acks = 0
  const logger = createLogger({ source: "relay", sink: { write: (line) => logLines.push(line) } })
  const options: LiveSlackOptions = {
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger,
    allowedUserId: TEST_USER,
    onMessage: (event) => {
      received.push(event)
    },
    onInteraction: (interaction, ack) => {
      interactions.push(interaction)
      ack()
    },
  }

  return {
    logLines,
    received,
    interactions,
    acks: () => acks,
    async deliver(event: Record<string, unknown>, eventId = "Ev00000001"): Promise<void> {
      await handleSocketModeEvent(options, {
        type: "events_api",
        body: { event_id: eventId, event },
        ack: async () => {
          acks += 1
        },
      })
    },
    /** An `interactive` envelope, which is how every button click and modal event arrives. */
    async deliverInteractive(body: Record<string, unknown>): Promise<void> {
      await handleSocketModeEvent(options, {
        type: "interactive",
        body,
        ack: async () => {
          acks += 1
        },
      })
    },
    events: () => logLines.map((line) => line.event),
  }
}

const dm = (overrides: Record<string, unknown> = {}) => ({
  type: "message",
  channel: "D1",
  ts: "1700000000.000100",
  text: "continue please",
  ...overrides,
})

describe("a Slack event that is not a message from a person", () => {
  test("a bot post is ignored without a slack.not_allowed line", async () => {
    const slack = boundary()

    await slack.deliver(dm({ subtype: "bot_message", bot_id: "B1", user: undefined, username: "ci" }))

    expect(slack.received).toHaveLength(0)
    expect(slack.events()).not.toContain("slack.not_allowed")
    expect(slack.logLines).toHaveLength(0)
    expect(slack.acks()).toBe(1)
  })

  test("an edit is ignored without a slack.not_allowed line", async () => {
    const slack = boundary()

    await slack.deliver(
      dm({
        subtype: "message_changed",
        user: "U9STRANGER",
        message: { type: "message", user: "U9STRANGER", text: "edited", ts: "1700000000.000100" },
      }),
    )

    expect(slack.received).toHaveLength(0)
    expect(slack.events()).not.toContain("slack.not_allowed")
    expect(slack.logLines).toHaveLength(0)
  })
})


describe("a DM from a user who is not allowlisted", () => {
  test("reaches the relay, which is what names reply.ignored", async () => {
    const slack = boundary()

    await slack.deliver(dm({ user: "U9STRANGER", ts: "1700000000.000200" }), "Ev00000002")

    expect(slack.received).toEqual([
      {
        channel: "D1",
        ts: "1700000000.000200",
        userId: "U9STRANGER",
        text: "continue please",
        eventId: "Ev00000002",
      },
    ])
  })
})

/**
 * The shapes Slack's own client posts for `blocks.actions`, kept verbatim where
 * they matter. A button on a message carries a `block_id` just as a control in a
 * modal does, and its payload can carry `view: null`; telling the two apart by
 * anything but the view once made every `Answer` click a silent no-op, which
 * Slack reports to the user as `dispatch_failed`.
 */
const answerButton = {
  type: "block_actions",
  user: { id: TEST_USER },
  trigger_id: "trig-answer-1",
  container: { type: "message", message_ts: "1797057982.938769", channel_id: "D0CRF7B7B0D", is_ephemeral: false },
  message: { ts: "1797057982.938769", channel: "D0CRF7B7B0D" },
  channel: { id: "D0CRF7B7B0D" },
  actions: [
    {
      action_id: "pisig_answer",
      block_id: "WwW2e",
      text: { type: "plain_text", text: "Answer", emoji: true },
      value: "call_7342715125bd48a6b0fc0c2d|fc_call_7342715125bd48a6b0fc0c2d",
      style: "primary",
      type: "button",
    },
  ],
}

const radioInsideModal = {
  type: "block_actions",
  user: { id: TEST_USER },
  trigger_id: "trig-choice-1",
  view: { id: "V0123456789", hash: "1797058000.abcdef01", private_metadata: "call_7342715125bd48a6b0fc0c2d" },
  actions: [
    { type: "radio_buttons", block_id: "q_0_choice", action_id: "choice", selected_option: { value: "1" } },
  ],
}

describe("an interactive payload at the Slack boundary", () => {
  test("the Answer button on a message reaches the relay as a click, block_id notwithstanding", async () => {
    const slack = boundary()

    await slack.deliverInteractive(answerButton)

    expect(slack.interactions).toHaveLength(1)
    expect(slack.interactions[0]).toMatchObject({
      type: "block_actions",
      actionId: "pisig_answer",
      value: "call_7342715125bd48a6b0fc0c2d|fc_call_7342715125bd48a6b0fc0c2d",
      triggerId: "trig-answer-1",
      channelId: "D0CRF7B7B0D",
      messageTs: "1797057982.938769",
    })
    // It is a click on a message, so it names no modal.
    expect((slack.interactions[0] as { modal?: unknown }).modal).toBeUndefined()
    expect(slack.acks()).toBe(1)
  })

  test("the same button with `view: null` is still a click on a message", async () => {
    const slack = boundary()

    await slack.deliverInteractive({ ...answerButton, view: null })

    expect(slack.interactions).toHaveLength(1)
    expect(slack.interactions[0]).toMatchObject({ actionId: "pisig_answer" })
  })

  test("a choice inside the modal reaches the relay with the view it belongs to", async () => {
    const slack = boundary()

    await slack.deliverInteractive(radioInsideModal)

    expect(slack.interactions).toHaveLength(1)
    expect(slack.interactions[0]).toMatchObject({
      type: "block_actions",
      actionId: "choice",
      value: "1",
      modal: {
        blockId: "q_0_choice",
        selectedValue: "1",
        viewId: "V0123456789",
        hash: "1797058000.abcdef01",
        toolCallId: "call_7342715125bd48a6b0fc0c2d",
      },
    })
    // The payload's shape is on a line of its own, because the parser's idea of
    // it is the thing most likely to drift from what Slack sends.
    const shape = slack.logLines.find((line) => line.event === "slack.interaction")
    expect(shape).toMatchObject({
      type: "block_actions",
      actionId: "choice",
      actionKeys: ["type", "block_id", "action_id", "selected_option"],
    })
    expect(String(shape!.selected)).toContain('"value":"1"')
  })

  test("a payload of no known shape is acknowledged, dropped, and named in the log", async () => {
    const slack = boundary()

    await slack.deliverInteractive({
      type: "block_actions",
      user: { id: TEST_USER },
      trigger_id: "trig-x",
      actions: [{ action_id: "pisig_answer" }],
    })

    // Slack shows an acknowledged no-op as `dispatch_failed`: the line is the
    // only place the cause can be read, so it says what arrived.
    expect(slack.interactions).toHaveLength(0)
    expect(slack.acks()).toBe(1)
    expect(slack.events()).toEqual(["slack.interaction.unparsed"])
    expect(slack.logLines[0]).toMatchObject({ type: "block_actions", actionId: "pisig_answer" })
  })
})
