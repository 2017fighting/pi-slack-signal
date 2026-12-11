import type { LogLine } from "@pi-slack-signal/core"
import {
  CLOSE_PROTOCOL,
  CLOSE_UNAUTHORIZED,
  FRAME_VERSION,
  type HelloOkFrame,
  type HelloFrame,
  type PingFrame,
  type PluginFrame,
  type SettledFrame,
  type SessionFrame,
  decodePluginFrame,
} from "@pi-slack-signal/protocol"
import type { SlackSurface } from "./slack.ts"
import { noticeBlocks, noticeText } from "./slack.ts"
import type { Presence, Store } from "./store.ts"

export const SERVER_VERSION = "0.1.0"

/** How often the relay pings an instance, and how long it waits before treating it as gone. */
export const HEARTBEAT_MS = 15_000
export const HEARTBEAT_GRACE_MS = 45_000

export interface RelayLogger {
  write(line: LogLine): void
}

export interface RelayOptions {
  port?: number
  hostname?: string
  token: string
  /** The one Slack user allowed to interact. Also the DM's owner. */
  allowedUserId: string
  noticeChars: number
  store: Store
  slack: SlackSurface
  logger?: RelayLogger
  onFrame?: (direction: "in" | "out", frame: { v: number; type: string }) => void
  now?: () => number
}

export interface Relay {
  readonly url: string
  ready(): Promise<void>
  close(): Promise<void>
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
  const store = options.store
  const slack = options.slack

  const log = (event: string, fields: Record<string, unknown> = {}, level: LogLine["level"] = "info"): void => {
    options.logger?.write({ ...fields, ts: new Date(now()).toISOString(), level, event })
  }

  const send = (socket: ServerWebSocket<SocketData>, frame: unknown): void => {
    const outgoing = { v: FRAME_VERSION, ...(frame as object) }
    options.onFrame?.("out", outgoing)
    socket.send(JSON.stringify(outgoing))
  }

  async function handleHello(socket: ServerWebSocket<SocketData>, frame: HelloFrame): Promise<void> {
    if (frame.token !== options.token) {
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
      heartbeatMs: HEARTBEAT_MS,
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
  }

  async function handleSettled(frame: SettledFrame): Promise<void> {
    let channelId = await store.getDmChannel(options.allowedUserId)
    if (!channelId) {
      const opened = await slack.openConversation({ userId: options.allowedUserId })
      channelId = opened.channelId
      await store.putDmChannel(options.allowedUserId, channelId)
      log("dm.opened", { channel: channelId })
    }

    const shortSessionId = frame.sessionId.slice(0, 8)
    const posted = await slack.postMessage({
      channel: channelId,
      text: noticeText({
        status: frame.status,
        machine: frame.machine,
        shortSessionId,
        text: frame.text,
        noticeChars: options.noticeChars,
      }),
      blocks: noticeBlocks({
        status: frame.status,
        machine: frame.machine,
        cwd: frame.cwd,
        shortSessionId,
        text: frame.text,
        noticeChars: options.noticeChars,
      }),
    })
    log("post", {
      instanceId: frame.instanceId,
      noticeId: frame.noticeId,
      channel: posted.channel,
      ts: posted.ts,
      status: frame.status,
      noticeChars: options.noticeChars,
    })
  }

  const server = Bun.serve<SocketData>({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 0,
    fetch(request, bunServer) {
      if (new URL(request.url).pathname !== "/ext") {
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
      case "settled":
        await handleSettled(frame)
        return
      case "pong":
        if (frame.instanceId === undefined) return
        await store.touchPresence(socket.data.instanceId ?? "", now())
        return
    }
  }

  const heartbeat = setInterval(() => {
    const ping: PingFrame = { v: FRAME_VERSION, type: "ping", at: now() }
    for (const socket of sockets.values()) send(socket, ping)
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  const url = `ws://${options.hostname ?? "127.0.0.1"}:${server.port}/ext`

  return {
    url,
    async ready() {
      log("relay.listening", { port: server.port })
    },
    async close() {
      clearInterval(heartbeat)
      for (const socket of sockets.values()) socket.close(1001, "relay closing")
      sockets.clear()
      await server.stop(true)
    },
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type { Presence }
