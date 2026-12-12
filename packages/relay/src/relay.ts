import { randomUUID } from "node:crypto"
import type { ServerWebSocket } from "bun"
import type { Logger } from "@pi-slack-signal/core"
import {
  CLOSE_PROTOCOL,
  CLOSE_UNAUTHORIZED,
  FRAME_VERSION,
  type AskAnswerFrame,
  type AskClosedFrame,
  type AskOpenFrame,
  type AskVerdictFrame,
  type HelloOkFrame,
  type HelloFrame,
  type PingFrame,
  type PluginFrame,
  type RelayFrame,
  type ReplyAckFrame,
  type ReplyFrame,
  type RevokedFrame,
  type SettledFrame,
  type SessionFrame,
  type SessionEndFrame,
  decodePluginFrame,
} from "@pi-slack-signal/protocol"
import type {
  SlackAck,
  SlackBlockActionEvent,
  SlackEphemeral,
  SlackInteraction,
  SlackMessageEvent,
  SlackSurface,
  SlackUpdate,
} from "./slack.ts"
import {
  ANSWER_ACTION_ID,
  ANSWER_MODAL_CALLBACK_ID,
  CHOICE_ACTION_ID,
  chosenIndexes,
  REPLY_ALREADY_CONTINUED_TEXT,
  REPLY_EXPIRED_TEXT,
  REPLY_GONE_TEXT,
  REPLY_UNDER_QUESTION_TEXT,
  SESSION_ENDED_TEXT,
  INSTANCE_OFFLINE_TEXT,
  ALREADY_SETTLED_TEXT,
  QUESTION_GONE_TEXT,
  alreadyAnsweredBlocks,
  sessionEndedBlocks,
  sessionEndedText,
  alreadyAnsweredText,
  answeredQuestionBlocks,
  answeredQuestionText,
  continuedNoticeBlocks,
  continuedNoticeText,
  extractModalAnswers,
  firstLine,
  noticeBlocks,
  noticeText,
  questionBlocks,
  questionIndexOfChoiceBlock,
  questionModal,
  questionText,
  terminalAnsweredBlocks,
  terminalAnsweredText,
  terminalCancelledBlocks,
  terminalCancelledText,
  terminalClosedBlocks,
  terminalClosedText,
} from "./slack.ts"
import { withSlackRetry, type RetryPolicy } from "./retry.ts"
import type {
  NoticeRecord,
  PendingReplyRecord,
  Presence,
  Store,
  SubmissionRecord,
} from "./store.ts"

export const SERVER_VERSION = "0.1.0"

/** How often the relay pings an instance, until a caller asks for another period. */
export const HEARTBEAT_MS = 15_000
/** How long a silent instance stays in the store before it is treated as gone. */
export const HEARTBEAT_GRACE_MS = 45_000
/** How long `/healthz` waits for the store before it reports it as down. */
export const HEALTH_PING_TIMEOUT_MS = 1_000

export interface RelayOptions {
  port?: number
  hostname?: string
  token: string
  /**
   * Tokens an operator has rotated away. A plugin still presenting one is told
   * `revoked` rather than closed mutely, so it stops mirroring and its
   * `/signal:status` can name the reason instead of retrying forever.
   */
  revokedTokens?: string[]
  /** The one Slack user allowed to interact. Also the DM's owner. */
  allowedUserId: string
  store: Store
  slack: SlackSurface
  /** How often the relay pings a live instance; a pong is the freshness it records. */
  heartbeatMs?: number
  /** How long an instance may stay silent before its presence record is removed. */
  staleAfterMs?: number
  /** How often the relay looks for a silent instance; defaults to `heartbeatMs`. */
  sweepMs?: number
  logger?: Logger
  /** How a Slack call is retried; the default waits out a rate limit three times. */
  retry?: RetryPolicy
  onFrame?: (direction: "in" | "out", frame: PluginFrame | RelayFrame) => void
  now?: () => number
}

export interface Relay {
  readonly url: string
  ready(): Promise<void>
  close(): Promise<void>
  /** Cut every live plugin socket, as a network drop or a restart does. */
  dropConnections(): void
  /** Handle a Slack interactive event (`block_actions`, `view_submission`, `view_closed`). */
  handleInteraction(interaction: SlackInteraction, ack: SlackAck): Promise<void>
  /**
   * Handle an inbound DM message event; anything but a thread reply is ignored.
   * Returns `duplicate` when this `eventId` was already handled, so a caller
   * never needs its own dedupe.
   */
  handleMessageEvent(event: SlackMessageEvent): Promise<"handled" | "duplicate">
}

interface SocketData {
  instanceId: string | null
  authed: boolean
}

/**
 * Where every instance of pi meets the one Slack app. The relay accepts
 * WebSocket connections only (the plugin dials out) and owns the DM: it opens
 * the conversation itself, because no channel id exists in configuration.
 */
