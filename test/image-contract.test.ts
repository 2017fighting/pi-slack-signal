/**
 * The image's start contract, verified without a container: the relay binary is
 * built by the same script the Dockerfile runs, then started with exactly the
 * environment the deployment sets.
 *
 * Slack is never asked a real question: the two Slack variables are
 * placeholders, so Socket Mode refuses them. The refusal is the expected
 * outcome and is what the last assertion reads: the relay has to say Slack
 * failed, rather than letting a bad Slack token look like a bad Valkey URL. A
 * missing variable must stop the process before it logs anything.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REQUIRED = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_USER_ID", "PISIG_TOKEN", "VALKEY_URL"] as const

/** Values that appear on no log line; the scrubber is what this checks. */
const SENTINELS = {
  SLACK_BOT_TOKEN: "xoxb-test-bot-token-cc",
  SLACK_APP_TOKEN: "xapp-not-a-real-app-token",
  PISIG_TOKEN: "tok_not_a_real_relay_token",
}

let dir: string
let relay: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "pisig-image-"))
  relay = join(dir, "relay")
  const built = Bun.spawnSync([process.execPath, "scripts/build-relay.ts"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, OUT: relay },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (built.exitCode !== 0) throw new Error(`relay build failed: ${built.stderr.toString()}`)
}, 120_000)

const started: Started[] = []

afterAll(async () => {
  for (const entry of started.splice(0)) await entry.stop()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** The five variables the deployment sets, and nothing else. */
function imageEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {
    SLACK_BOT_TOKEN: SENTINELS.SLACK_BOT_TOKEN,
    SLACK_APP_TOKEN: SENTINELS.SLACK_APP_TOKEN,
    SLACK_USER_ID: "U0ALLOWLIST",
    PISIG_TOKEN: SENTINELS.PISIG_TOKEN,
    VALKEY_URL: "redis://127.0.0.1:1",
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

interface Started {
  child: ChildProcess
  lines: Array<Record<string, unknown>>
  stderr: () => string
  /** The first log line whose `event` matches; rejects on timeout or early exit. */
  waitFor(event: string, timeoutMs?: number): Promise<Record<string, unknown>>
  exit: Promise<number | null>
  stop(): Promise<void>
}

/** Start the image's entrypoint, with exactly the environment handed in. */
function startEntrypoint(env: Record<string, string>): Started {
  const child = spawn(relay, [], {
    // A clean environment: nothing the test runner carries may leak in.
    env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const lines: Array<Record<string, unknown>> = []
  const waiters: Array<{ event: string; settle: (error?: Error, line?: Record<string, unknown>) => void }> = []
  let buffered = ""
  let stderrText = ""
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))

  child.stdout?.on("data", (chunk: Buffer) => {
    buffered += chunk.toString()
    let index = buffered.indexOf("\n")
    while (index !== -1) {
      const raw = buffered.slice(0, index).trim()
      buffered = buffered.slice(index + 1)
      if (raw.length > 0) {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          lines.push(parsed)
          for (const waiter of [...waiters]) {
            if (waiter.event !== parsed.event) continue
            waiters.splice(waiters.indexOf(waiter), 1)
            waiter.settle(undefined, parsed)
          }
        } catch {
          // Not a log line: the contract is one JSON object per line, and the
          // per-line type check below fails the test if a plain line appears.
        }
      }
      index = buffered.indexOf("\n")
    }
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString()
  })
  const exit = exited.then((code) => {
    for (const waiter of waiters.splice(0)) {
      waiter.settle(new Error(`the relay exited (code ${code}) before "${waiter.event}"; stderr: ${stderrText.trim()}`))
    }
    return code
  })

  return {
    child,
    lines,
    stderr: () => stderrText,
    waitFor(event, timeoutMs = 10_000) {
      const found = lines.find((line) => line.event === event)
      if (found) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.event === event)
          if (index !== -1) waiters.splice(index, 1)
          reject(new Error(`timed out waiting for "${event}"; saw ${lines.map((line) => String(line.event)).join(", ")}`))
        }, timeoutMs)
        waiters.push({
          event,
          settle: (error, line) => {
            clearTimeout(timer)
            if (error) reject(error)
            else resolve(line!)
          },
        })
      })
    },
    exit,
    async stop() {
      child.kill("SIGTERM")
      await exited
    },
  }
}

/** A port nothing else holds, so two cases never collide. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") })
  const port = probe.port
  await probe.stop(true)
  if (port === undefined) throw new Error("no free port")
  return port
}

describe("the image's start contract", () => {
  test("starts from those five variables, answers /healthz without Slack, and names a refused Socket Mode", async () => {
    const port = await freePort()
    const run = startEntrypoint(imageEnv({ PORT: String(port) }))
    started.push(run)

    // Listening first: Slack has not been reached yet.
    const listening = await run.waitFor("relay.listening")
    expect(listening.port).toBe(port)

    // The probe answers on its own. `VALKEY_URL` names no server here, so a
    // degraded relay is what it reports — and it answers anyway.
    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    const body = (await response.json()) as Record<string, unknown>
    expect(response.status).toBe(503)
    expect(body.valkey).toBe("down")
    expect(body.version).toBe("0.1.0")

    // A bad Slack app token is Slack's failure, named as such, and the process
    // stays up so a platform restarts it for the right reason and no other.
    const failed = await run.waitFor("slack.socket_mode_failed")
    expect(failed.reason).toBe("invalid_auth")
    expect(run.child.exitCode).toBeNull()

    // One JSON object per line, and no line carries a token.
    for (const line of run.lines) expect(typeof line.ts).toBe("string")
    const all = JSON.stringify(run.lines)
    for (const sentinel of Object.values(SENTINELS)) expect(all).not.toContain(sentinel)
  }, 40_000)

  test("refuses to start, naming the variable, when any required one is absent", async () => {
    for (const missing of REQUIRED) {
      const run = startEntrypoint(imageEnv({ [missing]: undefined }))
      const code = await run.exit
      expect(code).toBe(1)
      expect(run.stderr()).toContain(`${missing} is required`)
      // Nothing was logged: it never got as far as being a relay.
      expect(run.lines).toHaveLength(0)
    }
  }, 40_000)

  test("needs no sixth variable: the port has a default", async () => {
    const run = startEntrypoint(imageEnv())
    started.push(run)
    const listening = await run.waitFor("relay.listening")
    expect(listening.port).toBe(7777)
  }, 40_000)
})
