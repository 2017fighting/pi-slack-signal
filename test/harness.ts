import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRelay, type Relay } from "../packages/relay/src/relay.ts"
import { createSignal, type SignalController } from "../packages/extension/src/signal.ts"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import type {
  SlackAckResponse,
  SlackEphemeral,
  SlackInputValue,
  SlackInteraction,
  SlackOpenModal,
  SlackOpenedModal,
  SlackPost,
  SlackSurface,
  SlackUpdate,
  SlackUpdateModal,
} from "../packages/relay/src/slack.ts"
import type { Store } from "../packages/relay/src/store.ts"
import { memoryStore } from "../packages/relay/src/store.ts"
import { CHOICE_ACTION_ID } from "../packages/relay/src/slack.ts"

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
  /** How often the relay looks for a silent instance, so a test need not wait 15 s. */
  sweepMs?: number
  /** A fast retry policy, so a rate-limit test need not wait out the real backoff. */
  retry?: { attempts: number; baseBackoffMs: number; maxBackoffMs: number }
  /** How long the extension waits for `tool_result` after `blocked: false` before degrading. */
  resultWaitMs?: number
  /** The token the relay accepts, so a test can present a different one. Defaults to `TEST_TOKEN`. */
  relayToken?: string
  /** Tokens the relay treats as rotated away, so it says `revoked` instead of closing mutely. */
  revokedTokens?: string[]
  /** `false` makes the store's `ping` fail, so `/healthz` can be seen degrading. */
  storePing?: boolean
}

export interface AskPromptQuestion {
  question: string
  header: string
  multiSelect: boolean
  options: Array<{ label: string; description: string; hasPreview: boolean; preview?: string }>
}

/** One question's modal submission, in the shape Slack posts back for its blocks. */
export interface ModalAnswerInput {
  /** Radio value for a single-select question; checkbox values for a multi-select one. */
  optionIndexes?: number[]
  text?: string
}

/** One line the fake host's `ctx.ui.notify` received. */
export interface Notified {
  message: string
  type: "info" | "warning" | "error" | undefined
}

/** The extension commands the real extension registered, by name. */
export interface FakeCommands {
  /** Run the command the extension registered under `name`, as `/name args` does. */
  run(name: string, args?: string): Promise<void>
  /** Whether the extension registered a command with this name. */
  has(name: string): boolean
}

/** How the terminal's tool result reported one answered question, as `details.answers` carries it. */
export interface TerminalAnswer {
  questionIndex: number
  question?: string
  kind: "option" | "custom" | "multi"
  answer: string | null
  selected?: string[]
  notes?: string
}

/** The question plugin's `QuestionnaireResult`, which pi's `tool_result` carries in `details`. */
export interface QuestionnaireResult {
  answers: TerminalAnswer[]
  cancelled: boolean
}

export interface OpenQuestionHandle {
  toolCallId: string
  /** Close the questionnaire from the terminal side (answered or cancelled), with no tool result. */
  closeFromTerminal(): void
  /** The questionnaire settled in the terminal: `blocked` clears, then `tool_result` fires, as in pi. */
  settleInTerminal(result: QuestionnaireResult): void
  /** Fire the `tool_result` for a questionnaire that already closed in the terminal. */
  deliverResult(result: QuestionnaireResult): void
  /** The accepted external answer payload, if an external answer won the gate. */
  readonly externalAnswer: Record<string, unknown> | undefined
}

export interface AckResult {
  acked: boolean
  response: SlackAckResponse
  elapsedMs: number
}

