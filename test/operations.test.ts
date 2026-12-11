import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"
import { startHarness, TEST_TOKEN, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"

let harness: Harness | undefined
const dirs: string[] = []

afterEach(async () => {
  await harness?.close()
  harness = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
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

/** Every notification the extension has made so far, as one searchable string. */
function statusText(h: Harness): string {
  return h.notifications().map((note) => note.message).join("\n")
}

describe("the session switch", () => {
  test("/signal:off stops mirroring for this session and /signal:on restores it", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // Mirroring: a questionnaire becomes a DM message and a settled run a notice.
    harness.openQuestion({ toolCallId: "call-on-1", questions: singleQuestion })
    await harness.waitForPosts(1)

    await harness.commands.run("signal:off")
    expect(harness.commands.has("signal:off")).toBe(true)

    // Nothing new reaches Slack while the session is off.
    harness.openQuestion({ toolCallId: "call-off-1", questions: singleQuestion })
    await harness.settle({ text: "while off" })
    await Bun.sleep(200)
    expect(harness.slack.posts).toHaveLength(1)

    await harness.commands.run("signal:on")

    // Restored: the next questionnaire is mirrored again.
    harness.openQuestion({ toolCallId: "call-on-2", questions: singleQuestion })
    await harness.waitForPosts(2)
    expect(harness.postTexts()[1]).toContain("Which database driver should we use?")
  })

  test("/signal:off leaves nothing answerable: a click on an existing message is refused", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    harness.openQuestion({ toolCallId: "call-off-2", questions: singleQuestion })
    await harness.waitForPosts(1)

    await harness.commands.run("signal:off")
    // The relay learns from `session.end` that nothing of this instance is
    // answerable any more, so the message is edited before any click arrives.
    await harness.waitForUpdates(1)
    expect(harness.updateTexts()[0]).toContain("Session ended")

    const click = await harness.clickAnswer(0)
    expect(click.acked).toBe(true)
    // The modal is the only answer path, and it never opens for a message whose
    // session ended.
    expect(harness.slack.modals).toHaveLength(0)
    await harness.waitForEphemerals(1)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")
  })

  test("a new session starts from the configured default, not from the last session's switch", async () => {
    // pi reloads extensions per session (docs/extensions.md), so a new session is
    // a fresh signal built from `PISIG_ENABLED`, and this session's switch is gone.
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.commands.run("signal:off")
    await waitUntil(() => !harness!.signal().connected, "the plugin socket to close")

    const next = harness.secondSession()
    next.startSession("tui")
    await waitUntil(() => next.signal().connected, "the new session to connect")
    next.openQuestion({ toolCallId: "call-new-session", questions: singleQuestion })
    await harness.waitForPosts(1)
  })

  test("PISIG_ENABLED=false is the configured default a new session starts from", async () => {
    harness = await startHarness({ env: { PISIG_ENABLED: "false", PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.commands.run("signal:status")
    expect(statusText(harness).toLowerCase()).toContain("off")

    // `on` deliberately overrides the configured default for this session only.
    await harness.commands.run("signal:on")
    await waitUntil(() => harness!.signal().connected, "the opted-in session to connect")
    harness.openQuestion({ toolCallId: "call-enabled-1", questions: singleQuestion })
    await harness.waitForPosts(1)
  })
})

describe("/signal:status", () => {
  test("reports an unconfigured bridge with the reason, and still answers", async () => {
    harness = await startHarness({ env: { PISIG_URL: undefined, PISIG_TOKEN: undefined } })
    await harness.commands.run("signal:status")

    const text = statusText(harness)
    expect(text.toLowerCase()).toContain("unconfigured")
    expect(text).toContain("PISIG_URL")
  })

  test("reports the connected bridge with the token redacted, its ids and the last frame acknowledged", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.commands.run("signal:status")

    const text = statusText(harness)
    expect(text).toContain("connected")
    expect(text).toContain("ws://")
    expect(text).toContain("dev-box")
    expect(text).toContain(harness.signal().instanceId)
    expect(text).toContain(harness.shortSessionId)
    // The URL and the token are reported, never the token itself.
    expect(text).not.toContain(TEST_TOKEN)
    expect(text.toLowerCase()).toContain("redacted")
    expect(text).toContain("hello.ok")
  })

  test("reports a stale bridge once the connection is gone", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.relay.close()
    await waitUntil(() => !harness!.signal().connected, "the socket to close")

    await harness.commands.run("signal:status")
    const text = statusText(harness).toLowerCase()
    expect(text).toContain("stale")
    expect(text).not.toContain(TEST_TOKEN)
  })
})

describe("a config file", () => {
  test("supplies the pair the environment does not, and status names its path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-config-"))
    dirs.push(dir)
    const configPath = join(dir, "pi-slack-signal.json")
    writeFileSync(configPath, JSON.stringify({ url: "ws://relay.example:7777", token: "tok_from_file" }))

    harness = await startHarness({ env: { PISIG_URL: undefined, PISIG_TOKEN: undefined, PISIG_CONFIG: configPath } })
    await harness.commands.run("signal:status")

    const text = statusText(harness)
    expect(text).toContain("configured")
    expect(text).toContain(configPath)
    expect(text).not.toContain("tok_from_file")
    // The URL from the file is the one reported.
    expect(text).toContain("relay.example")
  })

  test("a file-only pair really connects and posts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-config-"))
    dirs.push(dir)
    const configPath = join(dir, "pi-slack-signal.json")
    // The relay's own URL is only known after it starts, so the file is written
    // once the harness exists and the signal is rebuilt for the session.
    harness = await startHarness({
      env: { PISIG_URL: undefined, PISIG_TOKEN: undefined, PISIG_CONFIG: configPath, PISIG_DELAY_SECONDS: "0.02" },
    })
    writeFileSync(configPath, JSON.stringify({ url: harness.relay.url, token: TEST_TOKEN }))

    const fromFile = harness.secondSession()
    fromFile.startSession("tui")
    await waitUntil(() => fromFile.signal().connected, "the file-configured session to connect")
    fromFile.openQuestion({ toolCallId: "call-file-only", questions: singleQuestion })
    await harness.waitForPosts(1)
  })

  test("names a pair that came from each source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-config-"))
    dirs.push(dir)
    const configPath = join(dir, "pi-slack-signal.json")
    writeFileSync(configPath, JSON.stringify({ token: TEST_TOKEN }))

    // The URL from the environment, the token from the file: a supported state,
    // and the report says so rather than claiming one source for both.
    harness = await startHarness({ env: { PISIG_CONFIG: configPath, PISIG_TOKEN: undefined } })
    await harness.commands.run("signal:status")

    const text = statusText(harness)
    expect(text).toContain("configured: yes (from mixed")
    expect(text).not.toContain(TEST_TOKEN)
  })

  test("environment variables win over the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-config-"))
    dirs.push(dir)
    const configPath = join(dir, "pi-slack-signal.json")
    writeFileSync(configPath, JSON.stringify({ url: "ws://from-file.example", token: "tok_from_file" }))

    harness = await startHarness({ env: { PISIG_CONFIG: configPath } })
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.commands.run("signal:status")

    const text = statusText(harness)
    expect(text).toContain(harness.relay.url)
    expect(text).not.toContain("from-file.example")
  })
})

