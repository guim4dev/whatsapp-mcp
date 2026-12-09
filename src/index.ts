// FIRST import: silences console/stdout/stderr before any dependency (libsignal dumps session keys) loads.
import { flushStray, setStraySink } from './quiet.js'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import makeWASocket, { Browsers, BufferJSON, downloadMediaMessage, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, useMultiFileAuthState } from '@whiskeysockets/baileys'
import { loadConfig } from './config.js'
import { Store } from './db.js'
import { baileysLogger, createLogger } from './log.js'
import { createHttpServer } from './http/server.js'
import { createMcpServer } from './mcp/tools.js'
import { AntiBanGuard } from './wa/antiban.js'
import { WhatsAppConnection } from './wa/connection.js'
import { downloadPort } from './wa/media.js'
import { SendGuard } from './wa/send.js'

// Session files and the database must never be readable by other users.
process.umask(0o077)

const LEASE_STALE_MS = 30_000
const LEASE_BEAT_MS = 10_000

const config = loadConfig()
// Our logger writes to fd 1 directly (sonic-boom), bypassing the silenced process.stdout.write.
const log = createLogger(config.logLevel, pino.destination({ dest: 1, sync: true }))
setStraySink((kind, count) => log.warn({ mod: kind, count }, 'stray_output'))
// Baileys logs carry protocol nodes and message payloads: only a fixed line per warn/error reaches our log.
const waLog = baileysLogger(log)
const instanceId = randomUUID()

const store = new Store(config.dbPath)
let ownsVolume = false

/** Single source of truth for "this process owns the data volume": the socket factory, creds writes and sends use it. */
const owns = () => ownsVolume && store.holdsLease(instanceId, Date.now(), LEASE_STALE_MS)

const guard = new SendGuard(store, {
  allowSend: config.allowSend,
  allowlist: config.sendAllowlist,
  perMinute: config.sendRatePerMinute,
  perHour: config.sendRatePerHour,
  perDay: config.sendRatePerDay,
  isOwner: owns,
})

/** Folder that send_image reads from: <DATA_DIR>/outbox, created on first use (owner only). */
const outboxDir = (): string => {
  const dir = path.join(config.dataDir, 'outbox')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    if (fs.lstatSync(dir).isDirectory()) fs.chmodSync(dir, 0o700) // não segue symlink e corrige pasta já existente
  } catch {
    /* a pasta pode sumir entre o mkdir e o chmod: a leitura recusa depois */
  }
  return dir
}

const antiban = new AntiBanGuard({
  statePath: path.join(config.dataDir, 'antiban.json'),
  isOwner: owns,
  log,
})

// O WhatsApp fecha a conexão (428 connectionClosed) quando o app do WhatsApp Web está velho, e a versão
// embutida no Baileys envelhece. Pega a versão publicada (fetchLatestBaileysVersion) com cache de 5 min;
// sem rede, cai na versão embutida do Baileys passando `undefined`.
let versaoWA: { v: [number, number, number] | null; em: number } = { v: null, em: 0 }
async function versaoDoWhatsApp(): Promise<[number, number, number] | null> {
  const agora = Date.now()
  if (!versaoWA.v || agora - versaoWA.em > 5 * 60_000) {
    try {
      const { version } = await fetchLatestBaileysVersion()
      if (version) versaoWA = { v: version, em: agora }
    } catch {
      /* sem rede: usa a versão embutida do Baileys */
    }
  }
  return versaoWA.v
}

