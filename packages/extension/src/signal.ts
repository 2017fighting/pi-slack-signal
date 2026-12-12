import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import {
  CLOSE_PROTOCOL,
  CLOSE_UNAUTHORIZED,
  FRAME_VERSION,
  decodeRelayFrame,
  type AskClosedAnswer,
  type AskClosedFrame,
  type AskOpenFrame,
  type AskQuestion,
  type AskVerdictCode,
  type AskVerdictFrame,
  type HelloFrame,
  type PluginFrame,
  type PongFrame,
  type ReplyAckCode,
  type ReplyAckFrame,
  type ReplyFrame,
  type RevokedReason,
  type SettledFrame,
  type SessionEndFrame,
  type SessionFrame,
} from "@pi-slack-signal/protocol"
import { REDACTED, type Logger } from "@pi-slack-signal/core"
import {
  delayMs,
  extensionLogger,
  isEnabled,
  machineName,
  noticeChars,
  readConfig,
  socketUrl,
  stateFile,
  writeState,
  type Environment,
} from "./config.ts"

const ASK_USER_PROMPT_EVENT = "rpiv:ask-user:prompt"
const ASK_USER_BLOCKED_EVENT = "rpiv:ask-user:blocked"
const ASK_USER_ANSWER_EVENT = "rpiv:ask-user:answer"
const ASK_USER_ANSWER_RESULT_EVENT = "rpiv:ask-user:answer-result"
const VERDICT_CODES = new Set<AskVerdictCode>(["not_found", "invalid_payload", "invalid_answer", "unsupported_host"])

/** Bounded wait for `tool_result` after `blocked: false` before degrading to a status-only edit. */
export const DEFAULT_RESULT_WAIT_MS = 2_000

/** What `/signal:status` names, so a report can be matched to a build. */
export const EXTENSION_VERSION = "0.1.0"

/** One questionnaire waiting for its delay timer or already mirrored to the relay. */
interface PendingAsk {
  toolCallId: string
  questions: AskQuestion[]
  openedAt: number
  posted: boolean
  /** The questions as sent, previews included, so a re-announce repeats them verbatim. */
  sent: AskQuestion[] | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  resultTimer: ReturnType<typeof setTimeout> | undefined
}

/**
 * Previews, joined from pi's `tool_call` input by `(toolCallId, questionIndex,
 * optionIndex)`. The plugin's prompt event deliberately omits preview bodies
 * and says only `hasPreview`, so this cache is where the message gets its
 * content: a miss leaves the option marked, never broken.
 */
type PreviewCache = Map<string, Map<string, string>>

function previewKey(questionIndex: number, optionIndex: number): string {
  return `${questionIndex}:${optionIndex}`
}

function rememberPreviews(cache: PreviewCache, toolCallId: string, input: unknown): void {
  if (!input || typeof input !== "object") return
  const questions = (input as { questions?: unknown }).questions
  if (!Array.isArray(questions)) return

  const byOption: Map<string, string> = new Map()
  questions.forEach((question, questionIndex) => {
    const options = (question as { options?: unknown } | null)?.options
    if (!Array.isArray(options)) return
    options.forEach((option, optionIndex) => {
      const preview = (option as { preview?: unknown } | null)?.preview
      if (typeof preview === "string" && preview.length > 0) {
        byOption.set(previewKey(questionIndex, optionIndex), preview)
      }
    })
  })

  if (byOption.size > 0) cache.set(toolCallId, byOption)
}

/** The questionnaire as it will be sent, with whatever previews the tool call gave us. */
function withPreviews(questions: AskQuestion[], toolCallId: string, cache: PreviewCache): AskQuestion[] {
  const byOption = cache.get(toolCallId)
  if (!byOption) return questions
  return questions.map((q) => ({
    ...q,
    options: q.options.map((opt) => {
      const preview = byOption.get(previewKey(q.index, opt.index))
      return preview === undefined ? opt : { ...opt, preview }
    }),
  }))
}

