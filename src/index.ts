import makeWASocket, { Browsers, makeCacheableSignalKeyStore, useMultiFileAuthState } from '@whiskeysockets/baileys'
import { loadConfig } from './config.js'
import { Store } from './db.js'
import { baileysLogger, createLogger } from './log.js'
import { createHttpServer } from './http/server.js'
import { createMcpServer } from './mcp/tools.js'
import { WhatsAppConnection } from './wa/connection.js'
import { SendGuard } from './wa/send.js'

// Session files and the database must never be readable by other users.
process.umask(0o077)

const config = loadConfig()
const log = createLogger(config.logLevel)
// Baileys logs carry protocol nodes and message payloads: only a fixed line per warn/error reaches our log.
const waLog = baileysLogger(log)

const store = new Store(config.dbPath)
const guard = new SendGuard(store, {
  allowSend: config.allowSend,
  allowlist: config.sendAllowlist,
  perMinute: config.sendRatePerMinute,
  perHour: config.sendRatePerHour,
  perDay: config.sendRatePerDay,
})

const conn = new WhatsAppConnection({
  authDir: config.authDir,
  store,
  log,
  loadAuth: (dir) => useMultiFileAuthState(dir),
  createSocket: (auth) =>
    makeWASocket({
      auth: { creds: auth.creds as any, keys: makeCacheableSignalKeyStore(auth.keys, waLog) },
      logger: waLog,
      browser: Browsers.macOS('Desktop'),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      shouldSyncHistoryMessage: () => true,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    }) as any,
})

const httpServer = createHttpServer({
  token: config.token,
  linkToken: config.linkToken,
  publicHost: config.publicHost,
  trustProxy: config.trustProxy,
  log,
  link: conn,
  createMcp: () => createMcpServer({ store, conn, guard, timeZone: config.timeZone }),
})

function prune() {
  if (config.retentionDays <= 0) return
  const removed = store.pruneOlderThan(Math.floor(Date.now() / 1000) - config.retentionDays * 86_400)
  if (removed) log.info({ removed }, 'retention_prune')
}
prune()
const pruneTimer = setInterval(prune, 24 * 3600 * 1000)
pruneTimer.unref()

httpServer.listen(config.port, '0.0.0.0', () => {
  log.info({ port: config.port, sendEnabled: config.allowSend }, 'listening')
})

conn.start().catch((err) => log.error({ err }, 'whatsapp_start_failed'))
process.on('uncaughtException', (err) => {
  log.fatal({ err }, 'uncaught_exception')
  process.exit(1)
})
process.on('unhandledRejection', (err) => log.error({ err: err instanceof Error ? err : new Error('rejection') }, 'unhandled_rejection'))

function shutdown(signal: string) {
  log.info({ signal }, 'shutting_down')
  conn.stop()
  httpServer.close()
  setTimeout(() => {
    store.close()
    process.exit(0)
  }, 500).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