/** One user message the extension injected, with the options it used. */
export interface InjectedUserMessage {
  content: string
  options: Record<string, unknown> | undefined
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
  /** Every raw payload emitted onto pi's bus on `rpiv:ask-user:answer`. */
  emittedAnswers: Array<Record<string, unknown>>
  logFile: string
  sessionId: string
  shortSessionId: string
  cwd: string
  signal(): SignalController
  /** The slash commands the real extension registered (`signal:on`, `:off`, `:status`). */
  commands: FakeCommands
  /** Every `ctx.ui.notify` the extension made, in order. */
  notifications(): Notified[]
  /** Fire `session_start` the way pi does, with `mode` the current run mode. */
  startSession(mode?: string): void
  /** Fire `agent_settled` for the current run. */
  settle(options?: { aborted?: boolean; text?: string }): Promise<void>
  /** Fire `agent_start`: another run began after the notice was posted. */
  startRun(): void
  /** Fire `session_shutdown`: the pi session is over. */
  endSession(): void
  /** Every user message the extension injected through `sendUserMessage`. */
  userMessages: InjectedUserMessage[]
  /**
   * Reply in the thread of a posted DM message, the way a Slack `message` event
   * arrives: the reply's `thread_ts` is the message's own `ts`.
   */
  replyToMessage(
    text: string,
    options?: { postIndex?: number; userId?: string },
  ): Promise<void>
  /**
   * Open a questionnaire the way `ask_user_question` does: pi's `tool_call` with
   * the full input (previews included), then the plugin's prompt event, which
   * carries only `hasPreview`. `withToolCall: false` models a preview join that
   * never had its tool call to join against.
   */
  openQuestion(input: { toolCallId: string; questions: AskPromptQuestion[]; withToolCall?: boolean }): OpenQuestionHandle
  /** Click the Answer button on a posted DM message (reads action_id/value from the rendered button). */
  clickAnswer(postIndex?: number, options?: { userId?: string; triggerId?: string }): Promise<AckResult>
  /**
   * Select an option in the open modal, as a radio click reaches the relay.
   * `hash` and `viewId` default to what Slack would send now: an older `hash`
   * simulates an update that lost a race to a later selection.
   */
  selectOption(questionIndex: number, optionIndex: number, options?: { userId?: string; viewId?: string; hash?: string }): Promise<AckResult>
  /** Close the most recently opened modal without submitting. */
  closeModal(options?: { userId?: string }): Promise<AckResult>
  /**
   * Submit the most recently opened modal. `optionIndex`/`text` are the
   * single-question shorthand; `answers` fills one entry per question, in
   * authored order, and is the shape a four-question modal produces.
   */
  submitModal(input: {
    optionIndex?: number
    text?: string
    answers?: ModalAnswerInput[]
    userId?: string
  }): Promise<AckResult>
  waitForConnect(): Promise<void>
  /** Cut every live plugin socket, the way a dropped connection would. */
  dropConnections(): void
  /** Stop the relay and start a fresh one on the same port sharing the same store. */
  restartRelay(): Promise<void>
  /** Advance the fake Valkey store's TTL clock, driving presence/record expiry without reaching into the store. */
  advanceStoreClock(ms: number): void
  /** Query the relay's `/healthz` endpoint directly. */
  health(): Promise<{ status: number; body: Record<string, unknown> }>
  /** Wait until `/healthz` counts this many live instances. */
  waitForInstances(count: number): Promise<void>
  /**
   * A second, raw peer on the relay: for a frame this build would never send,
   * such as an older plugin's v1 frame. Nothing is faked on the relay side.
   */
  dialRaw(): Promise<RawSocket>
  waitForPosts(count: number): Promise<void>
  waitForUpdates(count: number): Promise<void>
  waitForEphemerals(count: number): Promise<void>
  postTexts(): string[]
  updateTexts(): string[]
  extensionLog(): LogLine[]
  /**
   * A second pi session on the same machine, dialling the same relay with its
   * own instance. It has its own host, its own questions and its own answers,
   * and nothing it does can answer the first session's message.
   */
  secondSession(): SessionRig
  close(): Promise<void>
}

/** One pi process driving the bridge, so two can be driven side by side. */
export interface SessionRig {
  readonly sessionId: string
  startSession(mode?: string): void
  readonly instanceId: string
  /** Every user message this session injected. */
  readonly userMessages: InjectedUserMessage[]
  /** The external answer this session's question plugin accepted, if it won. */
  readonly emittedAnswers: Array<Record<string, unknown>>
  openQuestion(input: { toolCallId: string; questions: AskPromptQuestion[] }): OpenQuestionHandle
  /** Answer a question by its `toolCallId`, whichever Slack message carries it. */
  signal(): SignalController
  stop(): void
}

/** A raw socket to the relay, for driving a frame this build's own plugin would never send. */
export interface RawSocket {
  send(frame: unknown): void
  close(): void
}

export interface PausedCall {
  /** Resolves once the relay has started the Slack API call. */
  started: Promise<void>
  /** Lets the in-flight Slack API call resolve. */
  release(): void
}

export interface Slack extends SlackSurface {
  /** Every post the relay made, with the ts Slack answered with. */
  posts: Array<SlackPost & { ts: string }>
  opens: string[]
  updates: SlackUpdate[]
  modals: SlackOpenedModal[]
  /** Every in-place modal replacement the relay made, in order. */
  modalUpdates: SlackUpdateModal[]
  ephemerals: SlackEphemeral[]
  /** Hold the next `postMessage` in flight until `release()` is called, simulating Slack HTTP latency. */
  pauseNextPost(): PausedCall
  /**
   * Make the next `postMessage` calls fail the way Slack's API does: a rate
   * limit (`retryAfterMs`), a custom Slack error (`error`), or a transient 5xx.
   */
  failNextPost(options: { times?: number; retryAfterMs?: number; error?: unknown }): void
  /** How many `postMessage` calls have been attempted, failures included. */
  readonly postAttempts: number
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  const cwd = options.cwd ?? "/workspace/demo"
  const sessionId = options.sessionId ?? "a1b2c3d4-0000-4000-8000-000000000000"
  const agentDir = mkdtempSync(join(tmpdir(), "pisig-agent-"))
  mkdirSync(agentDir, { recursive: true })
  const logFile = join(agentDir, "pi-slack-signal.log")

  let storeNow = Date.now()
  const store = ttlStore(memoryStore(), () => storeNow, options.storePing === false)
  const logLines: LogLine[] = []
  const frames: Array<{ direction: "in" | "out"; frame: { v: number; type: string } }> = []
  const slack = fakeSlack()

  const relayLogger = createLogger({
    source: "relay",
    secrets: [TEST_TOKEN],
    sink: { write: (line) => logLines.push(line) },
  })

  /** Every Slack call the relay gave up on, for a wait that times out because Slack refused something. */
  const slackRefusals = (): string => {
    const refused = logLines.filter((line) => line.event === "slack.failed")
    if (refused.length === 0) return ""
    const reasons = refused.map((line) => `${line.action}: ${String(line.error)}`).join("; ")
    return `the relay logged ${refused.length} slack.failed: ${reasons}`
  }

