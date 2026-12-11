import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRelay, type Relay } from "../packages/relay/src/relay.ts"
import { createSignal, type SignalController } from "../packages/extension/src/signal.ts"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import type { SlackPost, SlackSurface } from "../packages/relay/src/slack.ts"
import type { Store } from "../packages/relay/src/store.ts"
import { memoryStore } from "../packages/relay/src/store.ts"

export const TEST_TOKEN = "tok_hunter2_secret"
export const TEST_USER = "U0ALLOWLIST"

export interface HarnessOptions {
  /** Only these are set; everything else falls back to the defaults below. */
  env?: Record<string, string | undefined>
  cwd?: string
  sessionId?: string
  /** How often the relay pings, so a presence test need not wait 15 s. */
  relayHeartbeatMs?: number
  /** How long the relay lets an instance stay silent before it is gone. */
  staleAfterMs?: number
}

/**
 * The DM-boundary harness the spec's Testing Decisions name: the real extension
 * and the real relay in one process, a fake pi host driving events in, a fake
 * Slack client recording calls out, and the store behind its injected interface.
 */
export interface Harness {
  slack: Slack
  store: Store
  relay: Relay
  logLines: LogLine[]
  frames: Array<{ direction: "in" | "out"; frame: { v: number; type: string } }>
  logFile: string
  sessionId: string
  shortSessionId: string
  cwd: string
  signal(): SignalController
  /** Fire `session_start` the way pi does, with `mode` the current run mode. */
  startSession(mode?: string): void
  /** Fire `agent_settled` for the current run. */
  settle(options?: { aborted?: boolean; text?: string }): Promise<void>
  waitForConnect(): Promise<void>
  /** Cut every live plugin socket, the way a dropped connection would. */
  dropConnections(): void
  waitForPosts(count: number): Promise<void>
  postTexts(): string[]
  extensionLog(): LogLine[]
  close(): Promise<void>
}

export interface Slack extends SlackSurface {
  /** Every post the relay made, with the ts Slack answered with. */
  posts: Array<SlackPost & { ts: string }>
  opens: string[]
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const cwd = options.cwd ?? "/workspace/demo"
  const sessionId = options.sessionId ?? "a1b2c3d4-0000-4000-8000-000000000000"
  const agentDir = mkdtempSync(join(tmpdir(), "pisig-agent-"))
  mkdirSync(agentDir, { recursive: true })
  const logFile = join(agentDir, "pi-slack-signal.log")

  const store = memoryStore()
  const logLines: LogLine[] = []
  const frames: Array<{ direction: "in" | "out"; frame: { v: number; type: string } }> = []
  const slack = fakeSlack()

  const relay = createRelay({
    port: 0,
    token: TEST_TOKEN,
    allowedUserId: TEST_USER,
    store,
    slack,
    heartbeatMs: options.relayHeartbeatMs ?? 15_000,
    staleAfterMs: options.staleAfterMs,
    onFrame: (direction, frame) => frames.push({ direction, frame }),
    logger: createLogger({
      source: "relay",
      secrets: [TEST_TOKEN],
      sink: { write: (line) => logLines.push(line) },
    }),
  })
  await relay.ready()

  const host = fakePiHost({ cwd, sessionId })
  const controller = createSignal(host.pi, {
    env: {
      PISIG_URL: relay.url,
      PISIG_MACHINE: "dev-box",
      ...options.env,
      // The token is set last so a test cannot accidentally unset it while
      // still exercising the configured path.
      ...(options.env && "PISIG_TOKEN" in options.env ? {} : { PISIG_TOKEN: TEST_TOKEN }),
    },
    logFile,
  })

