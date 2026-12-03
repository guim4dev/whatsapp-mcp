import fs from 'node:fs'
import path from 'node:path'
import type { Logger } from 'pino'
import { Ingestor, normalizeJid } from './ingest.js'
import type { Store } from '../db.js'

export type LinkState = 'awaiting_link' | 'connecting' | 'open' | 'logged_out'
export type DisconnectAction = 'reconnect' | 'restart' | 'relink' | 'stop'

/** Baileys DisconnectReason codes (copied so this module stays testable without the library). */
export const Disconnect = {
  connectionClosed: 428,
  connectionLost: 408,
  connectionReplaced: 440,
  loggedOut: 401,
  badSession: 500,
  restartRequired: 515,
  multideviceMismatch: 411,
  forbidden: 403,
  unavailableService: 503,
} as const

/**
 * Maps a close code to what we do next.
 * - loggedOut / multidevice mismatch: the link is gone; wipe the session. A new link needs a new window.
 * - connectionReplaced: another client took over this session; do not fight it in a loop.
 * - forbidden: the account was blocked; do not retry automatically.
 * - restartRequired: normal right after pairing; reconnect at once.
 * - anything else: transient; reconnect with backoff.
 */
export function classifyDisconnect(code: number | undefined): DisconnectAction {
  switch (code) {
    case Disconnect.loggedOut:
    case Disconnect.multideviceMismatch:
      return 'relink'
    case Disconnect.connectionReplaced:
    case Disconnect.forbidden:
      return 'stop'
    case Disconnect.restartRequired:
      return 'restart'
    default:
      return 'reconnect'
  }
}

export function backoffMs(attempt: number, random = Math.random): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6))
  return Math.round(base * (0.8 + 0.4 * random()))
}

/** Minimal surface of a Baileys socket that we use. Real sockets satisfy it; tests pass a fake. */
export type SocketLike = {
  ev: { on(event: string, fn: (arg: any) => void): void }
  user?: { id?: string; lid?: string; name?: string } | undefined
  end(err?: Error): void
  logout?(msg?: string): Promise<void>
  requestPairingCode(phone: string): Promise<string>
  sendMessage(jid: string, content: { text: string }): Promise<{ key?: { id?: string | null } } | undefined>
  groupMetadata(jid: string): Promise<{ id: string; subject?: string; owner?: string; desc?: string; size?: number; participants: { id: string; admin?: string | null }[] }>
  groupFetchAllParticipating?(): Promise<Record<string, any>>
}

export type AuthStateLike = {
  state: { creds: { registered?: boolean; me?: { id?: string } | null } & Record<string, any>; keys: any }
  saveCreds: () => Promise<void>
}

export type ConnectionDeps = {
  authDir: string
  store: Store
  log: Logger
  createSocket: (auth: AuthStateLike['state']) => SocketLike | Promise<SocketLike>
  loadAuth: (dir: string) => Promise<AuthStateLike>
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  now?: () => number
}

export const LINK_WINDOW_MS = 10 * 60_000
export const PAIRING_COOLDOWN_MS = 60_000
export const PAIRING_MAX_PER_WINDOW = 3

export class LinkError extends Error {}

/**
 * Owns the Baileys socket and the link lifecycle.
 * Without a saved session nothing connects until the owner opens a link window (/link/open);
 * the window closes by itself after LINK_WINDOW_MS. A logout never reopens a window automatically.
 * The first linked account is pinned: a different account is logged out and refused.
 */
export class WhatsAppConnection {
  state: LinkState = 'awaiting_link'
  qr: string | null = null
  me: { pn: string | null; lid: string | null; name: string | null } | null = null
  lastDisconnect: { code: number | null; action: DisconnectAction; at: number } | null = null
  stopped = false
  refused: 'account_mismatch' | null = null
  linkWindowUntil: number | null = null
  private pairingRequests: number[] = []
  private sock: SocketLike | null = null
  private attempt = 0
  private timer: unknown = null
  private windowTimer: unknown = null
  private readonly ingestor: Ingestor

  constructor(private readonly deps: ConnectionDeps) {
    this.ingestor = new Ingestor(deps.store, deps.log)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return (this.deps.setTimer ?? ((f, t) => setTimeout(f, t)))(fn, ms)
  }

