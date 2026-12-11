/**
 * The structured log both processes write: one JSON object per line, so a
 * missing DM can be followed from connect through session to post.
 *
 * A logger is told every secret it must never print. It replaces each one
 * wherever it appears, in every field, so no call site has to remember.
 */
export type LogLevel = "debug" | "info" | "warn" | "error"

export type LogFields = Record<string, unknown>

export interface LogLine extends LogFields {
  ts: string
  level: LogLevel
  event: string
}

export interface LogSink {
  write(line: LogLine): void
}

export interface Logger {
  debug(event: string, fields?: LogFields): void
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
  /** Every string in `value` with any registered secret replaced. */
  scrub(value: unknown): unknown
}

export interface LoggerOptions {
  /** Values that must never reach a line, such as the relay token. */
  secrets?: string[]
  sink?: LogSink
  now?: () => Date
  /** The process name a line carries, so both sides read the same file. */
  source?: string
}

export const REDACTED = "[redacted]"

export function createLogger(options: LoggerOptions = {}): Logger {
  const secrets = (options.secrets ?? []).filter((secret) => secret.length > 0)
  // Longest first, so a token that contains another secret is still fully cut.
  const ordered = [...secrets].sort((a, b) => b.length - a.length)
  const now = options.now ?? (() => new Date())
  const sink = options.sink ?? consoleSink

  const scrubString = (value: string): string => {
    let out = value
    for (const secret of ordered) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED)
    }
    return out
  }

  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return scrubString(value)
    if (Array.isArray(value)) return value.map(scrub)
    if (value instanceof Error) return scrubString(value.message)
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[scrubString(key)] = scrub(item)
      }
      return out
    }
    return value
  }

  const emit = (level: LogLevel, event: string, fields: LogFields = {}): void => {
    const line = {
      ...(scrub(fields) as LogFields),
      ts: now().toISOString(),
      level,
      event: scrubString(event),
      ...(options.source ? { source: options.source } : {}),
    } as LogLine
    sink.write(line)
  }

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
    scrub,
  }
}

const consoleSink: LogSink = {
  write(line) {
    console.log(JSON.stringify(line))
  },
}
