import { createLogger } from "@pi-slack-signal/core"
import { createRelay, type Relay } from "./relay.ts"
import { createLiveSlack } from "./slack-live.ts"
import { valkeyStore } from "./store-valkey.ts"

/** Everything the relay needs comes from the environment: one image, many hosts. */
export function relayEnv(env: Record<string, string | undefined> = process.env): {
  port: number
  token: string
  allowedUserId: string
  botToken: string
  appToken: string
  valkeyUrl: string
  valkeyDb: number
  /** Tokens an operator rotated away; a plugin presenting one is told `revoked`. */
  revokedTokens: string[]
} {
  const required = (key: string): string => {
    const value = env[key]?.trim()
    if (!value) throw new Error(`${key} is required`)
    return value
  }
  return {
    port: Number.parseInt(env.PORT?.trim() || "7777", 10),
    token: required("PISIG_TOKEN"),
    allowedUserId: required("PISIG_ALLOWED_USER"),
    botToken: required("SLACK_BOT_TOKEN"),
    appToken: required("SLACK_APP_TOKEN"),
    valkeyUrl: required("VALKEY_URL"),
    valkeyDb: Number.parseInt(env.VALKEY_DB?.trim() || "4", 10),
    revokedTokens: (env.PISIG_REVOKED_TOKENS ?? "")
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0),
  }
}

if (import.meta.main) {
  const env = relayEnv()
  const logger = createLogger({
    source: "relay",
    // A rotated token may still be presented by an old plugin, and it must not
    // reach a line either.
    secrets: [env.token, ...env.revokedTokens, env.botToken, env.appToken],
  })
  const store = valkeyStore({ url: env.valkeyUrl, db: env.valkeyDb })
  let relay: Relay | undefined
  const slack = createLiveSlack({
    botToken: env.botToken,
    appToken: env.appToken,
    allowedUserId: env.allowedUserId,
    logger,
    onInteraction: (interaction, ack) => relay?.handleInteraction(interaction, ack),
    onMessage: async (event) => {
      await relay?.handleMessageEvent(event)
    },
  })
  await slack.start()

  relay = createRelay({
    port: env.port,
    hostname: "0.0.0.0",
    token: env.token,
    revokedTokens: env.revokedTokens,
    allowedUserId: env.allowedUserId,
    store,
    slack,
    logger,
  })
  await relay.ready()
  logger.info("relay.ready", { url: relay.url })

  const stop = async (): Promise<void> => {
    logger.info("relay.stopping")
    await relay.close()
    await slack.close()
    process.exit(0)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
}