export function createRelay(options: RelayOptions): Relay {
  const now = options.now ?? Date.now
  const sockets = new Map<string, ServerWebSocket<SocketData>>()
  const questionLocks = new Map<string, Promise<unknown>>()
  const store = options.store
  const slackSurface = options.slack

  function withQuestionLock<T>(toolCallId: string, work: () => Promise<T>): Promise<T> {
    const previous = questionLocks.get(toolCallId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    questionLocks.set(toolCallId, settled)
    void settled.then(() => {
      if (questionLocks.get(toolCallId) === settled) questionLocks.delete(toolCallId)
    })
    return run
  }

  const log = (event: string, fields: Record<string, unknown> = {}, level: "info" | "warn" | "error" = "info"): void => {
    if (!options.logger) return
    const method = level === "error" ? options.logger.error : level === "warn" ? options.logger.warn : options.logger.info
    method.call(options.logger, event, fields)
  }

  /**
   * Every Slack call goes through the retry policy: a rate limit or a transient
   * transport error is waited out and retried, and a call that never succeeds
   * costs the message, never the plugin or the terminal. `undefined` means Slack
   * did not answer — never that the operation was refused.
   */
  const callSlack = <T>(action: string, call: () => Promise<T>): Promise<T | undefined> =>    withSlackRetry(action, call, { logger: options.logger ?? silentLogger, policy: options.retry })

  /** The one Slack call whose failure is always acceptable: a note nobody sees. */
  const postEphemeral = (input: SlackEphemeral): Promise<unknown> =>
    callSlack("postEphemeral", () => slackSurface.postEphemeral(input))

  /** The one Slack edit most of this file makes: a message replaced in place. */
  const updateMessage = (input: SlackUpdate): Promise<unknown> =>
    callSlack("updateMessage", () => slackSurface.updateMessage(input))

  const send = (socket: ServerWebSocket<SocketData>, frame: RelayFrame): void => {
    const outgoing: RelayFrame = { ...frame, v: FRAME_VERSION }
    options.onFrame?.("out", outgoing)
    socket.send(JSON.stringify(outgoing))
  }

  async function handleHello(socket: ServerWebSocket<SocketData>, frame: HelloFrame): Promise<void> {
    if (frame.token !== options.token) {
      // A token this relay used to accept and no longer does is a rotation, not
      // an intrusion: say so in a frame the plugin can act on and report.
      const rotated = (options.revokedTokens ?? []).includes(frame.token)
      if (rotated) {
        socket.data.authed = false
        send(socket, {
          v: FRAME_VERSION,
          type: "revoked",
          instanceId: frame.instanceId,
          reason: "token_rotated",
        } satisfies RevokedFrame)
        log("auth.revoked", { instanceId: frame.instanceId, reason: "token_rotated" }, "warn")
        socket.close(CLOSE_UNAUTHORIZED, "revoked")
        return
      }
      log("auth.rejected", { instanceId: frame.instanceId }, "warn")
      socket.close(CLOSE_UNAUTHORIZED, "unauthorized")
      return
    }
    if (socket.data.authed && socket.data.instanceId !== frame.instanceId) {
      log("hello.refused", { instanceId: frame.instanceId, reason: "socket already bound" }, "warn")
      socket.close(CLOSE_PROTOCOL, "already bound")
      return
    }

    socket.data.authed = true
    socket.data.instanceId = frame.instanceId
    sockets.set(frame.instanceId, socket)

    await store.putPresence({
      instanceId: frame.instanceId,
      machine: frame.machine,
      sessionId: frame.sessionId,
      cwd: frame.cwd,
      heartbeatAt: now(),
    })

    const ok: HelloOkFrame = {
      v: FRAME_VERSION,
      type: "hello.ok",
      instanceId: frame.instanceId,
      heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
      serverVersion: SERVER_VERSION,
    }
    send(socket, ok)
    log("connect", { instanceId: frame.instanceId, machine: frame.machine, sessionId: frame.sessionId })
  }

  async function handleSession(socket: ServerWebSocket<SocketData>, frame: SessionFrame): Promise<void> {
    await store.putPresence({
      instanceId: frame.instanceId,
      machine: frame.machine,
      sessionId: frame.sessionId,
      cwd: frame.cwd,
      heartbeatAt: now(),
    })
    log("session", {
      instanceId: frame.instanceId,
      sessionId: frame.sessionId,
      machine: frame.machine,
      cwd: frame.cwd,
    })
    await replayPendingReplies(socket, frame.instanceId)
  }

  /**
   * What a restarted relay still owes this instance: a reply whose ack never
   * made it back. The plugin stays the gate — it either takes the reply, so the
   * DM moves to Continued, or refuses a notice it already consumed, so the
   * sender is told and the record is consumed rather than left owed.
   */
  async function replayPendingReplies(socket: ServerWebSocket<SocketData>, instanceId: string): Promise<void> {
    for (const pending of await store.listPendingReplies(instanceId)) {
      const notice = await store.getNotice(pending.noticeId)
      if (!notice || notice.state !== "settled") {
        await store.takePendingReply(pending.replyId)
        log("reply.replay.skipped", {
          instanceId,
          noticeId: pending.noticeId,
          replyId: pending.replyId,
          reason: notice ? "already_continued" : "notice_missing",
        })
        continue
      }
      send(socket, replyFrame(pending, notice.sessionId))
      log("reply.replay", { instanceId, noticeId: pending.noticeId, replyId: pending.replyId })
    }
  }

  /**
   * The DM's channel id, opened once and remembered. `undefined` means Slack
   * could not be reached, which is a skipped message, never a crash.
   */
  async function ensureDmChannel(): Promise<string | undefined> {
    let channelId = await store.getDmChannel(options.allowedUserId)
    if (!channelId) {
      const opened = await callSlack("openConversation", () =>
        slackSurface.openConversation({ userId: options.allowedUserId }),
      )
      if (!opened) return undefined
      channelId = opened.channelId
      await store.putDmChannel(options.allowedUserId, channelId)
      log("dm.opened", { channel: channelId })
    }
    return channelId
  }

  /**
   * The answer modal rebuilt around the option the user just selected, so its
   * preview replaces the one under the question. Nothing is kept between
   * updates: the tool call id travels in the view's own `private_metadata`, and
   * what the user typed elsewhere survives because every `block_id` and
   * `action_id` is the same in the rebuilt view. The update carries Slack's own
   * `hash`: a change that arrived later but was handled first wins, and this
   * one is refused instead of overwriting it.
   */
  async function handleChoicePreview(interaction: SlackBlockActionEvent): Promise<void> {
    const choice = interaction.modal
    if (!choice) return
    const { blockId, viewId, hash, toolCallId } = choice
    const questionIndex = questionIndexOfChoiceBlock(blockId)
    if (questionIndex === undefined) return

    const record = await store.getQuestion(toolCallId)
    const question = record?.questions.find((q) => q.index === questionIndex)
    if (!record || !question) {
      log("ask.preview.missing", { toolCallId, questionIndex }, "warn")
      return
    }
    // A multi-select question has no preview, as in the tool itself, so a
    // change there settles nothing and replaces nothing.
    if (question.multiSelect) {
      log("ask.preview.skipped", { toolCallId, questionIndex, reason: "multi_select" })
      return
    }
    // What the control now holds, read where Slack keeps it: the view's own
    // state for this block, which is the same reading a submission carries.
    // The action itself says what changed and is only the fallback, because
    // its shape is the one part of the payload Slack has varied.
    const stateValues = choice.state[blockId]?.[CHOICE_ACTION_ID]
    const held = chosenIndexes(stateValues, question.options.length)
    const selected = held.length > 0 ? held[0]! : Number.parseInt(choice.selectedValue, 10)
    const valid = Number.isInteger(selected) && selected >= 0 && selected < question.options.length
    await callSlack("updateModal", () =>
      slackSurface.updateModal({
        viewId,
        hash,
        view: questionModal({
          toolCallId,
          questions: record.questions,
          previews: valid ? { [questionIndex]: selected } : {},
        }),
      }),
    )
    log("ask.preview", {
      toolCallId,
      questionIndex,
      optionIndex: valid ? selected : null,
      // The two readings, so a disagreement is one line and not a theory.
      actionValue: choice.selectedValue,
      stateType: stateValues?.type ?? null,
    })
  }

  async function handleAskOpen(frame: AskOpenFrame): Promise<void> {
    const existing = await store.getQuestion(frame.toolCallId)
    if (existing) {
      // A reconnect re-announces a questionnaire the relay already posted. The
      // message is the one that exists: it returns to `pending` (a session that
      // ended had expired it) and nothing is posted a second time.
      if (existing.state === "expired") {
        await store.putQuestion({ ...existing, state: "pending", updatedAt: now() })
        await updateMessage({
          channel: existing.channel,
          ts: existing.ts,
          text: questionText({
            machine: existing.machine,
            shortSessionId: existing.sessionId.slice(0, 8),
            questions: existing.questions,
          }),
          blocks: questionBlocks({
            machine: existing.machine,
            cwd: existing.cwd,
            shortSessionId: existing.sessionId.slice(0, 8),
            toolCallId: existing.toolCallId,
            questions: existing.questions,
          }),
        })
        log("ask.reopen", {
          instanceId: existing.instanceId,
          toolCallId: existing.toolCallId,
          channel: existing.channel,
          messageTs: existing.ts,
          state: "pending",
        })
        return
      }
      log("ask.post.skipped", { instanceId: frame.instanceId, toolCallId: frame.toolCallId, state: existing.state })
      return
    }

    const channelId = await ensureDmChannel()
    if (!channelId) {
      log(
        "ask.post.skipped",
        { instanceId: frame.instanceId, toolCallId: frame.toolCallId, reason: "slack_unavailable" },
        "warn",
      )
      return
    }
    const shortSessionId = frame.sessionId.slice(0, 8)
    const posted = await callSlack("postMessage", () =>
      slackSurface.postMessage({
        channel: channelId,
        text: questionText({
          machine: frame.machine,
          shortSessionId,
          questions: frame.questions,
        }),
        blocks: questionBlocks({
          machine: frame.machine,
          cwd: frame.cwd,
          shortSessionId,
          toolCallId: frame.toolCallId,
          questions: frame.questions,
        }),
      }),
    )
    if (!posted) {
      // Slack never answered, so there is no message to key a decision to. A
      // record without a ts would be a card that cannot be edited or expired.
      log(
        "ask.post.skipped",
        { instanceId: frame.instanceId, toolCallId: frame.toolCallId, reason: "slack_unavailable" },
        "warn",
      )
      return
    }

    const at = now()
    await store.putQuestion({
      toolCallId: frame.toolCallId,
      instanceId: frame.instanceId,
      sessionId: frame.sessionId,
      machine: frame.machine,
      cwd: frame.cwd,
      channel: posted.channel,
      ts: posted.ts,
      state: "pending",
      questions: frame.questions,
      openedAt: frame.openedAt,
      updatedAt: at,
    })

    log("ask.post", {
      instanceId: frame.instanceId,
      toolCallId: frame.toolCallId,
      channel: posted.channel,
      messageTs: posted.ts,
    })
  }

  async function handleSettled(frame: SettledFrame): Promise<void> {
    const channelId = await ensureDmChannel()
    if (!channelId) {
      log("post.skipped", { instanceId: frame.instanceId, noticeId: frame.noticeId, reason: "slack_unavailable" }, "warn")
      return
    }

    const shortSessionId = frame.sessionId.slice(0, 8)
    const posted = await callSlack("postMessage", () =>
      slackSurface.postMessage({
        channel: channelId,
        text: noticeText({
          status: frame.status,
          machine: frame.machine,
          shortSessionId,
          text: frame.text,
          truncated: frame.truncated,
        }),
        blocks: noticeBlocks({
          status: frame.status,
          machine: frame.machine,
          cwd: frame.cwd,
          shortSessionId,
          text: frame.text,
          truncated: frame.truncated,
        }),
      }),
    )
    if (!posted) {
      log("post.skipped", { instanceId: frame.instanceId, noticeId: frame.noticeId, reason: "slack_unavailable" }, "warn")
      return
    }

    // The notice is the reply's only handle: the thread is keyed by this ts, so
    // the mapping is written before Slack can deliver a reply to it.
    await store.putNotice({
      noticeId: frame.noticeId,
      instanceId: frame.instanceId,
      sessionId: frame.sessionId,
      machine: frame.machine,
      cwd: frame.cwd,
      channel: posted.channel,
      ts: posted.ts,
      status: frame.status,
      text: frame.text,
      truncated: frame.truncated,
      state: "settled",
      settledAt: frame.settledAt,
      updatedAt: now(),
    })
    log("post", {
      instanceId: frame.instanceId,
      noticeId: frame.noticeId,
      channel: posted.channel,
      messageTs: posted.ts,
      status: frame.status,
      truncated: frame.truncated,
    })
  }

  /**
   * One thread reply, from the allowlisted user, under something in the DM.
   * A question's message refuses it (the modal is the only answer path); a
   * notice forwards it and lets the plugin's ack decide the message's state.
   */
  async function handleMessageEvent(event: SlackMessageEvent): Promise<"handled" | "duplicate"> {
    // Dedupe first, before any call: a redelivery must cost nothing, not even a log
    // line per stage. The store holds the claim, so a restart does not re-handle it.
    if (event.eventId && !(await store.claimEvent(event.eventId, now()))) {
      log("slack.dedupe", { eventId: event.eventId, messageTs: event.ts })
      return "duplicate"
    }
    await dispatchMessageEvent(event)
    return "handled"
  }

  async function dispatchMessageEvent(event: SlackMessageEvent): Promise<void> {
    if (event.userId !== options.allowedUserId) {
      log("reply.ignored", { user: event.userId, messageTs: event.ts, reason: "not_allowed" }, "warn")
      return
    }
    if (!event.threadTs || event.threadTs === event.ts) {
      // A loose DM is not a reply: there is nothing for it to continue.
      log("reply.ignored", { messageTs: event.ts, reason: "not_a_thread_reply" })
      return
    }

    const text = event.text.trim()
    if (text.length === 0) {
      log("reply.ignored", { messageTs: event.ts, reason: "empty" })
      return
    }

    const owner = await store.getThreadOwner(event.channel, event.threadTs)
    if (!owner) {
      log("reply.ignored", { messageTs: event.ts, reason: "unknown_thread" }, "warn")
      return
    }

    if (owner.kind === "question") {
      log("reply.refused", { toolCallId: owner.toolCallId, messageTs: event.ts, reason: "question_message" })
      await postEphemeral({
        channel: event.channel,
        user: event.userId,
        text: REPLY_UNDER_QUESTION_TEXT,
      })
      return
    }

    const notice = await store.getNotice(owner.noticeId)
    if (!notice) {
      log("reply.refused", { noticeId: owner.noticeId, messageTs: event.ts, reason: "notice_missing" }, "warn")
      await postEphemeral({ channel: event.channel, user: event.userId, text: REPLY_GONE_TEXT })
      return
    }

    const socket = sockets.get(notice.instanceId)
    const live = (await store.getPresence(notice.instanceId)) !== undefined && socket !== undefined
    if (!live) {
      log("reply.refused", { noticeId: notice.noticeId, instanceId: notice.instanceId, reason: "gone" })
      await postEphemeral({ channel: event.channel, user: event.userId, text: REPLY_GONE_TEXT })
      return
    }

    if (notice.state !== "settled") {
      log("reply.refused", { noticeId: notice.noticeId, instanceId: notice.instanceId, reason: "already_continued" })
      await postEphemeral({ channel: event.channel, user: event.userId, text: REPLY_ALREADY_CONTINUED_TEXT })
      return
    }

    // The plugin is the gate: it holds the run's own state, so it decides
    // whether the notice is still the one-shot it looks like. The reply is
    // stored before it leaves, so a restart can still ask for its ack.
    const replyId = randomUUID()
    const pending: PendingReplyRecord = {
      replyId,
      instanceId: notice.instanceId,
      noticeId: notice.noticeId,
      replyTs: event.ts,
      userId: event.userId,
      text,
      createdAt: now(),
    }
    await store.putPendingReply(pending)
    send(socket, replyFrame(pending, notice.sessionId))
    log("reply.forwarded", { instanceId: notice.instanceId, noticeId: notice.noticeId, replyId, replyTs: event.ts })
  }

  /** The one frame a reply travels in, whether first sent or replayed after a restart. */
  function replyFrame(pending: PendingReplyRecord, sessionId: string): ReplyFrame {
    return {
      v: FRAME_VERSION,
      type: "reply",
      instanceId: pending.instanceId,
      noticeId: pending.noticeId,
      sessionId,
      replyId: pending.replyId,
      replyTs: pending.replyTs,
      text: pending.text,
    }
  }

  async function handleReplyAck(frame: ReplyAckFrame): Promise<void> {
    // Take-and-delete: a replayed reply whose ack arrives twice moves the DM once.
    const pending = await store.takePendingReply(frame.replyId)
    const notice = await store.getNotice(pending?.noticeId ?? frame.noticeId)

    if (!frame.ok) {
      const channel = notice?.channel ?? (await ensureDmChannel())
      log("reply.refused", {
        instanceId: frame.instanceId,
        noticeId: frame.noticeId,
        replyId: frame.replyId,
        reason: frame.code ?? "refused",
      })
      if (channel) {
        await postEphemeral({
        channel,
        user: pending?.userId ?? options.allowedUserId,
        // The plugin refused the frame itself: a run started, or the session
        // no longer holds this notice.
        text: frame.code === "not_found" ? REPLY_GONE_TEXT : REPLY_EXPIRED_TEXT,
      })
      }
      return
    }

    if (!notice) return

    // Accepted by the plugin, so now — and only now — the message moves.
    const consumed = await store.consumeNotice(notice.noticeId, firstLine(pending?.text ?? ""), now())
    if (!consumed) {
      log("reply.refused", { noticeId: notice.noticeId, replyId: frame.replyId, reason: "already_continued" })
      return
    }

    const shortSessionId = notice.sessionId.slice(0, 8)
    await updateMessage({
      channel: notice.channel,
      ts: notice.ts,
      text: continuedNoticeText({
        status: notice.status,
        machine: notice.machine,
        shortSessionId,
        reply: pending?.text ?? "",
      }),
      blocks: continuedNoticeBlocks({
        status: notice.status,
        machine: notice.machine,
        cwd: notice.cwd,
        shortSessionId,
        reply: pending?.text ?? "",
        text: notice.text,
        truncated: notice.truncated,
      }),
    })
    log("reply.accepted", {
      instanceId: notice.instanceId,
      noticeId: notice.noticeId,
      replyId: frame.replyId,
      channel: notice.channel,
      messageTs: notice.ts,
      replyTs: pending?.replyTs,
    })
  }

  async function handleInteraction(interaction: SlackInteraction, ack: SlackAck): Promise<void> {
    if (interaction.userId !== options.allowedUserId) {
      await ack()
      log("slack.not_allowed", { user: interaction.userId, type: interaction.type }, "warn")
      return
    }

    if (interaction.type === "block_actions") {
      await ack()
      // A choice control inside the answer modal changed: the preview follows
      // the selection, and nothing about the answer is settled yet.
      if (interaction.actionId === CHOICE_ACTION_ID) {
        await handleChoicePreview(interaction)
        return
      }
      if (interaction.actionId !== ANSWER_ACTION_ID) return
      await withQuestionLock(interaction.value, async () => {
        const record = await store.getQuestion(interaction.value)
        if (!record) {
          log("ask.click.missing", { toolCallId: interaction.value, userId: interaction.userId }, "warn")
          const channel = interaction.channelId
          if (channel) {
            await postEphemeral({
              channel,
              user: interaction.userId,
              text: QUESTION_GONE_TEXT,
            })
          }
          return
        }
        if (record.state !== "pending") {
          log("ask.click.stale", { toolCallId: record.toolCallId, state: record.state })
          await postEphemeral({
            channel: record.channel,
            user: interaction.userId,
            text: record.state === "expired" ? SESSION_ENDED_TEXT : ALREADY_SETTLED_TEXT,
          })
          return
        }
        const live = (await store.getPresence(record.instanceId)) !== undefined && sockets.has(record.instanceId)
        if (!live) {
          log("ask.click.offline", { instanceId: record.instanceId, toolCallId: record.toolCallId }, "warn")
          await postEphemeral({
            channel: record.channel,
            user: interaction.userId,
            text: INSTANCE_OFFLINE_TEXT,
          })
          return
        }
        await callSlack("openModal", () => slackSurface.openModal({
          triggerId: interaction.triggerId,
          view: questionModal({ toolCallId: record.toolCallId, questions: record.questions }),
        }))
        log("ask.modal.open", {
          instanceId: record.instanceId,
          toolCallId: record.toolCallId,
          userId: interaction.userId,
        })
      })
      return
    }

    if (interaction.type === "view_closed") {
      await ack()
      log("ask.modal.closed", { toolCallId: interaction.privateMetadata, userId: interaction.userId })
      return
    }

    if (interaction.type === "view_submission" && interaction.callbackId === ANSWER_MODAL_CALLBACK_ID) {
      const submittedAt = now()
      const toolCallId = interaction.privateMetadata
      const record = await store.getQuestion(toolCallId)
      if (!record) {
        await ack()
        log("ask.submit.missing", { toolCallId, userId: interaction.userId }, "warn")
        return
      }
      if (record.state !== "pending") {
        await ack()
        log("ask.submit.stale", { toolCallId, state: record.state })
        await postEphemeral({
          channel: record.channel,
          user: interaction.userId,
          text: record.state === "expired" ? SESSION_ENDED_TEXT : ALREADY_SETTLED_TEXT,
        })
        return
      }

      const extracted = extractModalAnswers(record.questions, interaction.values)
      if (!extracted.ok) {
        await ack({ response_action: "errors", errors: extracted.errors })
        return
      }

      // Acknowledge immediately after form validation so Slack closes the modal
      // well inside its acknowledgement window regardless of plugin round-trip.
      await ack()

      const socket = sockets.get(record.instanceId)
      if (!socket || !(await store.getPresence(record.instanceId))) {
        log("ask.submit.offline", { instanceId: record.instanceId, toolCallId }, "warn")
        await postEphemeral({
          channel: record.channel,
          user: interaction.userId,
          text: "This pi session is not currently connected.",
        })
        return
      }

      const requestId = randomUUID()
      // Stored before it leaves: a restart between the submission and the
      // verdict must not turn the answers into `(unanswered)`.
      const submission: SubmissionRecord = {
        requestId,
        toolCallId,
        instanceId: record.instanceId,
        userId: interaction.userId,
        answers: extracted.answers,
        createdAt: now(),
      }
      await store.putSubmission(submission)

      const frame: AskAnswerFrame = {
        v: FRAME_VERSION,
        type: "ask.answer",
        instanceId: record.instanceId,
        toolCallId,
        requestId,
        answers: extracted.answers,
      }
      send(socket, frame)
      // How long the relay itself held the submission, so a slow answer can be
      // attributed: anything the user waited beyond this was Slack delivering
      // the event or pi consuming it, neither of which is visible here.
      log("ask.answer", {
        instanceId: record.instanceId,
        toolCallId,
        requestId,
        relayMs: now() - submittedAt,
      })
      return
    }

    await ack()
  }

  async function handleAskVerdict(frame: AskVerdictFrame): Promise<void> {
    log("ask.verdict", {
      instanceId: frame.instanceId,
      toolCallId: frame.toolCallId,
      requestId: frame.requestId,
      ok: frame.ok,
      ...(frame.code ? { code: frame.code } : {}),
    })

    const pending = await store.takeSubmission(frame.requestId)

    const record = await store.getQuestion(frame.toolCallId)
    if (!record) return

    const shortSessionId = record.sessionId.slice(0, 8)
    if (frame.ok) {
      const answers = pending?.answers ?? []
      await store.putQuestion({ ...record, state: "answered-slack", updatedAt: now() })
      await updateMessage({
        channel: record.channel,
        ts: record.ts,
        text: answeredQuestionText({
          machine: record.machine,
          shortSessionId,
          questions: record.questions,
          answers,
        }),
        blocks: answeredQuestionBlocks({
          machine: record.machine,
          cwd: record.cwd,
          shortSessionId,
          questions: record.questions,
          answers,
        }),
      })
      log("ask.edit", {
        instanceId: record.instanceId,
        toolCallId: record.toolCallId,
        channel: record.channel,
        messageTs: record.ts,
        state: "answered-slack",
      })
      return
    }

    const userId = pending?.userId ?? options.allowedUserId
    if (frame.code === "not_found") {
      if (record.state === "pending") {
        await store.putQuestion({ ...record, state: "answered-terminal", awaitingClosed: true, updatedAt: now() })
        await updateMessage({
          channel: record.channel,
          ts: record.ts,
          text: alreadyAnsweredText({
            machine: record.machine,
            shortSessionId,
            questions: record.questions,
          }),
          blocks: alreadyAnsweredBlocks({
            machine: record.machine,
            cwd: record.cwd,
            shortSessionId,
            questions: record.questions,
          }),
        })
        log("ask.edit", {
          instanceId: record.instanceId,
          toolCallId: record.toolCallId,
          channel: record.channel,
          messageTs: record.ts,
          state: "answered-terminal",
        })
      }
      await postEphemeral({
        channel: record.channel,
        user: userId,
        text: "This question was already answered. Nothing was changed.",
      })
      log("ask.ephemeral", { toolCallId: record.toolCallId, channel: record.channel, reason: "not_found" })
      return
    }

    await postEphemeral({
      channel: record.channel,
      user: userId,
      text: frame.reason ? `Answer was refused: ${frame.reason}` : "Answer was refused by pi.",
    })
    log("ask.ephemeral", { toolCallId: record.toolCallId, channel: record.channel, reason: frame.code ?? "refused" })
  }

  async function handleAskClosed(frame: AskClosedFrame): Promise<void> {
    log("ask.closed", {
      instanceId: frame.instanceId,
      toolCallId: frame.toolCallId,
      outcome: frame.outcome,
    })

    const record = await store.getQuestion(frame.toolCallId)
    if (!record) {
      log("ask.closed.skipped", { instanceId: frame.instanceId, toolCallId: frame.toolCallId, reason: "missing" })
      return
    }
    if (record.state !== "pending" && !record.awaitingClosed) {
      log("ask.closed.skipped", {
        instanceId: frame.instanceId,
        toolCallId: frame.toolCallId,
        reason: "already_settled",
        state: record.state,
      })
      return
    }

    const { awaitingClosed: _cleared, ...base } = record
    const shortSessionId = record.sessionId.slice(0, 8)
    if (frame.outcome === "cancelled") {
      await store.putQuestion({ ...base, state: "cancelled-terminal", updatedAt: now() })
      await updateMessage({
        channel: record.channel,
        ts: record.ts,
        text: terminalCancelledText({
          machine: record.machine,
          shortSessionId,
          questions: record.questions,
        }),
        blocks: terminalCancelledBlocks({
          machine: record.machine,
          cwd: record.cwd,
          shortSessionId,
          questions: record.questions,
        }),
      })
      log("ask.edit", {
        instanceId: record.instanceId,
        toolCallId: record.toolCallId,
        channel: record.channel,
        messageTs: record.ts,
        state: "cancelled-terminal",
      })
      return
    }

    if (frame.outcome === "unknown") {
      // A degraded close carries no answers, so it cannot be `answered-terminal`:
      // that state promises the answers are rendered into the message. The
      // message stays a status-only "Closed in the terminal" and the record
      // moves to `expired`, the spec's state for a question nothing accepts.
      await store.putQuestion({ ...base, state: "expired", updatedAt: now() })
      await updateMessage({
        channel: record.channel,
        ts: record.ts,
        text: terminalClosedText({
          machine: record.machine,
          shortSessionId,
          questions: record.questions,
        }),
        blocks: terminalClosedBlocks({
          machine: record.machine,
          cwd: record.cwd,
          shortSessionId,
          questions: record.questions,
        }),
      })
      log("ask.edit", {
        instanceId: record.instanceId,
        toolCallId: record.toolCallId,
        channel: record.channel,
        messageTs: record.ts,
        state: "expired",
        degraded: true,
      })
      return
    }

    await store.putQuestion({ ...base, state: "answered-terminal", updatedAt: now() })
    await updateMessage({
      channel: record.channel,
      ts: record.ts,
      text: terminalAnsweredText({
        machine: record.machine,
        shortSessionId,
        questions: record.questions,
        answers: frame.answers,
      }),
      blocks: terminalAnsweredBlocks({
        machine: record.machine,
        cwd: record.cwd,
        shortSessionId,
        questions: record.questions,
        answers: frame.answers,
      }),
    })
    log("ask.edit", {
      instanceId: record.instanceId,
      toolCallId: record.toolCallId,
      channel: record.channel,
      messageTs: record.ts,
      state: "answered-terminal",
    })
  }

  /**
   * The one way a pending message stops being answerable without an answer:
   * the instance's session is over, either because it said so (`session.end`)
   * or because it went silent past the heartbeat window. The message is edited
   * where it stands and the record moves to `expired`, so every later click or
   * submit is refused from the store rather than from a socket's existence.
   */
  async function expireInstanceQuestions(instanceId: string, reason: "session_end" | "stale"): Promise<void> {
    for (const record of await store.listQuestions()) {
      if (record.instanceId !== instanceId || record.state !== "pending") continue
      await withQuestionLock(record.toolCallId, async () => {
        // Re-read under the lock: an answer may have won while this swept.
        const current = await store.getQuestion(record.toolCallId)
        if (!current || current.state !== "pending") return
        await store.putQuestion({ ...current, state: "expired", updatedAt: now() })
        const shortSessionId = current.sessionId.slice(0, 8)
        await updateMessage({
          channel: current.channel,
          ts: current.ts,
          text: sessionEndedText({
            machine: current.machine,
            shortSessionId,
            questions: current.questions,
          }),
          blocks: sessionEndedBlocks({
            machine: current.machine,
            cwd: current.cwd,
            shortSessionId,
            questions: current.questions,
          }),
        })
        log("ask.expire", {
          instanceId: current.instanceId,
          toolCallId: current.toolCallId,
          channel: current.channel,
          // Not `ts`: the logger owns that field for the line's own timestamp.
          messageTs: current.ts,
          state: "expired",
          reason,
        })
      })
    }
  }

  async function handleSessionEnd(frame: SessionEndFrame): Promise<void> {
    log("session.end", { instanceId: frame.instanceId, sessionId: frame.sessionId, reason: frame.reason })
    await expireInstanceQuestions(frame.instanceId, "session_end")
    // The presence record is what makes an instance live, so the session that
    // ended must not keep looking alive for the rest of the heartbeat window.
    await store.removePresence(frame.instanceId)
  }

  const startedAt = now()

  /**
   * The probe an operator's platform watches. It answers without Slack: a Slack
   * outage is not this process being dead, and the platform would restart it
   * forever for a fault it cannot fix. A Valkey that does not answer is a
   * degraded relay, because every decision lives there.
   */
  async function healthResponse(): Promise<Response> {
    // A store that hangs must not hang the probe: the platform reads a timeout
    // as a dead process and restarts a relay that is only waiting on Valkey.
    const valkey = await Promise.race([
      store.ping().then(
        () => "ok" as const,
        () => "down" as const,
      ),
      new Promise<"down">((resolve) => {
        const timer = setTimeout(() => resolve("down"), HEALTH_PING_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
    const body = {
      status: valkey === "ok" ? "ok" : "degraded",
      version: SERVER_VERSION,
      valkey,
      uptimeSeconds: Math.round((now() - startedAt) / 1000),
      instances: sockets.size,
    }
    return new Response(JSON.stringify(body), {
      status: valkey === "ok" ? 200 : 503,
      headers: { "content-type": "application/json" },
    })
  }

  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch(request, bunServer) {
      const path = new URL(request.url).pathname
      if (path === "/healthz") return healthResponse()
      if (path !== "/ext") {
        return new Response("Not found", { status: 404 })
      }
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 })
      }
      const upgraded = bunServer.upgrade(request, { data: { instanceId: null, authed: false } })
      return upgraded ? undefined : new Response("Upgrade failed", { status: 400 })
    },
    websocket: {
      maxPayloadLength: 4 * 1024 * 1024,
      message(socket, raw) {
        const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
        const frame = decodePluginFrame(text)
        if (!frame) {
          log("frame.rejected", { instanceId: socket.data.instanceId }, "warn")
          socket.close(CLOSE_PROTOCOL, "unknown frame")
          return
        }
        options.onFrame?.("in", frame)

        if (!socket.data.authed && frame.type !== "hello") {
          log("frame.rejected", { reason: "hello required before any other frame", type: frame.type }, "warn")
          socket.close(CLOSE_UNAUTHORIZED, "hello required")
          return
        }

        void route(socket, frame).catch((error: unknown) => {
          log("frame.failed", { type: frame.type, error: message(error) }, "error")
        })
      },
      close(socket) {
        if (socket.data.instanceId && sockets.get(socket.data.instanceId) === socket) {
          sockets.delete(socket.data.instanceId)
          log("disconnect", { instanceId: socket.data.instanceId })
        }
      },
    },
  })

  async function route(socket: ServerWebSocket<SocketData>, frame: PluginFrame): Promise<void> {
    switch (frame.type) {
      case "hello":
        await handleHello(socket, frame)
        return
      case "session":
        await handleSession(socket, frame)
        return
      case "ask.open":
        await withQuestionLock(frame.toolCallId, () => handleAskOpen(frame))
        return
      case "ask.verdict":
        await withQuestionLock(frame.toolCallId, () => handleAskVerdict(frame))
        return
      case "ask.closed":
        await withQuestionLock(frame.toolCallId, () => handleAskClosed(frame))
        return
      case "settled":
        await handleSettled(frame)
        return
      case "session.end":
        await handleSessionEnd(frame)
        return
      case "reply.ack":
        await handleReplyAck(frame)
        return
      case "pong":
        if (socket.data.instanceId) await store.touchPresence(socket.data.instanceId, now())
        return
    }
  }

  const heartbeat = setInterval(() => {
    const ping: PingFrame = { v: FRAME_VERSION, type: "ping", at: now() }
    for (const socket of sockets.values()) send(socket, ping)
  }, options.heartbeatMs ?? HEARTBEAT_MS)
  heartbeat.unref?.()

  // A socket that is open but silent is gone: bounding the presence record here
  // means a half-open connection cannot keep an instance looking live.
  const period = options.heartbeatMs ?? HEARTBEAT_MS
  const staleAfter = options.staleAfterMs ?? Math.max(HEARTBEAT_GRACE_MS, period * 3)
  const sweep = setInterval(() => {
    void sweepStale(now() - staleAfter).catch(() => undefined)
  }, options.sweepMs ?? period)
  sweep.unref?.()

  /**
   * Iterates the store, not the sockets: a plugin that closed its socket leaves
   * a presence record behind, and a record nobody refreshed is the definition
   * of gone.
   */
  async function sweepStale(staleBefore: number): Promise<void> {
    for (const presence of await store.listPresence()) {
      if (presence.heartbeatAt >= staleBefore) continue
      log("presence.stale", { instanceId: presence.instanceId, heartbeatAt: presence.heartbeatAt }, "warn")
      const socket = sockets.get(presence.instanceId)
      socket?.close(4408, "stale")
      sockets.delete(presence.instanceId)
      // A silent instance is ended by the same rule as one that said goodbye:
      // its pending messages stop being answerable before its record disappears.
      await expireInstanceQuestions(presence.instanceId, "stale")
      await store.removePresence(presence.instanceId)
    }
  }

  const url = `ws://${options.hostname ?? "127.0.0.1"}:${server.port}/ext`

  return {
    url,
    async ready() {
      log("relay.listening", { port: server.port })
    },
    dropConnections() {
      for (const socket of [...sockets.values()]) socket.close(1006, "dropped")
    },
    handleInteraction,
    handleMessageEvent,
    async close() {
      clearInterval(heartbeat)
      clearInterval(sweep)
      for (const socket of sockets.values()) socket.close(1001, "relay closing")
      sockets.clear()
      await server.stop(true)
    },
  }
}

/** A relay built without a logger still runs: retries are logged nowhere, not crashed. */
const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  scrub: (value) => value,
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type { Presence }