  const makeRelay = (port: number): Relay =>
    createRelay({
      port,
      token: options.relayToken ?? TEST_TOKEN,
      ...(options.revokedTokens ? { revokedTokens: options.revokedTokens } : {}),
      allowedUserId: TEST_USER,
      store,
      slack,
      heartbeatMs: options.relayHeartbeatMs ?? 15_000,
      staleAfterMs: options.staleAfterMs,
      sweepMs: options.sweepMs,
      ...(options.retry ? { retry: options.retry } : {}),
      onFrame: (direction, frame) => frames.push({ direction, frame }),
      logger: relayLogger,
    })

  let relay = makeRelay(0)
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
    resultWaitMs: options.resultWaitMs,
  })

  const secondary = () => {
    const host2 = fakePiHost({ cwd: options.cwd ?? "/workspace/demo", sessionId: "b2c3d4e5-0000-4000-8000-000000000001" })
    const controller2 = createSignal(host2.pi, {
      env: {
        PISIG_URL: relay.url,
        PISIG_MACHINE: "dev-box",
        ...options.env,
        ...(options.env && "PISIG_TOKEN" in options.env ? {} : { PISIG_TOKEN: TEST_TOKEN }),
      },
      logFile,
      resultWaitMs: options.resultWaitMs,
    })
    return { host: host2, controller: controller2 }
  }
  const dynamic: Array<{ host: FakePiHost; controller: SignalController }> = []

  const dispatchInteraction = async (interaction: SlackInteraction): Promise<AckResult> => {
    const started = Date.now()
    let acked = false
    let response: SlackAckResponse
    const ack = (payload?: SlackAckResponse): void => {
      acked = true
      response = payload
    }
    await relay.handleInteraction(interaction, ack)
    return { acked, response, elapsedMs: Date.now() - started }
  }

  const harness: Harness = {
    slack,
    store,
    get relay() {
      return relay
    },
    logLines,
    frames,
    emittedAnswers: host.emittedAnswers,
    userMessages: host.userMessages,
    logFile,
    sessionId,
    shortSessionId: sessionId.slice(0, 8),
    cwd,
    signal: () => controller,
    commands: host.commands,
    notifications: () => host.notifications,
    startSession: (mode = "tui") => host.startSession(mode),
    settle: async ({ aborted = false, text = "" } = {}) => {
      host.setLastAssistantText(text)
      await host.settled(aborted)
    },
    startRun: () => host.startRun(),
    endSession: () => host.endSession(),
    replyToMessage: async (text, opts = {}) => {
      const post = slack.posts[opts.postIndex ?? 0]
      if (!post) throw new Error(`no Slack post at index ${opts.postIndex ?? 0}`)
      await relay.handleMessageEvent({
        channel: post.channel,
        ts: `${post.ts}.000100`,
        threadTs: post.ts,
        userId: opts.userId ?? TEST_USER,
        text,
      })
    },
    openQuestion: (input) => host.openQuestion(input),
    clickAnswer: async (postIndex = 0, opts = {}) => {
      const post = slack.posts[postIndex]
      if (!post) throw new Error(`no Slack post at index ${postIndex}`)
      const button = findButton(post.blocks)
      if (!button) throw new Error(`no button found on Slack post ${postIndex}`)
      return dispatchInteraction({
        type: "block_actions",
        userId: opts.userId ?? TEST_USER,
        triggerId: opts.triggerId ?? `trig-${Date.now()}`,
        actionId: button.action_id,
        value: button.value,
        channelId: post.channel,
        messageTs: post.ts,
      })
    },
    selectOption: async (questionIndex, optionIndex, opts = {}) => {
      const modal = slack.modals.at(-1)
      if (!modal) throw new Error("no opened modal to select in")
      const blocks = modal.view.blocks as Parameters<typeof modalValues>[0]
      const blockId = `q_${questionIndex}_choice`
      // The control's own option, whole, as Slack echoes it back: not a bare
      // value but the option the app authored.
      const control = blocks.find((b) => b.block_id === blockId) as
        | { dispatch_action?: boolean; element?: { options?: Array<{ value: string }> } }
        | undefined
      const selectedOption = control?.element?.options?.[optionIndex]
      if (!selectedOption) throw new Error(`no option ${optionIndex} on ${blockId}`)
      // As at Slack: a control inside an `input` block dispatches nothing on a
      // change unless the block says `dispatch_action`. Without that the value
      // travels only at submission, so this click reaches no one and Slack's own
      // client just shows the radio as set.
      if (control?.dispatch_action !== true) {
        return { acked: false, response: undefined, elapsedMs: 0 }
      }
      // Shaped as Slack's `block_actions` for a radio inside a view: the block
      // and the option it now holds, plus the view itself with its state.
      return dispatchInteraction({
        type: "block_actions",
        userId: opts.userId ?? TEST_USER,
        triggerId: `trig-${Date.now()}`,
        actionId: CHOICE_ACTION_ID,
        value: String(optionIndex),
        modal: {
          blockId,
          selectedValue: String(optionIndex),
          viewId: opts.viewId ?? modal.view.id,
          hash: opts.hash ?? modal.view.hash,
          toolCallId: modal.view.private_metadata,
          // Every control's current value: one entry per choice block in the
          // view, the one that changed holding the option, the others empty.
          state: modalValues(
            blocks,
            blocks
              .filter((b) => b.element?.type === "radio_buttons" || b.element?.type === "checkboxes")
              .map((b) => (b.block_id === blockId ? { optionIndexes: [optionIndex] } : {})),
          ),
        },
      })
    },
    closeModal: async (opts = {}) => {
      const modal = slack.modals.at(-1)
      if (!modal) throw new Error("no opened modal to close")
      return dispatchInteraction({
        type: "view_closed",
        userId: opts.userId ?? TEST_USER,
        callbackId: String(modal.view.callback_id ?? ""),
        privateMetadata: String(modal.view.private_metadata ?? ""),
      })
    },
    submitModal: async ({ optionIndex, text, answers, userId }) => {
      const modal = slack.modals.at(-1)
      if (!modal) throw new Error("no opened modal to submit")
      const blocks = modal.view.blocks as Array<{
        block_id?: string
        element?: { type?: string; action_id?: string; options?: Array<{ value: string }> }
      }>
      const values = modalValues(
        blocks,
        answers ?? [{ optionIndexes: optionIndex === undefined ? [] : [optionIndex], ...(text === undefined ? {} : { text }) }],
      )
      return dispatchInteraction({
        type: "view_submission",
        userId: userId ?? TEST_USER,
        callbackId: modal.view.callback_id,
        privateMetadata: modal.view.private_metadata,
        values,
      })
    },
    waitForConnect: () => waitUntil(() => frames.some((f) => f.frame.type === "session"), "the session frame"),
    dropConnections: () => relay.dropConnections(),
    restartRelay: async () => {
      const port = Number(new URL(relay.url).port)
      const sessionsBefore = frames.filter((f) => f.frame.type === "session").length
      await relay.close()
      relay = makeRelay(port)
      await relay.ready()
      await waitUntil(
        () => frames.filter((f) => f.frame.type === "session").length > sessionsBefore,
        "extension to reconnect to restarted relay",
        5000,
      )
    },
    advanceStoreClock: (ms) => {
      storeNow += ms
    },
    waitForInstances: async (count) => {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        const response = await fetch(new URL("/healthz", relay.url.replace(/^ws/, "http")))
        const body = (await response.json()) as { instances?: number }
        if (body.instances === count) return
        await Bun.sleep(20)
      }
      throw new Error(`timed out waiting for ${count} live instance(s)`)
    },
    dialRaw: async () => {
      const socket = new WebSocket(relay.url)
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true })
        socket.addEventListener("error", () => reject(new Error("raw socket failed to open")), { once: true })
      })
      return {
        send: (frame) => socket.send(JSON.stringify(frame)),
        close: () => socket.close(),
      }
    },
    health: async () => {
      const response = await fetch(new URL("/healthz", relay.url.replace(/^ws/, "http")))
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    },
    waitForPosts: (count) =>
      waitUntil(() => slack.posts.length >= count, `${count} Slack post(s)`, 3000, slackRefusals),
    waitForUpdates: (count) =>
      waitUntil(() => slack.updates.length >= count, `${count} Slack update(s)`, 3000, slackRefusals),
    waitForEphemerals: (count) =>
      waitUntil(() => slack.ephemerals.length >= count, `${count} Slack ephemeral(s)`, 3000, slackRefusals),
    postTexts: () => slack.posts.map((post) => [post.text, ...flatBlocks(post.blocks)].join("\n")),
    updateTexts: () => slack.updates.map((upd) => [upd.text, ...flatBlocks(upd.blocks)].join("\n")),
    extensionLog: () => readLog(logFile),
    secondSession: () => {
      const { host: host2, controller: controller2 } = secondary()
      dynamic.push({ host: host2, controller: controller2 })
      return {
        sessionId: "b2c3d4e5-0000-4000-8000-000000000001",
        startSession: (mode = "tui") => host2.startSession(mode),
        get instanceId() {
          return controller2.instanceId
        },
        userMessages: host2.userMessages,
        emittedAnswers: host2.emittedAnswers,
        openQuestion: (input) => host2.openQuestion(input),
        signal: () => controller2,
        stop: () => controller2.stop(),
      }
    },
    close: async () => {
      controller.stop()
      for (const { controller: extra } of dynamic) extra.stop()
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

export async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 3000,
  /** Why it may never arrive, read when the wait is over, so the error names the cause. */
  explain?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  const reason = explain?.()
  throw new Error(`timed out waiting for ${what}${reason ? `\n${reason}` : ""}`)
}