/** The facts a socket reports, captured once per session. */
interface SessionFacts {
  cwd: string
  name: string | null
}

/** The one notice this ticket posts: the run's last assistant text, verbatim. */
export interface SettledNotice {
  status: "completed" | "aborted"
  text: string
}

export interface SignalOptions {
  env?: Environment
  logFile?: string
  /** A dial the host can turn off in a test, or a session that never mirrors. */
  enabled?: boolean
  now?: () => number
  /** How long to wait for `tool_result` after `blocked: false` before a status-only edit. */
  resultWaitMs?: number
}

export interface SignalController {
  readonly instanceId: string
  readonly sessionId: string
  readonly connected: boolean
  /** What `/signal:status` prints: the bridge's state in one operator-readable block. */
  status(): string
  /**
   * End this session. `session.end` goes out while the socket is still open,
   * so the relay can expire this instance's pending messages before the
   * presence record disappears; then the socket closes and no reconnect is
   * scheduled. `reason` is pi's own shutdown reason.
   */
  stop(reason?: string): void
}

/**
 * What the extension is: the thinnest complete path through the bridge. A `tui`
 * session dials out on start, keeps its presence fresh, and posts one notice
 * when a run settles. Nothing here listens, and nothing here holds a Slack
 * credential.
 */
export function createSignal(pi: ExtensionAPI, options: SignalOptions = {}): SignalController {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const resultWaitMs = options.resultWaitMs ?? DEFAULT_RESULT_WAIT_MS
  const configState = readConfig(env)
  const logPath = options.logFile ?? defaultLogFile(env)
  const logger = extensionLogger(logPath, configState.kind === "configured" ? configState.config.token : undefined)
  /** The configured default a session starts from; `/signal:on`/`off` override it for this session only. */
  const configuredEnabled = (options.enabled ?? true) && isEnabled(env)
  let enabled = configuredEnabled
  const machine = machineName(env)
  /** The last frame the relay acknowledged, so `/signal:status` can say how far the bridge got. */
  let lastAck: string | undefined
  /** Why the relay refused this session for good, if it did. */
  let revoked: RevokedReason | undefined
  /** Why the bridge is not mirroring, at the moment a status report is asked for. */
  let offReason: string | undefined

  let instanceId = ""
  let sessionId = ""
  let socket: WebSocket | undefined
  let closed = false
  let connected = false
  /** The session's own facts, captured once: a reconnect reuses them. */
  let current: SessionFacts | undefined
  const pendingAsks = new Map<string, PendingAsk>()
  const previews: PreviewCache = new Map()
  const inFlightRequests = new Map<string, string>()
  /** The notices this session posted, so a reply can be matched to one. */
  const notices = new Set<string>()
  /** Whether a run is in progress: a reply is accepted only while it is not. */
  let running = false
  const unsubscribers: Array<() => void> = []

  const clearPendingTimers = (): void => {
    for (const ask of pendingAsks.values()) {
      if (ask.timer) clearTimeout(ask.timer)
      if (ask.resultTimer) clearTimeout(ask.resultTimer)
      ask.timer = undefined
      ask.resultTimer = undefined
    }
    pendingAsks.clear()
    inFlightRequests.clear()
    previews.clear()
  }

  /**
   * The report `/signal:status` prints, and the one place its shape is decided.
   * It answers without a socket, a relay or a Slack call, because the moment an
   * operator needs it is the moment the bridge is not working.
   */
  const statusReport = (): string => {
    const lines = [`pi-slack-signal ${EXTENSION_VERSION}`]
    if (configState.kind === "unconfigured") {
      lines.push(`configured: no (unconfigured: ${configState.reason})`)
    } else {
      lines.push(`configured: yes (from ${configState.source})`)
      lines.push(`config file: ${configState.file}`)
      lines.push(`relay: ${redactUrl(socketUrl(configState.config.url))} (token ${REDACTED})`)
    }
    lines.push(`machine: ${machine}`)
    lines.push(`instance: ${instanceId || "(no session yet)"}`)
    lines.push(`session: ${sessionId || "(no session yet)"}`)
    const state = revoked
      ? `revoked (${revoked}): mirroring is off for this session`
      : configState.kind === "unconfigured"
        ? "not configured"
        : !enabled
          ? `off (${offReason ?? "disabled"}); /signal:on restores it for this session`
          : connected
            ? "connected"
            : "stale (not connected)"
    lines.push(`state: ${state}`)
    lines.push(`last frame acknowledged: ${lastAck ?? "(none)"}`)
    return lines.join("\n")
  }

  const showStatus = (ctx: ExtensionCommandContext): void => {
    ctx.ui.notify(statusReport(), "info")
  }

  const controller: SignalController = {
    get instanceId() {
      return instanceId
    },
    get sessionId() {
      return sessionId
    },
    get connected() {
      return connected
    },
    status: () => statusReport(),
    stop(reason = "shutdown") {
      if (closed) return
      closed = true
      // Best effort and before `closed` blocks anything: the relay learns the
      // session is over from this frame rather than from a socket close, which
      // a crash would give it too, with no way to tell the two apart.
      if (connected && instanceId) {
        send({
          v: FRAME_VERSION,
          type: "session.end",
          instanceId,
          sessionId,
          reason,
          endedAt: now(),
        } satisfies SessionEndFrame)
      }
      clearPendingTimers()
      notices.clear()
      for (const unsub of unsubscribers) unsub()
      unsubscribers.length = 0
      socket?.close(1000, "session ended")
      socket = undefined
      connected = false
      logger.info("session.end", { instanceId, sessionId, reason })
    },
  }

  // The operator surface is registered before any configuration is consulted:
  // `/signal:status` is what an operator runs when nothing works, and an
  // installed-but-unconfigured package still has to be able to say why.
  pi.registerCommand("signal:status", {
    description: "Report whether PiSlackSignal is configured, connected and what it last heard",
    handler: async (_args, ctx) => showStatus(ctx),
  })
  pi.registerCommand("signal:off", {
    description: "Stop mirroring to Slack for this session only",
    handler: async (_args, ctx) => {
      enabled = false
      offReason = "off for this session (/signal:off)"
      if (connected && instanceId) {
        // The relay learns from this frame that nothing of this instance is
        // answerable any more, rather than waiting out the heartbeat window.
        send({ v: FRAME_VERSION, type: "session.end", instanceId, sessionId, reason: "signal:off", endedAt: now() })
      }
      clearPendingTimers()
      notices.clear()
      socket?.close(1000, "signal:off")
      socket = undefined
      connected = false
      if (configState.kind === "configured") {
        writeBridgeState(logger, env, { configured: true, reason: offReason, instanceId, sessionId })
      }
      logger.info("signal.off", { instanceId, sessionId, reason: offReason })
      ctx.ui.notify("PiSlackSignal: mirroring off for this session. /signal:on restores it.", "info")
    },
  })
  pi.registerCommand("signal:on", {
    description: "Restore mirroring to Slack for this session",
    handler: async (_args, ctx) => {
      if (configState.kind === "unconfigured") {
        ctx.ui.notify(`PiSlackSignal: not configured. ${configState.reason}`, "warning")
        return
      }
      if (revoked) {
        ctx.ui.notify(
          `PiSlackSignal: the relay revoked this token (${revoked}). Fix PISIG_TOKEN and start a new session.`,
          "warning",
        )
        return
      }
      enabled = true
      offReason = undefined
      logger.info("signal.on", { instanceId, sessionId })
      ctx.ui.notify("PiSlackSignal: mirroring on for this session.", "info")
      connect(current ?? undefined)
    },
  })

  if (configState.kind === "unconfigured") {
    // Silent by design: no connection, no frame, no Slack call. The reason is
    // still written down, because `/signal:status` has to say why.
    writeBridgeState(logger, env, { configured: false, reason: configState.reason })
    logger.info("signal.disabled", { reason: configState.reason })
    return controller
  }

  if (!configuredEnabled) {
    offReason = "PISIG_ENABLED=false"
    writeBridgeState(logger, env, { configured: false, reason: "PISIG_ENABLED=false" })
  }

  const config = configState.config
  const url = socketUrl(config.url)

  /**
   * One frame on the live socket, or nothing. Declared as a function so the
   * command handlers above can send without depending on where this file
   * finishes initialising.
   */
  function send(frame: PluginFrame): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify({ ...frame, v: FRAME_VERSION }))
  }

  /**
   * One thread reply, forwarded by the relay. The plugin is the gate, because it
   * is the only side that knows whether this session is still sitting on this
   * notice: it answers with `reply.ack` and the relay edits the message from it.
   */
  const handleReply = (frame: ReplyFrame): void => {
    const refuse = (code: ReplyAckCode, reason: string): void => {
      send({
        v: FRAME_VERSION,
        type: "reply.ack",
        instanceId,
        noticeId: frame.noticeId,
        replyId: frame.replyId,
        ok: false,
        code,
        reason,
      } satisfies ReplyAckFrame)
      logger.info("reply.refused", {
        instanceId,
        sessionId,
        noticeId: frame.noticeId,
        replyId: frame.replyId,
        code,
        reason,
      })
    }

    if (closed || frame.instanceId !== instanceId || !notices.has(frame.noticeId)) {
      refuse("not_found", "no such notice in this session")
      return
    }
    if (running) {
      refuse("expired", "the run has started again")
      return
    }

    // Consume first, so a second reply loses even if it arrives mid-injection.
    notices.delete(frame.noticeId)
    send({
      v: FRAME_VERSION,
      type: "reply.ack",
      instanceId,
      noticeId: frame.noticeId,
      replyId: frame.replyId,
      ok: true,
    } satisfies ReplyAckFrame)
    logger.info("reply.accepted", {
      instanceId,
      sessionId,
      noticeId: frame.noticeId,
      replyId: frame.replyId,
      chars: frame.text.length,
    })

    // A reply is a user message, exactly as if it had been typed. Prompt
    // templates are off, so nothing in Slack text can run as a command.
    pi.sendUserMessage(frame.text, { expandPromptTemplates: false })
  }

  const reopenOpenAsks = (): void => {
    if (closed || !current) return
    for (const entry of pendingAsks.values()) {
      // Only a questionnaire the relay has already seen is re-announced: one
      // still inside its delay has no message to restore.
      if (!entry.posted || !entry.sent) continue
      const frame: AskOpenFrame = {
        v: FRAME_VERSION,
        type: "ask.open",
        instanceId,
        sessionId,
        machine,
        cwd: current.cwd,
        toolCallId: entry.toolCallId,
        questions: entry.sent,
        openedAt: entry.openedAt,
      }
      send(frame)
      logger.info("ask.reopen", { instanceId, sessionId, toolCallId: entry.toolCallId })
    }
  }

  const connect = (facts: SessionFacts | undefined): void => {
    if (closed || socket || !facts) return
    // The switch can be off before the first dial: `/signal:off` on a session
    // that never connected must not leave a socket behind.
    if (!enabled || revoked) return
    const { cwd } = facts

    const hello: HelloFrame = {
      v: FRAME_VERSION,
      type: "hello",
      token: config.token,
      instanceId,
      machine,
      sessionId,
      cwd,
    }

    logger.info("connect.start", { instanceId, sessionId, machine, cwd, url: redactUrl(url) })

    // The token rides in the first frame, never in the URL, so no proxy log and
    // no exception message can carry it.
    socket = new WebSocket(url)

    socket.addEventListener("open", () => {
      send(hello)
    })

    socket.addEventListener("message", (event) => {
      const frame = decodeRelayFrame(typeof event.data === "string" ? event.data : "")
      if (!frame) return
      lastAck = frame.type
      if (frame.type === "hello.ok") {
        connected = true
        const session: SessionFrame = {
          v: FRAME_VERSION,
          type: "session",
          instanceId,
          sessionId,
          machine,
          cwd,
          name: facts.name,
        }
        send(session)
        logger.info("connect.ok", { instanceId, sessionId, machine, heartbeatMs: frame.heartbeatMs })
        writeBridgeState(logger, env, {
          configured: true,
          instanceId,
          sessionId,
          connectedAt: new Date(now()).toISOString(),
        })
        // A dropped connection can outlive a question: every questionnaire the
        // relay has already posted is announced again under the same tool call,
        // so it reuses its message instead of posting a second one.
        reopenOpenAsks()
        return
      }
      if (frame.type === "ping") {
        const pong: PongFrame = { v: FRAME_VERSION, type: "pong", at: now() }
        send(pong)
        return
      }
      if (frame.type === "reply") {
        handleReply(frame)
        return
      }
      if (frame.type === "revoked") {
        // The relay will not accept this token again, so this session stops
        // mirroring for good: no reconnect, no post, and `/signal:status` says
        // what happened and which token to replace.
        revoked = frame.reason
        connected = false
        enabled = false
        offReason = `revoked (${frame.reason})`
        logger.warn("connection.revoked", { instanceId, sessionId, reason: frame.reason })
        if (configState.kind === "configured") {
          writeBridgeState(logger, env, { configured: false, reason: offReason, instanceId, sessionId })
        }
        socket?.close(1000, "revoked")
        socket = undefined
        return
      }
      if (frame.type === "ask.answer") {
        inFlightRequests.set(frame.requestId, frame.toolCallId)
        logger.info("ask.answer", {
          instanceId,
          sessionId,
          toolCallId: frame.toolCallId,
          requestId: frame.requestId,
        })
        pi.events.emit(ASK_USER_ANSWER_EVENT, {
          toolCallId: frame.toolCallId,
          requestId: frame.requestId,
          answers: frame.answers,
          ...(frame.globalNote !== undefined ? { globalNote: frame.globalNote } : {}),
        })
      }
    })

    socket.addEventListener("error", () => {
      logger.warn("connect.error", { instanceId, sessionId })
    })

    socket.addEventListener("close", (event) => {
      connected = false
      logger.info("connect.closed", { instanceId, sessionId, code: event.code })
      socket = undefined
      if (event.code === CLOSE_UNAUTHORIZED || event.code === CLOSE_PROTOCOL) {
        // The relay refused this session for a reason retrying cannot fix: a
        // token it does not accept, or a frame shape it does not speak.
        // Reconnecting once a second forever would only hide the fault.
        if (!revoked) revoked = "unauthorized"
        enabled = false
        offReason = `revoked (${revoked})`
        if (configState.kind === "configured") {
          writeBridgeState(logger, env, { configured: false, reason: offReason, instanceId, sessionId })
        }
        logger.warn("connection.refused", { instanceId, sessionId, code: event.code, reason: revoked })
        return
      }
      if (!closed && enabled && !revoked) scheduleReconnect(facts)
    })
  }

  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleReconnect = (facts: SessionFacts): void => {
    if (closed || reconnectTimer || !enabled || revoked) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!closed) connect(facts)
    }, 1_000)
    reconnectTimer.unref?.()
  }

  pi.on("session_start", (_event, ctx) => {
    // Questions and notices are only mirrored from tui: rpc, print and json
    // hosts cannot accept an external answer, so they stay silent.
    if (ctx.mode !== "tui") {
      logger.info("signal.skipped", { mode: ctx.mode, reason: "not a tui session" })
      return
    }
    // The identity belongs to the session, not to the socket: a new session
    // gets a new instance, and a reconnect reuses this one.
    if (!current) {
      instanceId = `${machine}:${randomUUID()}`
      sessionId = ctx.sessionManager.getSessionId()
      current = { cwd: ctx.cwd, name: pi.getSessionName?.() ?? null }
    }
    if (!enabled) {
      logger.info("signal.off", { instanceId, sessionId, reason: offReason ?? "disabled" })
      return
    }
    connect(current)
  })

  // A run is in progress, so no notice is a continuation trigger until it settles.
  pi.on("agent_start", () => {
    running = true
  })

  pi.on("session_shutdown", (event) => {
    const shutdown = event as { reason?: string }
    controller.stop(shutdown.reason ?? "shutdown")
  })

  pi.on("agent_settled", async (event, ctx) => {
    running = false
    if (ctx.mode !== "tui" || !enabled || !connected || !current) return
    const notice = settledNotice(ctx, event.aborted)
    const frame: SettledFrame = {
      v: FRAME_VERSION,
      type: "settled",
      instanceId,
      noticeId: randomUUID(),
      sessionId,
      machine,
      cwd: current.cwd,
      status: notice.status,
      // Cut here, where PISIG_NOTICE_CHARS is configured, and say that it was
      // cut: the message builder renders the marker without re-deriving it.
      ...cut(notice.text, noticeChars(env)),
      settledAt: now(),
    }
    send(frame)
    notices.add(frame.noticeId)
    logger.info("settled", { instanceId, sessionId, status: notice.status, noticeId: frame.noticeId })
  })

  // The full tool input, previews included, arrives before the prompt event and
  // is the only carrier of a preview body.
  pi.on("tool_call", (event) => {
    const call = event as { toolName?: string; toolCallId?: string; input?: unknown }
    if (call.toolName !== "ask_user_question" || typeof call.toolCallId !== "string") return
    rememberPreviews(previews, call.toolCallId, call.input)
  })

  unsubscribers.push(
    pi.events.on(ASK_USER_PROMPT_EVENT, (data: unknown) => {
      if (closed || !current) return
      const parsed = readPromptPayload(data)
      if (!parsed) return
      if (pendingAsks.has(parsed.toolCallId)) return

      const delay = delayMs(env)
      const entry: PendingAsk = {
        toolCallId: parsed.toolCallId,
        questions: parsed.questions,
        openedAt: now(),
        posted: false,
        sent: undefined,
        timer: undefined,
        resultTimer: undefined,
      }
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        if (closed || !pendingAsks.has(parsed.toolCallId)) return
        if (!enabled || !connected || !current) return
        entry.posted = true
        entry.sent = withPreviews(entry.questions, entry.toolCallId, previews)
        const frame: AskOpenFrame = {
          v: FRAME_VERSION,
          type: "ask.open",
          instanceId,
          sessionId,
          machine,
          cwd: current.cwd,
          toolCallId: entry.toolCallId,
          questions: entry.sent,
          openedAt: entry.openedAt,
        }
        send(frame)
        previews.delete(entry.toolCallId)
        logger.info("ask.open", {
          instanceId,
          sessionId,
          toolCallId: entry.toolCallId,
          delayMs: delay,
          // Counted on what was sent, where the joined bodies live: the prompt
          // event's questions say only `hasPreview`, so counting those always
          // reads zero and says nothing about whether a preview travelled.
          previews: entry.sent!.reduce(
            (count, q) => count + q.options.filter((opt) => opt.preview !== undefined).length,
            0,
          ),
        })
      }, delay)
      entry.timer.unref?.()
      pendingAsks.set(parsed.toolCallId, entry)
    }),
  )

  unsubscribers.push(
    pi.events.on(ASK_USER_BLOCKED_EVENT, (data: unknown) => {
      if (!data || typeof data !== "object") return
      const payload = data as { active?: unknown; toolCallId?: unknown }
      if (payload.active !== false || typeof payload.toolCallId !== "string") return
      // A questionnaire that closed without ever being mirrored takes its
      // cached previews with it: nothing will read them again.
      previews.delete(payload.toolCallId)
      const entry = pendingAsks.get(payload.toolCallId)
      if (!entry) return
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = undefined
        pendingAsks.delete(payload.toolCallId)
        logger.info("ask.cancelled", {
          instanceId,
          sessionId,
          toolCallId: payload.toolCallId,
          reason: "closed_before_delay",
        })
        return
      }
      // Once mirrored to Slack, wait for `tool_result` so the edit carries the
      // answers; if `tool_result` never arrives, degrade within a bounded wait.
      if (!entry.posted || entry.resultTimer) return
      const toolCallId = payload.toolCallId
      entry.resultTimer = setTimeout(() => {
        entry.resultTimer = undefined
        if (closed || !pendingAsks.has(toolCallId)) return
        pendingAsks.delete(toolCallId)
        const frame: AskClosedFrame = {
          v: FRAME_VERSION,
          type: "ask.closed",
          instanceId,
          toolCallId,
          outcome: "unknown",
          closedAt: now(),
        }
        send(frame)
        logger.warn("ask.closed", {
          instanceId,
          sessionId,
          toolCallId,
          outcome: frame.outcome,
          reason: "result_timeout",
        })
      }, resultWaitMs)
      entry.resultTimer.unref?.()
    }),
  )

  pi.on("tool_result", (event) => {
    const entry = pendingAsks.get(event.toolCallId)
    if (!entry) return
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
      pendingAsks.delete(event.toolCallId)
      logger.info("ask.cancelled", {
        instanceId,
        sessionId,
        toolCallId: event.toolCallId,
        reason: "closed_before_delay",
      })
      return
    }
    if (entry.resultTimer) {
      clearTimeout(entry.resultTimer)
      entry.resultTimer = undefined
    }
    if (!entry.posted) {
      pendingAsks.delete(event.toolCallId)
      return
    }
    pendingAsks.delete(event.toolCallId)
    const closedResult = readClosedResult(event.details)
    const frame: AskClosedFrame = {
      v: FRAME_VERSION,
      type: "ask.closed",
      instanceId,
      toolCallId: event.toolCallId,
      outcome: closedResult.outcome,
      ...(closedResult.answers ? { answers: closedResult.answers } : {}),
      closedAt: now(),
    }
    send(frame)
    logger.info("ask.closed", { instanceId, sessionId, toolCallId: event.toolCallId, outcome: frame.outcome })
  })

  unsubscribers.push(
    pi.events.on(ASK_USER_ANSWER_RESULT_EVENT, (data: unknown) => {
      if (!data || typeof data !== "object") return
      const payload = data as {
        ok?: unknown
        code?: unknown
        reason?: unknown
        requestId?: unknown
        toolCallId?: unknown
      }
      if (typeof payload.requestId !== "string") return
      const expectedToolCallId = inFlightRequests.get(payload.requestId)
      if (!expectedToolCallId) return
      inFlightRequests.delete(payload.requestId)

      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : expectedToolCallId
      const code =
        typeof payload.code === "string" && VERDICT_CODES.has(payload.code as AskVerdictCode)
          ? (payload.code as AskVerdictCode)
          : undefined
      const verdict: AskVerdictFrame = {
        v: FRAME_VERSION,
        type: "ask.verdict",
        instanceId,
        toolCallId,
        requestId: payload.requestId,
        ok: payload.ok === true,
        ...(code ? { code } : {}),
        ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
      }
      if (verdict.ok) {
        const entry = pendingAsks.get(toolCallId)
        if (entry?.timer) clearTimeout(entry.timer)
        if (entry?.resultTimer) clearTimeout(entry.resultTimer)
        pendingAsks.delete(toolCallId)
      }
      send(verdict)
      logger.info("ask.verdict", {
        instanceId,
        sessionId,
        toolCallId,
        requestId: payload.requestId,
        ok: verdict.ok,
        ...(code ? { code } : {}),
      })
    }),
  )

  return controller
}

