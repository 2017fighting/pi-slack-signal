import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startHarness, waitUntil, type Harness } from "./harness.ts"

let harness: Harness | undefined
const others: Harness[] = []
const dirs: string[] = []

afterEach(async () => {
  await harness?.close()
  harness = undefined
  for (const other of others.splice(0)) await other.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The report `/signal:status` prints, which is where an operator reads the config decision. */
async function statusReport(h: Harness): Promise<string> {
  await h.commands.run("signal:status")
  return h
    .notifications()
    .map((note) => note.message)
    .join("\n")
}

/** The status record the extension keeps for an operator, read the way a tool would. */
function readStateFile(path: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(path, "utf8").trim()
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

describe("an unconfigured extension", () => {
  test("does nothing observable and records why", async () => {
    harness = await startHarness({ env: { PISIG_URL: undefined, PISIG_TOKEN: undefined } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.opens).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
    expect((await harness.health()).body.instances).toBe(0)

    const reason = harness
      .extensionLog()
      .find((line) => line.event === "signal.disabled")
    expect(reason?.reason).toContain("PISIG_URL")
    expect(reason?.reason).toContain("PISIG_TOKEN")
  })

  test("names the one variable that is missing when the other is set", async () => {
    harness = await startHarness({ env: { PISIG_TOKEN: undefined } })
    expect((await statusReport(harness)).toLowerCase()).toContain("unconfigured")
    expect(await statusReport(harness)).toContain("PISIG_TOKEN")
    expect(await statusReport(harness)).not.toContain("PISIG_URL is not set")

    harness = await startHarness({ env: { PISIG_URL: undefined } })
    expect(await statusReport(harness)).toContain("PISIG_URL")
    expect(await statusReport(harness)).not.toContain("PISIG_TOKEN is not set")
  })

  test("refuses a URL it cannot dial rather than half-connecting", async () => {
    for (const url of ["http://relay.example", "nonsense"]) {
      const rig = await startHarness({ env: { PISIG_URL: url } })
      try {
        rig.startSession("tui")
        await rig.settle({ text: "done" })
        await Bun.sleep(150)

        const report = await statusReport(rig)
        expect(report.toLowerCase()).toContain("unconfigured")
        expect(report).toContain("PISIG_URL")
        expect(rig.frames).toHaveLength(0)
        expect(rig.slack.posts).toHaveLength(0)
      } finally {
        await rig.close()
      }
    }
  })

  test("reports the socket path it will dial, and keeps a path that is already named", async () => {
    const bare = await startHarness({ env: { PISIG_URL: "ws://relay.example" } })
    try {
      expect(await statusReport(bare)).toContain("ws://relay.example/ext")
    } finally {
      await bare.close()
    }

    harness = await startHarness({ env: { PISIG_URL: "wss://relay.example/signal" } })
    expect(await statusReport(harness)).toContain("wss://relay.example/signal")
  })

  test("PISIG_ENABLED=false silences a configured extension", async () => {
    harness = await startHarness({ env: { PISIG_ENABLED: "false" } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
  })
})

describe("a session that is not a tui", () => {
  for (const mode of ["print", "json", "rpc"]) {
    test(`a ${mode} session connects nothing and posts nothing`, async () => {
      harness = await startHarness()
      harness.startSession(mode)
      await harness.settle({ text: "done" })
      await Bun.sleep(150)

      // No session of this kind can accept an external answer, so there is no
      // instance to mirror and no notice to send.
      expect(harness.frames.filter((f) => f.frame.type !== "relay.listening")).toHaveLength(0)
      expect(harness.slack.posts).toHaveLength(0)
      expect((await harness.health()).body.instances).toBe(0)
    })
  }
})

describe("the state record an operator reads", () => {
  test("holds one current object per session, not a growing log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-state-"))
    dirs.push(dir)
    const statePath = join(dir, "state.json")

    harness = await startHarness({ env: { PISIG_STATE_FILE: statePath } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const hello = harness.frames.find((f) => f.frame.type === "hello")!.frame as unknown as { instanceId: string }
    const state = readStateFile(statePath)
    expect(state).toMatchObject({ configured: true, instanceId: hello.instanceId, sessionId: harness.sessionId })

    // A second session rewriting the same record replaces it instead of appending.
    const second = harness.secondSession()
    second.startSession("tui")
    await waitUntil(
      () => readStateFile(statePath)?.instanceId === second.instanceId,
      "the second session's state record",
    )

    const lines = readFileSync(statePath, "utf8").split("\n").filter((line) => line.trim().length > 0)
    expect(lines).toHaveLength(1)
    expect(readStateFile(statePath)?.instanceId).toBe(second.instanceId)
  })

  test("carries the unconfigured reason so silent and broken never look the same", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-state-"))
    dirs.push(dir)
    const statePath = join(dir, "state.json")

    harness = await startHarness({ env: { PISIG_STATE_FILE: statePath, PISIG_URL: undefined, PISIG_TOKEN: undefined } })
    const state = readStateFile(statePath)
    expect(state?.configured).toBe(false)
    expect(String(state?.reason)).toContain("PISIG_URL")
  })
})