function findButton(blocks: unknown): { action_id: string; value: string } | undefined {
  if (Array.isArray(blocks)) {
    for (const item of blocks) {
      const found = findButton(item)
      if (found) return found
    }
    return undefined
  }
  if (!blocks || typeof blocks !== "object") return undefined
  const record = blocks as Record<string, unknown>
  if (record.type === "button" && typeof record.action_id === "string" && typeof record.value === "string") {
    return { action_id: record.action_id, value: record.value }
  }
  for (const value of Object.values(record)) {
    const found = findButton(value)
    if (found) return found
  }
  return undefined
}

/**
 * The Block Kit checks the real API runs before it stores anything, so a
 * message Slack would refuse fails the test at the call instead of in
 * production: a `section` whose text is empty (`invalid_blocks`), and — in a
 * modal — an `input` element type Slack does not know (`invalid_arguments`).
 */
function assertSlackAcceptsBlocks(action: string, blocks: unknown, modal = false): void {
  for (const [index, block] of (blocks as Array<Record<string, unknown>>).entries()) {
    const text = (block?.text as { text?: unknown } | undefined)?.text
    if (block?.type === "section" && (typeof text !== "string" || text.trim().length === 0)) {
      throw Object.assign(
        new Error(`An API error occurred: invalid_blocks (blocks/${index}/text/text: must be more than 0 characters)`),
        { code: "invalid_blocks", status: 400 },
      )
    }
    if (!modal) continue
    // Only an `input` block holds a form element; a `section` beside it, such
    // as a preview, carries text and nothing Slack validates by type.
    if (block?.type !== "input") continue
    const supported: readonly string[] = ["radio_buttons", "checkboxes", "plain_text_input"]
    const elementType = (block?.element as { type?: unknown } | undefined)?.type
    if (typeof elementType !== "string" || !supported.includes(elementType)) {
      throw Object.assign(
        new Error(`An API error occurred: invalid_arguments (unsupported type: ${elementType} in blocks/${index}/element/type)`),
        { code: "invalid_arguments", status: 400 },
      )
    }
  }
}