function readClosedResult(details: unknown): { outcome: AskClosedFrame["outcome"]; answers?: AskClosedAnswer[] } {
  if (!details || typeof details !== "object") return { outcome: "unknown" }
  const record = details as { cancelled?: unknown; answers?: unknown }
  if (record.cancelled === true) return { outcome: "cancelled" }
  if (!Array.isArray(record.answers)) return { outcome: "unknown" }
  const out: AskClosedAnswer[] = []
  for (const raw of record.answers) {
    if (!raw || typeof raw !== "object") continue
    const item = raw as { questionIndex?: unknown; selected?: unknown; answer?: unknown; notes?: unknown }
    if (typeof item.questionIndex !== "number" || !Number.isInteger(item.questionIndex) || item.questionIndex < 0) {
      continue
    }
    const selected =
      Array.isArray(item.selected) && item.selected.every((s): s is string => typeof s === "string")
        ? item.selected
        : undefined
    const answer = typeof item.answer === "string" || item.answer === null ? item.answer : undefined
    const notes = typeof item.notes === "string" ? item.notes : undefined
    out.push({
      questionIndex: item.questionIndex,
      ...(selected !== undefined ? { selected } : {}),
      ...(answer !== undefined ? { answer } : {}),
      ...(notes !== undefined ? { notes } : {}),
    })
  }
  return { outcome: "answered", answers: out }
}

