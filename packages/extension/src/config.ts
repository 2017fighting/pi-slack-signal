import { hostname } from "node:os"
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { createLogger, type LogLevel, type LogLine } from "@pi-slack-signal/core"

export const DEFAULT_NOTICE_CHARS = 2500
export const DEFAULT_DELAY_SECONDS = 30

/** The reachable relay and the credential it presents: both or neither. */
export interface SignalConfig {
  url: string
  token: string
}

/**
 * Where the pair came from, so `/signal:status` can say which source won. Each
 * value is read on its own, so one from each is a real, supported state.
 */
export type ConfigSource = "environment" | "file" | "mixed"

export type ConfigState =
  | { kind: "configured"; config: SignalConfig; source: ConfigSource; file?: string }
  /**
   * Nothing is mirrored and nothing is shown. `reason` is what a later status
   * command reports, so "silent" and "broken" never look the same.
   */
  | { kind: "unconfigured"; reason: string }

export type Environment = Record<string, string | undefined>

/**
 * The file that supplies what the environment does not. `PISIG_CONFIG` names
 * it; otherwise it is `pi-slack-signal.json` beside the extension's own state
 * file, which is `$PI_CODING_AGENT_DIR` (or `~/.pi/agent`) unless overridden.
 */
export function configFile(env: Environment = process.env): string {
  const override = env.PISIG_CONFIG?.trim()
  if (override) return override
  const state = stateFile(env)
  return `${dirname(state)}/pi-slack-signal.json`
}

/** The file's pair, or `undefined` when there is no readable file with both. */
function readConfigFile(path: string): Partial<SignalConfig> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object") return undefined
    return {
      ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
      ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
    }
  } catch {
    // No file, or one this build cannot read: the environment is all there is.
    return undefined
  }
}

/**
 * A missing pair disables the bridge silently: the user story is that an
 * installed-but-unconfigured package never changes how pi behaves. Each value
 * is read from the environment first and from the config file second, so one
 * variable can be overridden without losing the other.
 */
export function readConfig(env: Environment = process.env): ConfigState {
  const path = configFile(env)
  const file = readConfigFile(path)
  const envUrl = env.PISIG_URL?.trim()
  const envToken = env.PISIG_TOKEN?.trim()
  const url = envUrl || file?.url?.trim()
  const token = envToken || file?.token?.trim()
  // Each value knows where it came from; the pair is reported as whichever
  // source both came from, and as mixed when one came from each.
  const urlFrom: ConfigSource = envUrl ? "environment" : "file"
  const tokenFrom: ConfigSource = envToken ? "environment" : "file"
  const source: ConfigSource = urlFrom === tokenFrom ? urlFrom : "mixed"

  if (!url && !token) {
    return { kind: "unconfigured", reason: `PISIG_URL and PISIG_TOKEN are not set, and ${path} has neither` }
  }
  if (!url) return { kind: "unconfigured", reason: `PISIG_URL is not set, and ${path} has no url` }
  if (!token) return { kind: "unconfigured", reason: `PISIG_TOKEN is not set, and ${path} has no token` }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { kind: "unconfigured", reason: "PISIG_URL is not a URL" }
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return { kind: "unconfigured", reason: `PISIG_URL must be ws:// or wss:// (got ${parsed.protocol})` }
  }

  return { kind: "configured", config: { url, token }, source, file: path }
}

/** The relay's socket path, unless the URL already names one. */
export function socketUrl(url: string): string {
  const parsed = new URL(url)
  if (parsed.pathname === "" || parsed.pathname === "/") parsed.pathname = "/ext"
  return parsed.toString()
}

export function machineName(env: Environment = process.env): string {
  const configured = env.PISIG_MACHINE?.trim()
  return configured && configured.length > 0 ? configured : hostname()
}

/** The cap on a notice's text, and the default when the variable is unset. */
export function noticeChars(env: Environment = process.env): number {
  const raw = env.PISIG_NOTICE_CHARS?.trim()
  if (!raw) return DEFAULT_NOTICE_CHARS
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_NOTICE_CHARS
}

/** How long a questionnaire stays open in the terminal before mirroring to Slack. */
export function delayMs(env: Environment = process.env): number {
  const raw = env.PISIG_DELAY_SECONDS?.trim()
  if (!raw) return DEFAULT_DELAY_SECONDS * 1000
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1000) : DEFAULT_DELAY_SECONDS * 1000
}

export function isEnabled(env: Environment = process.env): boolean {
  return env.PISIG_ENABLED?.trim().toLowerCase() !== "false"
}

/**
 * The state a later status command reads. Written even when the extension is
 * doing nothing, because "off on purpose" and "broken" must be distinguishable
 * without reading the relay's logs.
 */
export interface SignalState {
  configured: boolean
  reason?: string
  sessionId?: string
  instanceId?: string
  connectedAt?: string
  updatedAt: string
}

export function stateFile(env: Environment = process.env): string {
  const override = env.PISIG_STATE_FILE?.trim()
  if (override) return override
  const dir = env.PI_CODING_AGENT_DIR?.trim() || defaultAgentDir(env)
  return `${dir}/pi-slack-signal-state.json`
}

function defaultAgentDir(env: Environment): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || "/tmp"
  return `${home}/.pi/agent`
}

export function writeState(state: SignalState, env: Environment = process.env): void {
  const path = stateFile(env)
  try {
    mkdirSync(dirname(path), { recursive: true })
    // The file is the current state, not a history: a status command reads one
    // object, so the last write wins.
    writeFileSync(path, `${JSON.stringify(state)}\n`)
  } catch {
    // A status file that cannot be written must never take a session down.
  }
}

/** The record a status command reads, or `undefined` before any session started. */
export function readState(env: Environment = process.env): SignalState | undefined {
  try {
    const raw = readFileSync(stateFile(env), "utf8").trim()
    return raw ? (JSON.parse(raw) as SignalState) : undefined
  } catch {
    return undefined
  }
}

export function fileSink(path: string) {
  return {
    write(line: LogLine): void {
      try {
        mkdirSync(dirname(path), { recursive: true })
        appendFileSync(path, `${JSON.stringify(line)}\n`)
      } catch {
        // Logging is best-effort by contract: it never breaks the session.
      }
    },
  }
}

export function extensionLogger(
  file: string,
  token: string | undefined,
  extra: { level?: LogLevel } = {},
): ReturnType<typeof createLogger> {
  return createLogger({
    source: "extension",
    secrets: token ? [token] : [],
    sink: fileSink(file),
  })
}