export function fakeSlack(): Slack {
  let pendingPause: { markStarted: () => void; gate: Promise<void> } | undefined
  let failPosts = 0
  let failRetryAfterMs: number | undefined
  let failError: unknown
  let postAttempts = 0
  let modalHash = 1
  const slack: Slack = {
    posts: [],
    opens: [],
    updates: [],
    modals: [],
    modalUpdates: [],
    ephemerals: [],
    failNextPost({ times = 1, retryAfterMs, error } = {}) {
      failPosts = times
      failRetryAfterMs = retryAfterMs
      failError = error
    },
    get postAttempts() {
      return postAttempts
    },
    pauseNextPost() {
      let markStarted!: () => void
      let release!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      pendingPause = { markStarted, gate }
      return { started, release }
    },
    async openConversation({ userId }) {
      slack.opens.push(userId)
      return { channelId: `D${slack.opens.length}` }
    },
    async postMessage(input) {
      postAttempts += 1
      if (failPosts > 0) {
        failPosts -= 1
        if (failError !== undefined) {
          throw failError
        }
        if (failRetryAfterMs !== undefined) {
          throw Object.assign(new Error("An API error occurred: ratelimited"), {
            code: "ratelimited",
            retryAfter: failRetryAfterMs / 1000,
          })
        }
        throw Object.assign(new Error("An API error occurred: internal_error"), { status: 503 })
      }
      if (pendingPause) {
        const pause = pendingPause
        pendingPause = undefined
        pause.markStarted()
        await pause.gate
      }
      assertSlackAcceptsBlocks("postMessage", input.blocks)
      const post = { ...input, ts: `${slack.posts.length + 1}.000100` }
      slack.posts.push(post)
      return { channel: input.channel, ts: post.ts }
    },
    async updateMessage(input) {
      assertSlackAcceptsBlocks("updateMessage", input.blocks)
      slack.updates.push(input)
      return { channel: input.channel, ts: input.ts }
    },
    async openModal(input) {
      assertSlackAcceptsBlocks("openModal", input.view.blocks, true)
      // Slack answers `views.open` with the view's id, and stamps every
      // interaction on it with a hash. Both live on the stored view here.
      slack.modals.push({ ...input, view: { ...input.view, id: `V${slack.modals.length + 1}`, hash: `h${modalHash++}` } })
    },
    async updateModal(input) {
      assertSlackAcceptsBlocks("updateModal", input.view.blocks, true)
      const open = slack.modals.find((modal) => modal.view.id === input.viewId)
      // As at Slack: an out-of-date hash is refused and changes nothing.
      if (!open || open.view.hash !== input.hash) {
        throw Object.assign(new Error("An API error occurred: invalid_arguments (hash is stale)"), {
          code: "invalid_arguments",
          status: 400,
        })
      }
      slack.modalUpdates.push(input)
      open.view = { ...input.view, id: input.viewId, hash: `h${modalHash++}` }
    },
    async postEphemeral(input) {
      slack.ephemerals.push(input)
    },
  }
  return slack
}

interface FakePiHost {
  pi: ExtensionAPI
  emittedAnswers: Array<Record<string, unknown>>
  userMessages: InjectedUserMessage[]
  /** The slash commands the extension registered, by the name it used. */
  commands: FakeCommands
  /** Every `ctx.ui.notify` the extension made, in order. */
  notifications: Notified[]
  startSession(mode: string): void
  startRun(): void
  endSession(): void
  settled(aborted: boolean): Promise<void>
  setLastAssistantText(text: string): void
  openQuestion(input: { toolCallId: string; questions: AskPromptQuestion[]; withToolCall?: boolean }): OpenQuestionHandle
}

/**
 * Slack's `view.state.values` for a submitted modal, built from the blocks the
 * relay actually opened. A question's choice block is whichever control its
 * element type names: a radio group or a checkbox group.
 */