function readPromptPayload(data: unknown): { toolCallId: string; questions: AskQuestion[] } | undefined {
  if (!data || typeof data !== "object") return undefined
  const record = data as { toolCallId?: unknown; questions?: unknown }
  if (typeof record.toolCallId !== "string" || !Array.isArray(record.questions) || record.questions.length === 0) {
    return undefined
  }
  const questions: AskQuestion[] = []
  for (let qIndex = 0; qIndex < record.questions.length; qIndex += 1) {
    const raw = record.questions[qIndex] as Record<string, unknown> | null
    if (!raw || typeof raw !== "object") return undefined
    if (typeof raw.question !== "string" || typeof raw.header !== "string") return undefined
    if (!Array.isArray(raw.options) || raw.options.length === 0) return undefined
    const options = []
    for (let oIndex = 0; oIndex < raw.options.length; oIndex += 1) {
      const opt = raw.options[oIndex] as Record<string, unknown> | null
      if (!opt || typeof opt !== "object") return undefined
      if (typeof opt.label !== "string" || typeof opt.description !== "string") return undefined
      options.push({
        index: oIndex,
        label: opt.label,
        description: opt.description,
        hasPreview: Boolean(opt.hasPreview),
      })
    }
    questions.push({
      index: qIndex,
      question: raw.question,
      header: raw.header,
      multiSelect: Boolean(raw.multiSelect),
      options,
    })
  }
  return { toolCallId: record.toolCallId, questions }
}

