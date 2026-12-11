import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import {
  FRAME_VERSION,
  decodeRelayFrame,
  type HelloFrame,
  type PongFrame,
  type SettledFrame,
  type SessionFrame,
} from "@pi-slack-signal/protocol"
import type { Logger } from "@pi-slack-signal/core"
import {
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
}

export interface SignalController {
  readonly instanceId: string
  readonly sessionId: string
  readonly connected: boolean
  stop(): void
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
  const configState = readConfig(env)
  const logPath = options.logFile ?? defaultLogFile(env)
  const logger = extensionLogger(logPath, configState.kind === "configured" ? configState.config.token : undefined)
  const enabled = (options.enabled ?? true) && isEnabled(env)
  const machine = machineName(env)

  let instanceId = ""
  let sessionId = ""
  let socket: WebSocket | undefined
  let closed = false
  let connected = false
  /** The session's own facts, captured once: a reconnect reuses them. */
  let current: SessionFacts | undefined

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
    stop() {
      closed = true
      socket?.close(1000, "session ended")
      socket = undefined
      connected = false
    },
  }

  if (!enabled) {
    record(logger, env, { configured: false, reason: "PISIG_ENABLED=false" })
    return controller
  }

  if (configState.kind === "unconfigured") {
    // Silent by design: no connection, no frame, no Slack call. The reason is
    // still written down, because a later status command has to say why.
    record(logger, env, { configured: false, reason: configState.reason })
    logger.info("signal.disabled", { reason: configState.reason })
    return controller
  }

  const config = configState.config
  const url = socketUrl(config.url)

  const send = (frame: object): void => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify({ v: FRAME_VERSION, ...frame }))
  }

  const connect = (facts: SessionFacts): void => {
    if (closed || socket) return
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
        record(logger, env, {
          configured: true,
          instanceId,
          sessionId,
          connectedAt: new Date(now()).toISOString(),
        })
        return
      }
      if (frame.type === "ping") {
        const pong: PongFrame = { v: FRAME_VERSION, type: "pong", at: now() }
        send(pong)
      }
    })

    socket.addEventListener("error", () => {
      logger.warn("connect.error", { instanceId, sessionId })
    })

    socket.addEventListener("close", (event) => {
      connected = false
      logger.info("connect.closed", { instanceId, sessionId, code: event.code })
      socket = undefined
      if (!closed) scheduleReconnect(facts)
    })
  }

  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleReconnect = (facts: SessionFacts): void => {
    if (closed || reconnectTimer) return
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
    connect(current)
  })

  pi.on("session_shutdown", () => {
    controller.stop()
  })

  pi.on("agent_settled", async (event, ctx) => {
    if (ctx.mode !== "tui" || !connected || !current) return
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
    logger.info("settled", { instanceId, sessionId, status: notice.status, noticeId: frame.noticeId })
  })

  return controller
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

function record(logger: Logger, env: Environment, state: Omit<Parameters<typeof writeState>[0], "updatedAt">): void {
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