function modalValues(
  blocks: Array<{
    block_id?: string
    element?: { type?: string; action_id?: string; options?: Array<{ value: string }> }
  }>,
  answers: ModalAnswerInput[],
): Record<string, Record<string, SlackInputValue>> {
  const values: Record<string, Record<string, SlackInputValue>> = {}
  const choiceBlocks = blocks.filter((b) => b.element?.type === "radio_buttons" || b.element?.type === "checkboxes")
  const textBlocks = blocks.filter((b) => b.element?.type === "plain_text_input")

  choiceBlocks.forEach((block, index) => {
    if (!block.block_id || !block.element?.action_id) return
    const answer = answers[index]
    const picked = (answer?.optionIndexes ?? [])
      .map((optionIndex) => block.element?.options?.[optionIndex]?.value)
      .filter((value): value is string => typeof value === "string")
    if (block.element.type === "checkboxes") {
      values[block.block_id] = {
        [block.element.action_id]: {
          type: "checkboxes",
          selected_options: picked.map((value) => ({ value })),
        },
      }
      return
    }
    values[block.block_id] = {
      [block.element.action_id]: {
        type: "radio_buttons",
        selected_option: picked.length > 0 ? { value: picked[0]! } : null,
      },
    }
  })

  textBlocks.forEach((block, index) => {
    if (!block.block_id || !block.element?.action_id) return
    values[block.block_id] = {
      [block.element.action_id]: {
        type: "plain_text_input",
        value: answers[index]?.text ?? null,
      },
    }
  })

  return values
}