/** The run's last assistant text, straight from the session's own branch. */
export function settledNotice(ctx: ExtensionContext, aborted: boolean): SettledNotice {
  return { status: aborted ? "aborted" : "completed", text: lastAssistantText(ctx) }
}

export function lastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch()
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index] as { type?: string; message?: { role?: string; content?: unknown } }
    if (entry?.type !== "message") continue
    if (entry.message?.role !== "assistant") continue
    return textOf(entry.message.content)
  }
  return ""
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text
      if (typeof text === "string") parts.push(text)
    }
  }
  return parts.join("\n")
}

/**
 * The cap is on characters, but a cut through a word reads as a typo. Step back
 * to the last boundary unless that would throw the answer away: one unbroken
 * token longer than the cap is still better cut than dropped.
 */
export function cut(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  const slice = text.slice(0, limit)
  const boundary = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("\n"), slice.lastIndexOf("\t"))
  return { text: boundary > 0 ? slice.slice(0, boundary) : slice, truncated: true }
}

function writeBridgeState(
  logger: Logger,
  env: Environment,
  state: Omit<Parameters<typeof writeState>[0], "updatedAt">,
): void {
  writeState({ ...state, updatedAt: new Date().toISOString() }, env)
}

function redactUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.password) parsed.password = "redacted"
  return parsed.toString()
}

function defaultLogFile(env: Environment): string {
  const state = stateFile(env)
  return state.replace(/[^/]+$/, "pi-slack-signal.log")
}
