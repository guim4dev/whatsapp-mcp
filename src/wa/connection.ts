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
export const MAX_BUFFERED_EVENTS = 10_000

export class LinkError extends Error {}

/** The verified, live link: what an operation must still match when it completes. */
export type Binding = { generation: number; accountPn: string }

/**
 * Owns the Baileys socket and the link lifecycle.
 * - Without a saved session nothing connects until the owner opens a link window (/link/open);
 *   the window closes by itself after LINK_WINDOW_MS. A logout never reopens a window.
 * - Every socket has a generation. Callbacks and in-flight operations of an older generation are ignored.
 * - Data events are buffered until the socket's identity is verified against the pinned account;
 *   a foreign account is logged out and its buffered events are discarded unseen.
 */
export class WhatsAppConnection {
  state: LinkState = 'awaiting_link'
  qr: string | null = null
  me: { pn: string | null; lid: string | null; name: string | null } | null = null
  lastDisconnect: { code: number | null; action: DisconnectAction; at: number } | null = null
  stopped = false
  refused: 'account_mismatch' | null = null
  linkWindowUntil: number | null = null
  /** Incremented for every new socket and every window change; stale results compare against it. */
  generation = 0
  private windowGeneration = 0
  private verifiedGeneration = -1
  private pairingRequests: number[] = []
  private sock: SocketLike | null = null
  private connecting: Promise<void> | null = null
  private attempt = 0
  private timer: unknown = null
  private windowTimer: unknown = null
  private buffer: { event: string; arg: unknown; fn: (a: unknown) => void }[] = []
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

  /** The socket, only while open AND verified for the pinned account. */
  get socket(): SocketLike | null {
    return this.state === 'open' && this.verifiedGeneration === this.generation ? this.sock : null
  }

  /** Current verified binding, or null. Operations capture it and re-check it before acting. */
  binding(): Binding | null {
    const pn = this.deps.store.getMeta('account_pn')
    if (!this.socket || !pn || this.me?.pn !== pn) return null
    return { generation: this.generation, accountPn: pn }
  }