describe("a rotated token", () => {
  test("the relay closes with revoked, the plugin stops mirroring and status names the reason", async () => {
    harness = await startHarness({
      env: { PISIG_TOKEN: "old-rotated-token", PISIG_DELAY_SECONDS: "0.02" },
      relayToken: "the-new-token",
      revokedTokens: ["old-rotated-token"],
    })
    harness.startSession("tui")

    await waitUntil(() => harness!.frames.some((f) => f.frame.type === "revoked"), "the revoked frame")
    const revoked = harness.frames.find((f) => f.frame.type === "revoked")!.frame as unknown as Record<string, unknown>
    expect(revoked).toMatchObject({ v: FRAME_VERSION, type: "revoked", reason: "token_rotated" })

    await harness.settle({ text: "after the rotation" })
    await Bun.sleep(200)
    expect(harness.slack.posts).toHaveLength(0)

    await harness.commands.run("signal:status")
    const text = statusText(harness).toLowerCase()
    expect(text).toContain("revoked")
    expect(text).not.toContain("old-rotated-token")
  })

  test("a credential the relay refuses stops the retries, and status says so", async () => {
    harness = await startHarness({ env: { PISIG_TOKEN: "wrong-token-value" } })
    harness.startSession("tui")
    await Bun.sleep(300)
    const hellos = harness.frames.filter((f) => f.frame.type === "hello").length
    // One hello, then silence: retrying a refused credential only burns connections.
    await Bun.sleep(1_400)
    expect(harness.frames.filter((f) => f.frame.type === "hello")).toHaveLength(hellos)

    await harness.commands.run("signal:status")
    expect(statusText(harness).toLowerCase()).toContain("unauthorized")
    expect(statusText(harness)).not.toContain("wrong-token-value")
  })
})