const conn = new WhatsAppConnection({
  authDir: config.authDir,
  store,
  log,
  ownsVolume: owns,
  antiban,
  loadAuth: async (dir) => {
    const auth = await useMultiFileAuthState(dir)
    return { state: auth.state, saveCreds: async () => {} }
  },
  serializeCreds: (creds) => JSON.stringify(creds, BufferJSON.replacer),
  createSocket: async (auth) => {
    const version = await versaoDoWhatsApp()
    return makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: auth.creds as any, keys: makeCacheableSignalKeyStore(auth.keys, waLog) },
      logger: waLog,
      browser: Browsers.macOS('Desktop'),
      // syncFullHistory: true fazia o WhatsApp terminar a conexão (428 "Connection Terminated") no pareamento
      // por código (reproduzido em 08/12 com o socket fora do serviço); com false o QR e o código funcionam.
      syncFullHistory: false,
      markOnlineOnConnect: false,
      shouldSyncHistoryMessage: () => true,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    }) as any
  },
})

/**
 * Downloads a received media message. Expired media is sent again only by downloadPort, and only when get_media allows it.
 * The Baileys type requires a reuploadRequest, so one is given that always refuses: Baileys never re-sends on its own.
 */
const mediaLog = pino({ level: 'silent' })
const refuseReupload = async () => {
  throw new Error('media is re-sent only by the download port, when get_media allows it')
}
const downloadMedia = downloadPort((msg) => downloadMediaMessage(msg, 'buffer', {}, { logger: mediaLog, reuploadRequest: refuseReupload }))

const httpServer = createHttpServer({
  token: config.token,
  linkToken: config.linkToken,
  publicHost: config.publicHost,
  proxySecret: config.proxySecret,
  localPort: config.publicHost ? null : config.port,
  log,
  link: conn,
  createMcp: () =>
    createMcpServer({
      store,
      conn,
      guard,
      antiban,
      timeZone: config.timeZone,
      outboxDir: outboxDir(),
      downloadMedia,
      mediaMaxBytes: config.mediaMaxBytes,
      mediaInlineMaxBytes: config.mediaInlineMaxBytes,
      allowGroupAdmin: config.allowGroupAdmin,
    }),
})

function prune() {
  if (config.retentionDays <= 0) return
  const removed = store.pruneOlderThan(Math.floor(Date.now() / 1000) - config.retentionDays * 86_400)
  if (removed) log.info({ removed }, 'retention_prune')
}
prune()
setInterval(prune, 24 * 3600 * 1000).unref()

httpServer.listen(config.port, config.host, () => {
  log.info({ port: config.port, host: config.host, sendEnabled: config.allowSend }, 'listening')
})

/**
 * Single owner of the data volume: only the instance holding the lease runs the WhatsApp socket and sends.
 * During a deploy hand-over the new instance waits until the old one releases (or its lease goes stale).
 */
function acquireAndStart() {
  if (store.acquireLease(instanceId, Date.now(), LEASE_STALE_MS)) {
    ownsVolume = true
    log.info({}, 'lease_acquired')
    antiban.load() // reads antiban.json only now: the lease is held and the socket has not started
    conn.start().catch((err) => log.error({ err }, 'whatsapp_start_failed'))
    const beat = setInterval(() => {
      if (!store.renewLease(instanceId, Date.now())) {
        ownsVolume = false
        clearInterval(beat)
        log.error({}, 'lease_lost')
        conn.stop()
        process.exit(1) // CapRover restarts us; the next boot waits for the lease again
      }
    }, LEASE_BEAT_MS)
    beat.unref()
    return
  }
  log.info({}, 'lease_waiting')
  setTimeout(acquireAndStart, 5_000).unref()
}
acquireAndStart()

process.on('uncaughtException', (err) => {
  log.fatal({ err }, 'uncaught_exception')
  process.exit(1)
})
process.on('unhandledRejection', (err) => log.error({ err: err instanceof Error ? err : new Error('rejection') }, 'unhandled_rejection'))

function shutdown(signal: string) {
  log.info({ signal }, 'shutting_down')
  flushStray()
  conn.stop()
  httpServer.close()
  if (ownsVolume) store.releaseLease(instanceId)
  ownsVolume = false
  setTimeout(() => {
    store.close()
    process.exit(0)
  }, 500).unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