  /** True when `b` is still the live verified binding. */
  stillBound(b: Binding): boolean {
    const cur = this.binding()
    return !!cur && cur.generation === b.generation && cur.accountPn === b.accountPn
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

  /** At most one connect in flight. */
  private connect(): Promise<void> {
    if (this.connecting) return this.connecting
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async doConnect(): Promise<void> {
    const gen = ++this.generation
    this.buffer = []
    const auth = await this.deps.loadAuth(this.deps.authDir)
    if (gen !== this.generation || this.stopped) return
    const registered = !!(auth.state.creds.registered || auth.state.creds.me?.id)
    if (registered) this.state = 'connecting'
    const sock = await this.deps.createSocket(auth.state)
    if (gen !== this.generation || this.stopped) {
      try {
        sock.end(undefined)
      } catch {
        /* ignore */
      }
      return
    }
    this.sock = sock
    const live = () => sock === this.sock && gen === this.generation
    sock.ev.on('creds.update', () => {
      if (!live() || this.refused) return // never write creds of a dead or refused socket
      auth.saveCreds().catch((err) => this.deps.log.error({ err }, 'creds_save_failed'))
    })
    sock.ev.on('connection.update', (u: any) => {
      if (live()) this.onConnectionUpdate(sock, gen, u)
    })
    this.ingestor.bind({
      on: (event, fn) =>
        sock.ev.on(event, (arg) => {
          if (!live() || this.refused) return
          if (this.verifiedGeneration === gen) {
            fn(arg)
          } else if (this.buffer.length < MAX_BUFFERED_EVENTS) {
            // Not verified yet: hold the event until onOpen proves the identity.
            this.buffer.push({ event, arg, fn })
          } else {
            this.deps.log.warn({ count: this.buffer.length }, 'ingest_buffer_overflow')
          }
        }),
    })
  }

  /** Opens a link window: starts a socket so WhatsApp hands us a QR / accepts a pairing code. */
  async openLinkWindow(): Promise<void> {
    if (this.state === 'open') throw new LinkError('already linked')
    if (this.linkWindowOpen) throw new LinkError('a link window is already open')
    if (this.hasSession()) throw new LinkError('a saved session exists and is connecting')
    this.refused = null
    this.windowGeneration++
    this.linkWindowUntil = this.now() + LINK_WINDOW_MS
    this.pairingRequests = []
    this.clearTimer(this.windowTimer)
    const wg = this.windowGeneration
    this.windowTimer = this.setTimer(() => {
      if (wg === this.windowGeneration) this.closeLinkWindow('expired')
    }, LINK_WINDOW_MS)
    this.deps.log.info({ state: this.state }, 'link_window_opened')
    if (!this.sock) await this.connect()
  }

  closeLinkWindow(reason: 'expired' | 'linked' | 'stopped'): void {
    this.clearTimer(this.windowTimer)
    this.windowTimer = null
    this.windowGeneration++
    this.linkWindowUntil = null
    this.pairingRequests = []
    this.qr = null
    this.deps.log.info({ action: reason }, 'link_window_closed')
    if (reason === 'expired' && this.state !== 'open' && !this.hasSession()) {
      this.generation++ // invalidates the window socket and anything in flight on it
      this.dropSocket()
    }
  }

  private dropSocket(): void {
    const s = this.sock
    this.sock = null
    this.buffer = []
    try {
      s?.end(undefined)
    } catch {
      /* ignore */
    }
  }

  private onConnectionUpdate(sock: SocketLike, gen: number, u: { connection?: string; qr?: string; lastDisconnect?: { error?: any } }): void {
    if (u.qr) {
      // A QR is only kept while a window is open and no pairing code was issued.
      if (this.linkWindowOpen && this.pairingRequests.length === 0) {
        this.qr = u.qr
        this.state = 'awaiting_link'
      } else if (!this.linkWindowOpen) {
        this.generation++
        this.dropSocket()
        if (this.state !== 'logged_out') this.state = 'awaiting_link'
        return
      }
    }
    if (u.connection === 'connecting' && !this.qr && this.state !== 'logged_out') this.state = 'connecting'
    if (u.connection === 'open') this.onOpen(sock, gen)
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode ?? u.lastDisconnect?.error?.statusCode
      this.onClose(typeof code === 'number' ? code : undefined)
    }
  }

  private refuse(sock: SocketLike, evt: 'account_mismatch' | 'identity_missing'): void {
    this.buffer = [] // events of an unverified identity are discarded unseen
    this.generation++
    this.sock = null
    this.qr = null
    this.deps.log.warn({ action: 'refuse' }, evt)
    if (this.linkWindowUntil) this.closeLinkWindow('stopped')
    if (evt === 'account_mismatch') {
      this.refused = 'account_mismatch'
      this.state = 'logged_out'
      ;(sock.logout?.('account mismatch') ?? Promise.resolve())
        .catch(() => {})
        .finally(() => {
          try {
            sock.end(undefined)
          } catch {
            /* ignore */
          }
          this.wipeAuth()
        })
    } else {
      try {
        sock.end(undefined)
      } catch {
        /* ignore */
      }
      this.state = 'connecting'
      if (this.hasSession()) this.schedule(backoffMs(this.attempt++))
      else this.state = 'awaiting_link'
    }
  }

  private onOpen(sock: SocketLike, gen: number): void {
    const pn = normalizeJid(sock.user?.id)
    const lid = normalizeJid(sock.user?.lid)
    if (!pn || !pn.endsWith('@s.whatsapp.net')) {
      this.refuse(sock, 'identity_missing')
      return
    }
    const pinned = this.deps.store.getMeta('account_pn')
    if (pinned && pinned !== pn) {
      this.refuse(sock, 'account_mismatch')
      return
    }
    if (!pinned) this.deps.store.setMeta('account_pn', pn)
    this.state = 'open'
    this.qr = null
    this.attempt = 0
    this.refused = null
    this.me = { pn, lid, name: sock.user?.name ?? null }
    this.deps.store.setMeta('me_pn', pn)
    if (lid) {
      this.deps.store.setMeta('me_lid', lid)
      this.deps.store.setLidMapping(lid, pn)
    }
    if (this.linkWindowUntil) this.closeLinkWindow('linked')
    this.verifiedGeneration = gen
    const held = this.buffer
    this.buffer = []
    for (const e of held) {
      try {
        e.fn(e.arg)
      } catch {
        /* each handler already logs its own failure */
      }
    }
    this.deps.log.info({ state: 'open', count: held.length }, 'whatsapp_open')
    this.refreshGroups(sock, gen).catch((err) => this.deps.log.warn({ err }, 'group_refresh_failed'))
  }

  private async refreshGroups(sock: SocketLike, gen: number): Promise<void> {
    if (!sock.groupFetchAllParticipating) return
    const all = await sock.groupFetchAllParticipating()
    if (gen !== this.generation || this.verifiedGeneration !== gen) return
    this.ingestor.onGroups(Object.values(all))
  }

  private onClose(code: number | undefined): void {
    const action = classifyDisconnect(code)
    this.lastDisconnect = { code: code ?? null, action, at: this.now() }
    this.generation++
    this.sock = null
    this.qr = null
    this.buffer = []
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
      if (this.linkWindowUntil) this.closeLinkWindow('stopped')
      return // no automatic new window: the owner opens one at /link
    }
    // Without a session and without an open window there is nothing to reconnect to.
    if (!this.hasSession() && !this.linkWindowOpen && action !== 'restart') {
      this.state = 'awaiting_link'
      return
    }
    if (this.state !== 'awaiting_link') this.state = 'connecting'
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
    const sock = this.sock
    if (!sock) throw new LinkError('socket not ready, try again in a few seconds')
    const gen = this.generation
    const wg = this.windowGeneration
    this.pairingRequests.push(now)
    this.qr = null // one active method at a time: the QR is dropped once a code is requested
    const code = await sock.requestPairingCode(digits)
    // The window may have expired or the socket changed while we waited: the code is then worthless.
    if (gen !== this.generation || wg !== this.windowGeneration || sock !== this.sock || !this.linkWindowOpen) {
      throw new LinkError('the link window closed; open a new one')
    }
    return code
  }

  stop(): void {
    this.stopped = true
    this.generation++
    this.clearTimer(this.timer)
    this.clearTimer(this.windowTimer)
    this.dropSocket()
  }
}