  const harness: Harness = {
    slack,
    store,
    relay,
    logLines,
    frames,
    logFile,
    sessionId,
    shortSessionId: sessionId.slice(0, 8),
    cwd,
    signal: () => controller,
    startSession: (mode = "tui") => host.startSession(mode),
    settle: async ({ aborted = false, text = "" } = {}) => {
      host.setLastAssistantText(text)
      await host.settled(aborted)
    },
    waitForConnect: () => waitUntil(() => frames.some((f) => f.frame.type === "session"), "the session frame"),
    dropConnections: () => relay.dropConnections(),
    waitForPosts: (count) => waitUntil(() => slack.posts.length >= count, `${count} Slack post(s)`),
    postTexts: () => slack.posts.map((post) => [post.text, ...flatBlocks(post.blocks)].join("\n")),
    extensionLog: () => readLog(logFile),
    close: async () => {
      controller.stop()
      await relay.close()
      rmSync(agentDir, { recursive: true, force: true })
    },
  }

  return harness
}

/** Every string a post carries, so an assertion never depends on block nesting. */
export function flatBlocks(blocks: unknown): string[] {
  const out: string[] = []
  const walk = (value: unknown): void => {
    if (typeof value === "string") out.push(value)
    else if (Array.isArray(value)) for (const item of value) walk(item)
    else if (value && typeof value === "object") for (const item of Object.values(value)) walk(item)
  }
  walk(blocks)
  return out
}

function readLog(path: string): LogLine[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogLine)
  } catch {
    return []
  }
}

export async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export function fakeSlack(): Slack {
  const slack: Slack = {
    posts: [],
    opens: [],
    async openConversation({ userId }) {
      slack.opens.push(userId)
      return { channelId: `D${slack.opens.length}` }
    },
    async postMessage(input) {
      const post = { ...input, ts: `${slack.posts.length + 1}.000100` }
      slack.posts.push(post)
      return { channel: input.channel, ts: post.ts }
    },
  }
  return slack
}

interface FakePiHost {
  pi: ExtensionAPI
  startSession(mode: string): void
  settled(aborted: boolean): Promise<void>
  setLastAssistantText(text: string): void
}

/** A pi that is only what this extension touches: its events, its ctx, its session. */
function fakePiHost(input: { cwd: string; sessionId: string }): FakePiHost {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>()
  let lastAssistantText = ""
  let mode = "tui"

  const entries = (): unknown[] => [
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "go" }] } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "assistant",
        content: lastAssistantText ? [{ type: "text", text: lastAssistantText }] : [],
      },
    },
  ]

  const ctx = {
    mode,
    hasUI: true,
    cwd: input.cwd,
    sessionManager: {
      getCwd: () => input.cwd,
      getSessionId: () => input.sessionId,
      getSessionFile: () => undefined,
      getSessionDir: () => "/tmp",
      getLeafId: () => "a1",
      getLeafEntry: () => undefined,
      getEntry: () => undefined,
      getLabel: () => undefined,
      getBranch: () => entries(),
      getEntries: () => entries(),
      getHeader: () => undefined,
      getTree: () => [],
      getSessionName: () => undefined,
      buildContextEntries: () => entries(),
      buildSessionProjection: () => undefined,
    },
    ui: { setStatus() {}, notify() {} },
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort() {},
    hasPendingMessages: () => false,
    shutdown() {},
    getContextUsage: () => undefined,
    compact() {},
    getSystemPrompt: () => "",
  } as unknown as ExtensionContext

  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    events: { emit() {}, on: () => () => {} },
    sendUserMessage() {},
    registerCommand() {},
    registerTool() {},
    getSessionName: () => undefined,
  } as unknown as ExtensionAPI

  const dispatch = async (event: string, payload: unknown): Promise<void> => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, { ...ctx, mode } as ExtensionContext)
  }

  return {
    pi,
    setLastAssistantText: (text) => {
      lastAssistantText = text
    },
    startSession: (nextMode) => {
      mode = nextMode
      void dispatch("session_start", { type: "session_start", reason: "startup" })
    },
    settled: (aborted) => dispatch("agent_settled", { type: "agent_settled", aborted }),
  }
}