  private clearTimer(t: unknown): void {
    if (t) (this.deps.clearTimer ?? ((x) => clearTimeout(x as NodeJS.Timeout)))(t)
  }

  get socket(): SocketLike | null {
    return this.state === 'open' ? this.sock : null
  }

  get linkWindowOpen(): boolean {
    return this.linkWindowUntil !== null && this.linkWindowUntil > this.now()
  }

  private hasSession(): boolean {
    const f = path.join(this.deps.authDir, 'creds.json')
    if (!fs.existsSync(f)) return false
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'))
      return !!(c.registered || c.me?.id)
    } catch {
      return false
    }
  }

  /** Boot: connects only when a session already exists. */
  async start(): Promise<void> {
    this.stopped = false
    fs.mkdirSync(this.deps.authDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(this.deps.authDir, 0o700)
    if (!this.hasSession() && !this.linkWindowOpen) {
      if (this.state !== 'logged_out') this.state = 'awaiting_link'
      this.deps.log.info({ state: this.state }, 'waiting_for_link_window')
      return
    }
    await this.connect()
  }

  private async connect(): Promise<void> {
    const auth = await this.deps.loadAuth(this.deps.authDir)
    const registered = !!(auth.state.creds.registered || auth.state.creds.me?.id)
    if (registered) this.state = 'connecting'
    const sock = await this.deps.createSocket(auth.state)
    this.sock = sock
    sock.ev.on('creds.update', () => {
      if (sock !== this.sock) return // never write creds of a dead socket (e.g. after a logout wipe)
      auth.saveCreds().catch((err) => this.deps.log.error({ err }, 'creds_save_failed'))
    })
    sock.ev.on('connection.update', (u: any) => this.onConnectionUpdate(sock, u))
    this.ingestor.bind({
      on: (event, fn) =>
        sock.ev.on(event, (arg) => {
          // Data from a refused (foreign) account is never stored.
          if (sock === this.sock && !this.refused) fn(arg)
        }),
    })
  }

  /** Opens a link window: starts a socket so WhatsApp hands us a QR / accepts a pairing code. */
  async openLinkWindow(): Promise<void> {
    if (this.state === 'open') throw new LinkError('already linked')
    if (this.hasSession() && this.sock) throw new LinkError('a session exists and is connecting')
    this.refused = null
    this.linkWindowUntil = this.now() + LINK_WINDOW_MS
    this.pairingRequests = []
    this.clearTimer(this.windowTimer)
    this.windowTimer = this.setTimer(() => this.closeLinkWindow('expired'), LINK_WINDOW_MS)
    this.deps.log.info({ state: this.state }, 'link_window_opened')
    if (!this.sock) await this.connect()
  }

  closeLinkWindow(reason: 'expired' | 'linked' | 'stopped'): void {
    this.clearTimer(this.windowTimer)
    this.windowTimer = null
    this.linkWindowUntil = null
    this.pairingRequests = []
    this.qr = null
    this.deps.log.info({ action: reason }, 'link_window_closed')
    if (reason === 'expired' && this.state !== 'open' && !this.hasSession()) {
      this.dropSocket()
    }
  }

  private dropSocket(): void {
    const s = this.sock
    this.sock = null
    try {
      s?.end(undefined)
    } catch {
      /* ignore */
    }
  }

  private onConnectionUpdate(sock: SocketLike, u: { connection?: string; qr?: string; lastDisconnect?: { error?: any } }): void {
    if (sock !== this.sock) return // stale socket
    if (u.qr) {
      // A QR is only kept while a window is open; otherwise it is discarded.
      if (this.linkWindowOpen && this.pairingRequests.length === 0) {
        this.qr = u.qr
        this.state = 'awaiting_link'
      } else if (!this.linkWindowOpen) {
        this.dropSocket()
        if (this.state !== 'logged_out') this.state = 'awaiting_link'
        return
      }
    }
    if (u.connection === 'connecting' && !this.qr && this.state !== 'logged_out') this.state = 'connecting'
    if (u.connection === 'open') this.onOpen(sock)
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode ?? u.lastDisconnect?.error?.statusCode
      this.onClose(typeof code === 'number' ? code : undefined)
    }
  }

  private onOpen(sock: SocketLike): void {
    const pn = normalizeJid(sock.user?.id)
    const lid = normalizeJid(sock.user?.lid)
    const pinned = this.deps.store.getMeta('account_pn')
    if (pinned && pn && pinned !== pn) {
      // A different account linked: refuse it, log it out, never mix its data with the pinned account.
      this.refused = 'account_mismatch'
      this.state = 'logged_out'
      this.qr = null
      this.deps.log.warn({ action: 'refuse' }, 'account_mismatch')
      this.closeLinkWindow('stopped')
      const logout = sock.logout?.('account mismatch')
      this.sock = null
      ;(logout ?? Promise.resolve()).catch(() => {}).finally(() => {
        try {
          sock.end(undefined)
        } catch {
          /* ignore */
        }
        this.wipeAuth()
      })
      return
    }
    if (!pinned && pn) this.deps.store.setMeta('account_pn', pn)
    this.state = 'open'
    this.qr = null
    this.attempt = 0
    this.refused = null
    this.me = { pn, lid, name: sock.user?.name ?? null }
    if (pn) this.deps.store.setMeta('me_pn', pn)
    if (lid) this.deps.store.setMeta('me_lid', lid)
    if (pn && lid) this.deps.store.setLidMapping(lid, pn)
    if (this.linkWindowUntil) this.closeLinkWindow('linked')
    this.deps.log.info({ state: 'open' }, 'whatsapp_open')
    this.refreshGroups(sock).catch((err) => this.deps.log.warn({ err }, 'group_refresh_failed'))
  }

  private async refreshGroups(sock: SocketLike): Promise<void> {
    if (!sock.groupFetchAllParticipating) return
    const all = await sock.groupFetchAllParticipating()
    if (sock !== this.sock) return
    this.ingestor.onGroups(Object.values(all))
  }

  private onClose(code: number | undefined): void {
    const action = classifyDisconnect(code)
    this.lastDisconnect = { code: code ?? null, action, at: this.now() }
    this.sock = null
    this.qr = null
    this.deps.log.warn({ code: code ?? null, action }, 'whatsapp_closed')
    if (this.stopped) return
    if (action === 'stop') {
      this.state = 'connecting'
      this.stopped = true
      return
    }
    if (action === 'relink') {
      this.wipeAuth()
      this.state = 'logged_out'
      this.me = null
      this.closeLinkWindow('stopped')
      return // no automatic new window: the owner opens one at /link
    }
    if (this.state !== 'awaiting_link') this.state = 'connecting'
    // Without a session and without an open window there is nothing to reconnect to.
    if (!this.hasSession() && !this.linkWindowOpen && action !== 'restart') {
      this.state = 'awaiting_link'
      return
    }
    this.schedule(action === 'restart' ? 0 : backoffMs(this.attempt++))
  }

  private schedule(ms: number): void {
    this.clearTimer(this.timer)
    this.timer = this.setTimer(() => {
      this.timer = null
      if (this.stopped || this.sock) return
      this.connect().catch((err) => {
        this.deps.log.error({ err }, 'reconnect_failed')
        this.schedule(backoffMs(this.attempt++))
      })
    }, ms)
  }

  /** Removes the session files. Only when WhatsApp says the device was logged out, or a foreign account linked. */
  private wipeAuth(): void {
    const dir = this.deps.authDir
    if (!fs.existsSync(dir)) return
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true })
  }

  async requestPairingCode(phone: string): Promise<string> {
    if (!this.linkWindowOpen) throw new LinkError('open a link window first')
    if (this.state === 'open') throw new LinkError('already linked')
    const digits = phone.replace(/\D/g, '')
    if (digits.length < 10 || digits.length > 15) throw new LinkError('invalid phone number')
    const now = this.now()
    const last = this.pairingRequests[this.pairingRequests.length - 1]
    if (last !== undefined && now - last < PAIRING_COOLDOWN_MS) throw new LinkError('wait a minute before asking for another code')
    if (this.pairingRequests.length >= PAIRING_MAX_PER_WINDOW) throw new LinkError('too many codes in this window; open a new window')
    if (!this.sock) throw new LinkError('socket not ready, try again in a few seconds')
    this.pairingRequests.push(now)
    const code = await this.sock.requestPairingCode(digits)
    this.qr = null // one active method at a time: the QR is dropped once a code is issued
    return code
  }

  stop(): void {
    this.stopped = true
    this.clearTimer(this.timer)
    this.clearTimer(this.windowTimer)
    this.dropSocket()
  }
}