/** A pi that is only what this extension touches: its events, its ctx, its session. */
function fakePiHost(input: { cwd: string; sessionId: string }): FakePiHost {
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>()
  const busListeners = new Map<string, Set<(data: unknown) => void>>()
  const emittedAnswers: Array<Record<string, unknown>> = []
  const userMessages: InjectedUserMessage[] = []
  const notifications: Notified[] = []
  const registered = new Map<string, (args: string, ctx: unknown) => Promise<void>>()
  let lastAssistantText = ""
  let mode = "tui"

  const bus = {
    emit(channel: string, data: unknown): void {
      if (channel === "rpiv:ask-user:answer" && data && typeof data === "object") {
        emittedAnswers.push(data as Record<string, unknown>)
      }
      for (const listener of [...(busListeners.get(channel) ?? [])]) {
        listener(data)
      }
    },
    on(channel: string, listener: (data: unknown) => void): () => void {
      let set = busListeners.get(channel)
      if (!set) {
        set = new Set()
        busListeners.set(channel, set)
      }
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },
  }

  // Faithful answer-channel gate mirroring pi-switch/packages/ask-user-question/answer-channel.ts
  // and tool/external-answer.ts so tests exercise the real bus contract.
  interface GateEntry {
    toolCallId: string
    questions: AskPromptQuestion[]
    host: "tui" | "rpc"
    settled: boolean
    externalAnswer?: Record<string, unknown>
  }
  const openQuestions = new Map<string, GateEntry>()

  bus.on("rpiv:ask-user:answer", (data: unknown) => {
    const payload = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null
    const requestId = typeof payload?.requestId === "string" ? payload.requestId : undefined
    const toolCallId = typeof payload?.toolCallId === "string" ? payload.toolCallId : undefined
    const reply = (code?: string, reason?: string) => {
      bus.emit("rpiv:ask-user:answer-result", {
        ok: code === undefined,
        ...(code ? { code, reason } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(toolCallId !== undefined ? { toolCallId } : {}),
      })
    }

    if (!payload) return reply("invalid_payload", "payload must be an object")
    if (payload.requestId !== undefined && requestId === undefined) {
      return reply("invalid_payload", "requestId must be a string")
    }
    if (toolCallId === undefined) return reply("invalid_payload", "toolCallId must be a string")

    const target = openQuestions.get(toolCallId)
    if (!target || target.settled) return reply("not_found", `no open questionnaire for tool call ${toolCallId}`)
    if (target.host === "rpc") return reply("unsupported_host", "this host shows the questions in its own dialogs")

    const answers = payload.answers
    if (!Array.isArray(answers)) return reply("invalid_payload", "answers must be an array")
    const byQuestion = new Map<number, Record<string, unknown>>()
    for (const entry of answers) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return reply("invalid_payload", "each answer must be an object")
      }
      const record = entry as Record<string, unknown>
      const idx = record.questionIndex
      if (typeof idx !== "number" || !Number.isInteger(idx)) {
        return reply("invalid_payload", "questionIndex must be an integer")
      }
      if (idx < 0 || idx >= target.questions.length) {
        return reply("invalid_answer", `questionIndex ${idx} out of range`)
      }
      if (byQuestion.has(idx)) return reply("invalid_answer", `question ${idx} answered twice`)
      byQuestion.set(idx, record)
    }
    for (let i = 0; i < target.questions.length; i += 1) {
      const q = target.questions[i]!
      const entry = byQuestion.get(i)
      if (!entry) return reply("invalid_answer", `no answer for question ${i}`)
      const { optionIndexes, text } = entry
      if (optionIndexes !== undefined && (!Array.isArray(optionIndexes) || !optionIndexes.every(Number.isInteger))) {
        return reply("invalid_payload", `question ${i}: optionIndexes must be an array of integers`)
      }
      if (text !== undefined && typeof text !== "string") {
        return reply("invalid_payload", `question ${i}: text must be a string`)
      }
      const picked = (optionIndexes ?? []) as number[]
      if (picked.some((n) => n < 0 || n >= q.options.length)) {
        return reply("invalid_answer", `question ${i}: option index out of range`)
      }
      if (new Set(picked).size !== picked.length) {
        return reply("invalid_answer", `question ${i}: option index repeated`)
      }
      if (text !== undefined && text.trim().length === 0) {
        return reply("invalid_answer", `question ${i}: text is blank`)
      }
      if (picked.length === 0 && text === undefined) {
        return reply("invalid_answer", `question ${i}: needs optionIndexes or text`)
      }
      if (!q.multiSelect) {
        if (picked.length > 0 && text !== undefined) {
          return reply("invalid_answer", `question ${i}: single-select takes optionIndexes or text, not both`)
        }
        if (picked.length > 1) {
          return reply("invalid_answer", `question ${i}: single-select takes one option`)
        }
      }
    }

    target.settled = true
    target.externalAnswer = payload
    openQuestions.delete(toolCallId)
    reply()
    bus.emit("rpiv:ask-user:blocked", { active: false, toolCallId })
    // Real pi fires `tool_result` after `execute()` returns from an external answer too.
    const resolvedAnswers: TerminalAnswer[] = target.questions.map((q, qIndex) => {
      const entry = byQuestion.get(qIndex)!
      const picked = (entry.optionIndexes ?? []) as number[]
      const customText = typeof entry.text === "string" ? entry.text : null
      if (q.multiSelect) {
        return {
          questionIndex: qIndex,
          question: q.question,
          kind: "multi",
          selected: picked.map((idx) => q.options[idx]!.label),
          answer: customText,
        }
      }
      if (customText !== null) {
        return { questionIndex: qIndex, question: q.question, kind: "custom", answer: customText }
      }
      return { questionIndex: qIndex, question: q.question, kind: "option", answer: q.options[picked[0]!]!.label }
    })
    void dispatch("tool_result", {
      type: "tool_result",
      toolCallId,
      toolName: "ask_user_question",
      input: { questions: target.questions },
      content: [{ type: "text", text: "Answered" }],
      details: { answers: resolvedAnswers, cancelled: false },
      isError: false,
    })
  })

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
    ui: {
      setStatus() {},
      notify(message: string, type?: "info" | "warning" | "error") {
        notifications.push({ message, type })
      },
    },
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
    events: bus,
    sendUserMessage(content: unknown, options?: Record<string, unknown>) {
      userMessages.push({ content: typeof content === "string" ? content : String(content), options })
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      registered.set(name, options.handler)
    },
    registerTool() {},
    getSessionName: () => undefined,
  } as unknown as ExtensionAPI

  /** Handlers that returned a promise, so a test can await the event's drain. */
  const inFlight = new Set<Promise<unknown>>()

  const dispatch = async (event: string, payload: unknown): Promise<void> => {
    const running: Promise<unknown>[] = []
    for (const handler of handlers.get(event) ?? []) {
      const result = handler(payload, { ...ctx, mode } as ExtensionContext)
      if (result instanceof Promise) {
        const tracked = result.catch(() => undefined)
        inFlight.add(tracked)
        void tracked.finally(() => inFlight.delete(tracked))
        running.push(tracked)
      }
    }
    await Promise.all(running)
  }

  return {
    pi,
    emittedAnswers,
    userMessages,
    notifications,
    commands: {
      has: (name: string) => registered.has(name),
      run: async (name: string, args = "") => {
        const handler = registered.get(name)
        if (!handler) throw new Error(`no command registered as ${name}`)
        await handler(args, ctx)
      },
    },
    setLastAssistantText: (text) => {
      lastAssistantText = text
    },
    startRun: () => {
      void dispatch("agent_start", { type: "agent_start" })
    },
    endSession: () => {
      void dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" })
    },
    startSession: (nextMode) => {
      mode = nextMode
      void dispatch("session_start", { type: "session_start", reason: "startup" })
    },
    settled: (aborted) => dispatch("agent_settled", { type: "agent_settled", aborted }),
    openQuestion: ({ toolCallId, questions, withToolCall = true }) => {
      const entry: GateEntry = {
        toolCallId,
        questions,
        host: mode === "rpc" ? "rpc" : "tui",
        settled: false,
      }
      openQuestions.set(toolCallId, entry)

      // pi fires `tool_call` before the tool executes, with the input as the
      // model authored it: the only place an option's preview body exists.
      if (withToolCall) {
        void dispatch("tool_call", {
          type: "tool_call",
          toolName: "ask_user_question",
          toolCallId,
          input: { questions },
        })
      }

      // The plugin's own prompt event carries `hasPreview` and never the body.
      bus.emit("rpiv:ask-user:prompt", {
        toolCallId,
        questions: questions.map((q) => ({
          ...q,
          options: q.options.map(({ label, description, hasPreview, preview }) => ({
            label,
            description,
            hasPreview: hasPreview || typeof preview === "string",
          })),
        })),
      })
      bus.emit("rpiv:ask-user:blocked", { active: true, toolCallId })
      return {
        toolCallId,
        closeFromTerminal() {
          if (entry.settled) return
          entry.settled = true
          openQuestions.delete(toolCallId)
          bus.emit("rpiv:ask-user:blocked", { active: false, toolCallId })
        },
        settleInTerminal(result) {
          this.closeFromTerminal()
          this.deliverResult(result)
        },
        deliverResult(result) {
          const questions = entry.questions
          void dispatch("tool_result", {
            type: "tool_result",
            toolCallId,
            toolName: "ask_user_question",
            input: { questions },
            content: [{ type: "text", text: result.cancelled ? "Cancelled" : "Answered" }],
            details: {
              ...result,
              answers: result.answers.map((a) => ({
                question: questions[a.questionIndex]?.question ?? "",
                ...a,
              })),
            },
            isError: false,
          })
        },
        get externalAnswer() {
          return entry.externalAnswer
        },
      }
    },
  }
}