describe("/healthz", () => {
  test("answers with liveness, version and a Valkey ping", async () => {
    harness = await startHarness()
    const response = await fetch(new URL("/healthz", harness.relay.url.replace(/^ws/, "http")))
    expect(response.status).toBe(200)

    const body = (await response.json()) as Record<string, unknown>
    expect(body.status).toBe("ok")
    expect(body.version).toBe("0.1.0")
    expect(body.valkey).toBe("ok")
    expect(typeof body.uptimeSeconds).toBe("number")
  })

  test("reports a Valkey that does not answer", async () => {
    harness = await startHarness({ storePing: false })
    const response = await fetch(new URL("/healthz", harness.relay.url.replace(/^ws/, "http")))
    expect(response.status).toBe(503)

    const body = (await response.json()) as Record<string, unknown>
    expect(body.status).toBe("degraded")
    expect(body.valkey).toBe("down")
    // Liveness and version are still answered: the probe must say what is wrong.
    expect(body.version).toBe("0.1.0")
  })
})

describe("structured logs", () => {
  test("one line per transition, and no token on any line", async () => {
    harness = await startHarness({
      env: { PISIG_DELAY_SECONDS: "0.02" },
      relayHeartbeatMs: 60,
      retry: { attempts: 2, baseBackoffMs: 1, maxBackoffMs: 2 },
    })
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "the run" })
    await harness.waitForPosts(1)

    // retry: a Slack call that is rate-limited once.
    harness.slack.failNextPost({ times: 1, retryAfterMs: 1 })
    harness.openQuestion({ toolCallId: "call-log-1", questions: singleQuestion })
    await harness.waitForPosts(2)
    await harness.clickAnswer(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)

    // answer out / verdict / edit happened above; reply below.
    await harness.replyToMessage("keep going")
    await harness.waitForUpdates(2)

    // dedupe hit: the same Slack envelope delivered twice.
    const post = harness.slack.posts[0]!
    const reply = {
      channel: post.channel,
      ts: "17.000300",
      threadTs: post.ts,
      userId: "U0ALLOWLIST",
      text: "twice",
      eventId: "Ev-operations-1",
    }
    await harness.relay.handleMessageEvent(reply)
    await harness.relay.handleMessageEvent(reply)

    // expire: a pending question whose session ends.
    harness.openQuestion({ toolCallId: "call-log-expire", questions: singleQuestion })
    await harness.waitForPosts(3)
    harness.endSession()
    await harness.waitForUpdates(3)

    const relayEvents = harness.logLines.map((line) => line.event)
    const extensionEvents = harness.extensionLog().map((line) => line.event)
    expect(relayEvents).toContain("connect")
    expect(relayEvents).toContain("session")
    expect(relayEvents).toContain("post")
    expect(relayEvents).toContain("ask.post")
    // answer out (relay) and in (plugin), verdict, edit: one line each, on its side.
    expect(relayEvents).toContain("ask.answer")
    expect(extensionEvents).toContain("ask.answer")
    expect(relayEvents).toContain("ask.verdict")
    expect(relayEvents).toContain("ask.edit")
    expect(relayEvents).toContain("reply.accepted")
    expect(relayEvents).toContain("ask.expire")
    expect(relayEvents).toContain("slack.retry")
    expect(relayEvents).toContain("slack.dedupe")

    const allLines = JSON.stringify([...harness.logLines, ...harness.extensionLog()])
    expect(allLines).not.toContain(TEST_TOKEN)
  })
})