/** Every button in a block tree, by action id, text and value. */
export function findButtons(blocks: unknown): Array<{ action_id?: string; text?: { text?: string }; value?: string }> {
  const buttons: Array<{ action_id?: string; text?: { text?: string }; value?: string }> = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (!node || typeof node !== "object") return
    const record = node as Record<string, unknown>
    if (record.type === "button") {
      buttons.push(record as { action_id?: string; text?: { text?: string }; value?: string })
    }
    for (const value of Object.values(record)) walk(value)
  }
  walk(blocks)
  return buttons
}

const PRESENCE_TTL_MS = 90_000
const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEDUPE_TTL_MS = 60 * 60 * 1000
/** The store's TTL for an answer in flight: a submission or a reply. */
const PENDING_TTL_MS = 15 * 60 * 1000

/**
 * Wraps the in-memory store with Valkey's sliding TTLs driven by a test clock,
 * so expiry and offline states are exercised through the harness boundary.
 */
function ttlStore(base: Store, now: () => number, failPing: boolean): Store {
  const presenceExpires = new Map<string, number>()
  const dmExpires = new Map<string, number>()
  const questionExpires = new Map<string, number>()
  const noticeExpires = new Map<string, number>()
  const threadExpires = new Map<string, number>()
  const dedupeExpires = new Map<string, number>()
  const submissionExpires = new Map<string, number>()
  const pendingReplyExpires = new Map<string, number>()

  const alive = (map: Map<string, number>, key: string): boolean => {
    const expiresAt = map.get(key)
    if (expiresAt === undefined) return false
    if (expiresAt <= now()) {
      map.delete(key)
      return false
    }
    return true
  }

  return {
    async ping() {
      if (failPing) throw new Error("valkey unreachable")
      return base.ping()
    },
    async putPresence(presence) {
      await base.putPresence(presence)
      presenceExpires.set(presence.instanceId, now() + PRESENCE_TTL_MS)
    },
    async listPresence() {
      const all = await base.listPresence()
      return all.filter((entry) => alive(presenceExpires, entry.instanceId))
    },
    async getPresence(instanceId) {
      if (!alive(presenceExpires, instanceId)) return undefined
      return base.getPresence(instanceId)
    },
    async touchPresence(instanceId, at) {
      if (!alive(presenceExpires, instanceId)) return
      await base.touchPresence(instanceId, at)
      presenceExpires.set(instanceId, now() + PRESENCE_TTL_MS)
    },
    async removePresence(instanceId) {
      presenceExpires.delete(instanceId)
      return base.removePresence(instanceId)
    },
    async getDmChannel(userId) {
      if (!alive(dmExpires, userId)) return undefined
      return base.getDmChannel(userId)
    },
    async putDmChannel(userId, channelId) {
      await base.putDmChannel(userId, channelId)
      dmExpires.set(userId, now() + RECORD_TTL_MS)
    },
    async putQuestion(question) {
      await base.putQuestion(question)
      const expiresAt = now() + RECORD_TTL_MS
      questionExpires.set(question.toolCallId, expiresAt)
      threadExpires.set(`${question.channel}:${question.ts}`, expiresAt)
    },
    async getQuestion(toolCallId) {
      if (!alive(questionExpires, toolCallId)) return undefined
      return base.getQuestion(toolCallId)
    },
    async listQuestions() {
      const all = await base.listQuestions()
      return all.filter((entry) => alive(questionExpires, entry.toolCallId))
    },
    async putSubmission(submission) {
      await base.putSubmission(submission)
      submissionExpires.set(submission.requestId, now() + PENDING_TTL_MS)
    },
    async takeSubmission(requestId) {
      if (!alive(submissionExpires, requestId)) return undefined
      submissionExpires.delete(requestId)
      return base.takeSubmission(requestId)
    },
    async putPendingReply(reply) {
      await base.putPendingReply(reply)
      pendingReplyExpires.set(reply.replyId, now() + PENDING_TTL_MS)
    },
    async getPendingReply(replyId) {
      if (!alive(pendingReplyExpires, replyId)) return undefined
      return base.getPendingReply(replyId)
    },
    async takePendingReply(replyId) {
      if (!alive(pendingReplyExpires, replyId)) return undefined
      pendingReplyExpires.delete(replyId)
      return base.takePendingReply(replyId)
    },
    async listPendingReplies(instanceId) {
      const all = await base.listPendingReplies(instanceId)
      return all.filter((entry) => alive(pendingReplyExpires, entry.replyId))
    },
    async putNotice(notice) {
      await base.putNotice(notice)
      const expiresAt = now() + RECORD_TTL_MS
      noticeExpires.set(notice.noticeId, expiresAt)
      threadExpires.set(`${notice.channel}:${notice.ts}`, expiresAt)
    },
    async getNotice(noticeId) {
      if (!alive(noticeExpires, noticeId)) return undefined
      return base.getNotice(noticeId)
    },
    async consumeNotice(noticeId, reply, at) {
      if (!alive(noticeExpires, noticeId)) return false
      const consumed = await base.consumeNotice(noticeId, reply, at)
      if (consumed) noticeExpires.set(noticeId, now() + RECORD_TTL_MS)
      return consumed
    },
    async getThreadOwner(channel, ts) {
      if (!alive(threadExpires, `${channel}:${ts}`)) return undefined
      return base.getThreadOwner(channel, ts)
    },
    async claimEvent(eventId) {
      if (alive(dedupeExpires, eventId)) return false
      dedupeExpires.set(eventId, now() + DEDUPE_TTL_MS)
      return true
    },
  }
}
