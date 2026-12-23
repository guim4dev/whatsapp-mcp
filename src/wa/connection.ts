import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import type { Logger } from 'pino'
import { Ingestor, normalizeJid } from './ingest.js'
import type { Store } from '../db.js'

export type LinkState = 'awaiting_link' | 'connecting' | 'open' | 'logged_out'
/**
 * What the saved creds mean (Baileys 7.2.4):
 * - none: nothing paired.
 * - provisional: requestPairingCode wrote creds.me or the link code was accepted
 *   (registered=true), but pair-success never delivered the signed device identity (creds.account).
 *   Never a session: it is wiped when its window ends, at boot, and when a new window opens.
 * - confirmed: pair-success happened (configureSuccessfulPairing sets creds.account and creds.me).
 */
export type SessionStatus = 'none' | 'provisional' | 'confirmed'

export function sessionStatus(creds: { me?: { id?: string } | null; account?: unknown; registered?: boolean; pairingCode?: string } | null | undefined): SessionStatus {
  if (!creds) return 'none'
  if (creds.account && creds.me?.id) return 'confirmed'
  if (creds.me?.id || creds.registered || creds.pairingCode) return 'provisional'
  return 'none'
}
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

/**
 * What a write sends. Media is a Buffer only: a URL, a path or an object does not type-check here,
 * and assertSafeContent refuses the same at runtime.
 */
export type WAContent =
  | { text: string; mentions?: string[] }
  | { image: Buffer; mimetype: string; caption?: string }
  | { video: Buffer; mimetype: string; caption?: string }
  | { audio: Buffer; mimetype: string; ptt?: boolean }
  | { document: Buffer; mimetype: string; fileName?: string; caption?: string }
  | { sticker: Buffer; mimetype?: string }

/** Minimal surface of a Baileys socket that we use. Real sockets satisfy it; tests pass a fake. */
export type SocketLike = {
  ev: { on(event: string, fn: (arg: any) => void): void }
  user?: { id?: string; lid?: string; name?: string } | undefined
  end(err?: Error): void
  logout?(msg?: string): Promise<void>
  requestPairingCode(phone: string): Promise<string>
  sendMessage(jid: string, content: WAContent, options?: { quoted?: any }): Promise<{ key?: { id?: string | null } } | undefined>
  groupMetadata(jid: string): Promise<{ id: string; subject?: string; owner?: string; desc?: string; size?: number; participants: { id: string; admin?: string | null; lid?: string | null; phoneNumber?: string | null }[] }>
  groupFetchAllParticipating?(): Promise<Record<string, any>>
  /** Optional calls for the tools that come later. The test fake records each call. */
  readMessages?(keys: any[]): Promise<unknown>
  chatModify?(mod: any, jid: string): Promise<unknown>
  profilePictureUrl?(jid: string, type?: 'image' | 'preview'): Promise<string | undefined>
  fetchStatus?(...jids: string[]): Promise<unknown>
  getBusinessProfile?(jid: string): Promise<unknown>
  sendPresenceUpdate?(type: string, jid?: string): Promise<unknown>
  groupCreate?(subject: string, participants: string[]): Promise<unknown>
  groupParticipantsUpdate?(jid: string, participants: string[], action: 'add' | 'remove' | 'promote' | 'demote'): Promise<unknown>
  updateMediaMessage?(msg: any): Promise<any>
}

export type AuthStateLike = {
  state: { creds: { registered?: boolean; me?: { id?: string } | null } & Record<string, any>; keys: any }
  saveCreds: () => Promise<void>
}

/** Anti-ban hooks. The connection depends on this shape only; without it the connection behaves as before. */
export type AntiBanPort = {
  onDisconnect(code: number | undefined): void
  onOpen(): void
  reconnectHint(code: number | undefined): number
  riskHigh(): boolean
}

export type ConnectionDeps = {
  authDir: string
  store: Store
  log: Logger
  createSocket: (auth: AuthStateLike['state']) => SocketLike | Promise<SocketLike>
  loadAuth: (dir: string) => Promise<AuthStateLike>
  /** True while this process holds the data-volume lease. Required for every socket, creds write and wipe. */
  ownsVolume: () => boolean
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  now?: () => number
  beforeCredsWrite?: () => Promise<void>
  serializeCreds?: (creds: Record<string, any>) => string
  removeAuthEntry?: (entry: string) => void
  antiban?: AntiBanPort
}

/**
 * Wraps the auth state handed to the socket: Baileys writes and deletes key files through keys.set
 * (the auth-state store and the signal store) outside creds.update. Every key read/write/clear requires the lease
 * AND the socket's generation; a socket of an older generation or of an instance that lost the lease cannot
 * touch the session files. A failed key write is dropped and logged only once it is no longer allowed;
 * while it is still allowed (ENOSPC, EIO) the error reaches Baileys.
 */
export function guardAuth(auth: AuthStateLike, allowed: () => boolean, onKeyWriteError?: (err: unknown) => void): AuthStateLike['state'] {
  const keys = auth.state.keys ?? {}
  const check = () => {
    if (!allowed()) throw new NotOwnerError()
  }
  const guarded: Record<string, unknown> = {
    get: async (type: string, ids: string[]) => {
      check()
      return keys.get(type, ids)
    },
    set: async (data: unknown) => {
      check()
      try { return await keys.set(data) } catch (err) {
        if (allowed()) throw err
        onKeyWriteError?.(err)
      }
    },
  }
  if (typeof keys.clear === 'function') {
    guarded.clear = async () => {
      check()
      return keys.clear()
    }
  }
  return { creds: auth.state.creds, keys: guarded }
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  fs.writeFileSync(tmp, content, { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
}

export const LINK_WINDOW_MS = 10 * 60_000
export const PAIRING_COOLDOWN_MS = 60_000
export const PAIRING_MAX_PER_WINDOW = 3
export const MAX_BUFFERED_EVENTS = 10_000
export const LOGOUT_TIMEOUT_MS = 5_000
/** Re-check period while the anti-ban risk holds a reconnect. */
export const RISK_RECHECK_MS = 300_000
/** An open socket without the pending-notifications signal for this long is reported as stalled. */
export const BACKLOG_STALLED_MS = 2 * 60_000
export type BacklogState = 'pending' | 'done' | 'stalled' | null

export class LinkError extends Error {}
/** This instance does not hold the data-volume lease: it must not touch the WhatsApp session. */
export class NotOwnerError extends LinkError {
  constructor() {
    super('this instance does not own the data volume (another instance is running); try again in a minute')
  }
}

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
  /** True while an anti-ban hold keeps an automatic reconnect waiting. */
  reconnectHeld = false
  /** Incremented for every new socket and every window change; stale results compare against it. */
  generation = 0
  private windowGeneration = 0
  private verifiedGeneration = -1
  private pairingRequests: number[] = []
  private sock: SocketLike | null = null
  private connecting: Promise<void> | null = null
  private connectingGeneration = -1
  private authorizedGen = -1
  private pendingSave: { gen: number; revoked: boolean; failed: boolean; outstanding: number; done: Promise<void>; finish: () => void } | null = null
  private cleanup: { gen: number; done: Promise<void>; failed: boolean } | null = null
  private persistedConfirmedGen = -1
  private attempt = 0
  private timer: unknown = null
  private windowTimer: unknown = null
  private backlogTimer: unknown = null
  private backlogDoneGen = -1
  private backlogStalledGen = -1
  private buffer: { event: string; arg: unknown; fn: (a: unknown) => void }[] = []
  /** Creds of the current socket (in memory; Baileys mutates them). */
  private creds: AuthStateLike['state']['creds'] | null = null
  private revocationPending = false
  /**
   * Generation whose confirmation we accepted: loaded confirmed from disk, or seen confirmed BEFORE the window's
   * absolute deadline. A confirmation that arrives after the deadline is never accepted, even if the timer
   * callback has not run yet.
   */
  private confirmedGen = -1
  private readonly ingestor: Ingestor

  constructor(private readonly deps: ConnectionDeps) {
    this.ingestor = new Ingestor(deps.store, deps.log, deps.now ?? Date.now)
  }

  /** In-memory receipt counters of the ingestor, which lives for the whole process (a reconnect does not reset them). */
  get receiving() {
    return this.ingestor.receiving
  }

  /**
   * Queue signal of the open socket: 'pending' while waiting for receivedPendingNotifications,
   * 'done' once Baileys reported it, 'stalled' after BACKLOG_STALLED_MS open without it, null when not open.
   */
  get backlog(): BacklogState {
    if (this.state !== 'open' || !this.socket) return null
    const gen = this.generation
    if (this.backlogDoneGen === gen) return 'done'
    if (this.backlogStalledGen === gen) return 'stalled'
    return 'pending'
  }

  private resetBacklog(): void {
    this.clearTimer(this.backlogTimer)
    this.backlogTimer = null
    this.backlogDoneGen = -1
    this.backlogStalledGen = -1
  }

  private markBacklogDone(gen: number): void {
    if (gen !== this.generation || this.backlogDoneGen === gen) return
    this.backlogDoneGen = gen
    this.clearTimer(this.backlogTimer)
    this.backlogTimer = null
    this.deps.log.info({}, 'backlog_done')
  }

  private scheduleBacklogCheck(gen: number): void {
    if (this.backlogDoneGen === gen) return
    this.clearTimer(this.backlogTimer)
    this.backlogTimer = this.setTimer(() => {
      this.backlogTimer = null
      if (gen !== this.generation || this.state !== 'open' || !this.socket || this.backlogDoneGen === gen || this.backlogStalledGen === gen) return
      this.backlogStalledGen = gen
      this.deps.log.warn({}, 'backlog_stalled')
    }, BACKLOG_STALLED_MS)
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

  private createEpoch(): string {
    const id = `${this.now()}-${randomBytes(8).toString('hex')}`
    const dir = path.join(this.deps.authDir, 'epochs', id)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.chmodSync(dir, 0o700)
    return id
  }

  /** Read only. The active epoch dir, or null when CURRENT is missing, invalid, points to nothing, or is revoked. */
  private activeEpochDir(): string | null {
    let id = ''
    try { id = fs.readFileSync(path.join(this.deps.authDir, 'CURRENT'), 'utf8').trim() } catch { return null }
    if (!/^[0-9]+-[a-f0-9]{16}$/.test(id)) return null
    const dir = path.join(this.deps.authDir, 'epochs', id)
    if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, 'REVOKED'))) return null
    return dir
  }

  /**
   * Owner only. Returns the active epoch dir. When none is usable, points CURRENT at a new empty epoch.
   * Then removes legacy root files and every other epoch. Throws NotOwnerError as soon as the lease is lost.
   */
  private ensureEpochDir(): string {
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    const active = this.activeEpochDir()
    if (active) {
      this.removeLegacyAuthFiles()
      this.collectOldEpochs(path.basename(active))
      if (!this.deps.ownsVolume()) throw new NotOwnerError()
      return active
    }
    const id = this.createEpoch()
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    atomicWrite(path.join(this.deps.authDir, 'CURRENT'), id)
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    this.removeLegacyAuthFiles()
    this.collectOldEpochs(id)
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    return path.join(this.deps.authDir, 'epochs', id)
  }

  /** Stops at once when the lease is lost. The caller checks the lease after this call. */
  private removeLegacyAuthFiles(): void {
    try {
      for (const name of fs.readdirSync(this.deps.authDir)) {
        if (name === 'CURRENT' || name === 'epochs') continue
        if (!this.deps.ownsVolume()) return
        const entry = path.join(this.deps.authDir, name)
        try {
          if (this.deps.removeAuthEntry) this.deps.removeAuthEntry(entry)
          else fs.rmSync(entry, { recursive: true, force: true })
        } catch (err) {
          this.deps.log.error({ err }, 'auth_gc_failed')
        }
      }
    } catch (err) {
      this.deps.log.error({ err }, 'auth_gc_failed')
    }
  }

  /** Stops at once when the lease is lost. The caller checks the lease after this call. */
  private collectOldEpochs(activeId: string): void {
    try {
      const epochsDir = path.join(this.deps.authDir, 'epochs')
      for (const id of fs.readdirSync(epochsDir)) {
        if (id === activeId) continue
        if (!this.deps.ownsVolume()) return
        const entry = path.join(epochsDir, id)
        try {
          if (this.deps.removeAuthEntry) this.deps.removeAuthEntry(entry)
          else fs.rmSync(entry, { recursive: true, force: true })
        } catch (err) {
          this.deps.log.error({ err }, 'auth_gc_failed')
        }
      }
    } catch (err) {
      this.deps.log.error({ err }, 'auth_gc_failed')
    }
  }

  private savedStatus(): SessionStatus {
    const dir = this.activeEpochDir()
    if (!dir) return 'none'
    const f = path.join(dir, 'creds.json')
    if (!fs.existsSync(f)) return 'none'
    try {
      return sessionStatus(JSON.parse(fs.readFileSync(f, 'utf8')))
    } catch {
      return 'provisional' // unreadable creds are not a session
    }
  }

  private confirmedMarkerMatches(): boolean {
    const dir = this.activeEpochDir()
    return dir !== null && this.confirmedMarkerMatchesAt(dir)
  }

  private confirmedMarkerMatchesAt(dir: string): boolean {
    try {
      const creds = JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8'))
      const marker = JSON.parse(fs.readFileSync(path.join(dir, 'confirmed.json'), 'utf8'))
      const accountHash = createHash('sha256').update(JSON.stringify(creds.account)).digest('hex')
      return sessionStatus(creds) === 'confirmed' && marker.id === creds.me.id && marker.accountHash === accountHash
    } catch { return false }
  }

  /** Only a CONFIRMED pairing is a session. */
  private hasSession(): boolean {
    return !this.revocationPending && !this.refused && !this.cleanup && this.savedStatus() === 'confirmed' && this.confirmedMarkerMatches()
  }

  private async retryRefusedCleanup(cleanup: { gen: number; done: Promise<void>; failed: boolean }): Promise<boolean> {
    await cleanup.done
    if (this.cleanup !== cleanup || !cleanup.failed) return this.cleanup === null
    try {
      if (!this.wipeAuth(cleanup.gen)) return false
      if (this.cleanup === cleanup) this.cleanup = null
      return true
    } catch (err) {
      this.deps.log.error({ err }, 'refused_cleanup_failed')
      return false
    }
  }

  private revokePendingSave(): void {
    if (this.pendingSave) {
      this.pendingSave.revoked = true
      this.pendingSave.finish()
    }
    this.pendingSave = null
  }

  /** Wipes creds that never became a session. Owner only. */
  private discardProvisional(): void {
    if ((this.savedStatus() === 'provisional' || (this.savedStatus() === 'confirmed' && !this.confirmedMarkerMatches())) && this.deps.ownsVolume()) {
      this.wipeAuth()
      this.deps.log.info({ action: 'expired' }, 'provisional_discarded')
    }
  }

  /** Boot: connects only when a CONFIRMED session exists and this instance owns the volume. */
  async start(): Promise<void> {
    this.stopped = false
    if (!this.deps.ownsVolume()) {
      this.deps.log.info({ state: this.state }, 'lease_waiting')
      return
    }
    if (this.revocationPending && !this.wipeAuth()) {
      this.state = 'logged_out'
      return
    }
    const cleanup = this.cleanup
    if (cleanup) {
      const wasFailed = cleanup.failed
      if (!wasFailed) await cleanup.done
      if (!wasFailed && this.cleanup === cleanup && cleanup.failed) {
        // A start already waiting on logout does not race a second cleanup against the refuser.
        this.state = 'logged_out'
        return
      }
      if (this.cleanup === cleanup && cleanup.failed && !(await this.retryRefusedCleanup(cleanup))) {
        this.state = 'logged_out'
        return
      }
    }
    try {
      this.ensureEpochDir()
    } catch (err) {
      if (!(err instanceof NotOwnerError)) throw err
      this.deps.log.info({ state: this.state }, 'lease_waiting')
      return
    }
    fs.mkdirSync(this.deps.authDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(this.deps.authDir, 0o700)
    // A restart ends any window: provisional creds left by it are not a session.
    if (!this.linkWindowOpen) this.discardProvisional()
    if (!this.hasSession() && !this.linkWindowOpen) {
      if (this.state !== 'logged_out') this.state = 'awaiting_link'
      this.deps.log.info({ state: this.state }, 'waiting_for_link_window')
      return
    }
    if (this.holdReconnect()) {
      this.schedule(RISK_RECHECK_MS)
      return
    }
    await this.connect()
  }

  /** At most one connect in flight. */
  private connect(): Promise<void> {
    const gen = this.generation
    if (this.connecting && this.connectingGeneration === gen) return this.connecting
    const previous = this.connecting
    const task = (async () => {
      if (previous) {
        await previous.catch((err) => this.deps.log.warn({ err }, 'stale_connect_failed'))
        if (gen !== this.generation) return
      }
      const pending = this.pendingSave
      if (pending) {
        await pending.done
        if (pending.revoked || pending.failed || !this.hasSession() || this.stopped || gen !== this.generation) {
          if (!this.hasSession() && !this.linkWindowOpen && this.state !== 'logged_out') this.state = 'awaiting_link'
          return
        }
      }
      const cleanup = this.cleanup
      if (cleanup) {
        await cleanup.done
        if (this.stopped || gen !== this.generation) return
        if (!this.hasSession() && !this.linkWindowOpen) {
          if (this.state !== 'logged_out') this.state = 'awaiting_link'
          return
        }
      }
      return this.doConnect()
    })().finally(() => {
      if (this.connecting === task) this.connecting = null
    })
    this.connecting = task
    this.connectingGeneration = gen
    return task
  }

  /**
   * THE ONLY place that loads the auth state or creates a socket. Ownership of the volume is checked before
   * loading, before creating and after creating (the lease can be lost across each await).
   * test/ownership-paths.test.ts fails if loadAuth/createSocket/saveCreds/wipe appear anywhere else.
   */
  private async openSocket(gen: number): Promise<{ sock: SocketLike; auth: AuthStateLike; epochDir: string } | null> {
    const current = () => gen === this.generation && !this.stopped && !this.revocationPending && this.deps.ownsVolume()
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    if (this.revocationPending) throw new LinkError('auth revocation could not be completed')
    const epochDir = this.ensureEpochDir()
    const auth = await this.deps.loadAuth(epochDir)
    if (!current()) return null
    const sock = await this.deps.createSocket(guardAuth(auth, current, (err) => this.deps.log.warn({ err }, 'auth_key_write_failed')))
    if (!current()) {
      try {
        sock.end(undefined)
      } catch {
        /* ignore */
      }
      return null
    }
    return { sock, auth, epochDir }
  }

  private async doConnect(): Promise<void> {
    const gen = ++this.generation
    this.resetBacklog()
    const windowGen = this.windowGeneration
    const deadline = this.linkWindowUntil
    this.buffer = []
    const opened = await this.openSocket(gen)
    if (!opened || gen !== this.generation || (deadline !== null && (windowGen !== this.windowGeneration || this.now() > deadline))) {
      if (opened) opened.sock.end(undefined)
      return
    }
    const { sock, auth, epochDir } = opened
    if (sessionStatus(auth.state.creds) === 'confirmed' && this.confirmedMarkerMatchesAt(epochDir)) {
      this.state = 'connecting'
      this.confirmedGen = gen
      this.authorizedGen = gen
      this.persistedConfirmedGen = gen
    }
    this.sock = sock
    this.creds = auth.state.creds
    const live = () => sock === this.sock && gen === this.generation
    let writes = Promise.resolve()
    let authorizedSave: { gen: number; revoked: boolean; failed: boolean; outstanding: number; done: Promise<void>; finish: () => void } | null = null
    const beginPendingSave = () => {
      let resolveDone!: () => void
      const done = new Promise<void>((resolve) => { resolveDone = resolve })
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        resolveDone()
      }
      authorizedSave = { gen, revoked: false, failed: false, outstanding: 0, done, finish }
      this.pendingSave = authorizedSave
    }
    sock.ev.on('creds.update', () => {
      // Never write creds of a dead, refused or foreign-owned socket, nor provisional creds outside a window.
      if (!live() || this.refused || !this.deps.ownsVolume()) return
      const status = sessionStatus(auth.state.creds)
      if (status === 'confirmed' && this.authorizedGen !== gen) {
        // The transition to confirmed must happen before the absolute deadline (clock check, not the timer).
        if (windowGen !== this.windowGeneration || deadline === null || this.now() > deadline || !this.linkWindowOpen) {
          this.deps.log.warn({ action: 'expired' }, 'pairing_unconfirmed')
          this.expirePending()
          return
        }
        this.confirmedGen = gen
        this.authorizedGen = gen
        beginPendingSave()
        this.state = 'connecting'
      }
      if (status !== 'confirmed' && !this.linkWindowOpen) return
      if (status === 'confirmed' && (!this.pendingSave || this.pendingSave.gen !== gen)) beginPendingSave()
      const saveForWrite = status === 'confirmed' ? authorizedSave : null
      if (saveForWrite) saveForWrite.outstanding++
      let writeTask!: Promise<void>
      writeTask = writes.then(async () => {
        if (this.deps.beforeCredsWrite) await this.deps.beforeCredsWrite()
        if (!this.deps.ownsVolume()) return
        const writeStatus = sessionStatus(auth.state.creds)
        if (writeStatus === 'confirmed') {
          const pending = this.pendingSave
          if (pending !== authorizedSave || !pending || pending.revoked || pending.failed || this.authorizedGen !== gen) return
        } else {
          if (!live() || !this.linkWindowOpen) return
        }
        const file = path.join(epochDir, 'creds.json')
        const snapshot = (this.deps.serializeCreds ?? ((creds) => JSON.stringify(creds, (key, value) => value instanceof Uint8Array ? { type: 'Buffer', data: Array.from(value) } : value)))(auth.state.creds)
        const tmp = `${file}.${process.pid}.${gen}.tmp`
        atomicWrite(file, snapshot)
        if (writeStatus === 'confirmed' && this.pendingSave === authorizedSave && !authorizedSave?.revoked) {
          const persistedCreds = JSON.parse(snapshot)
          const accountHash = createHash('sha256').update(JSON.stringify(persistedCreds.account)).digest('hex')
          const marker = JSON.stringify({ id: auth.state.creds.me?.id, accountHash })
          atomicWrite(path.join(epochDir, 'confirmed.json'), marker)
          this.persistedConfirmedGen = gen
        }
      }).catch((err) => {
        this.deps.log.error({ err }, 'creds_save_failed')
        if (saveForWrite) {
          saveForWrite.failed = true
          saveForWrite.finish()
        }
        if (this.authorizedGen === gen && !this.confirmedMarkerMatchesAt(epochDir)) {
          this.authorizedGen = -1
          this.confirmedGen = -1
          if (this.linkWindowUntil !== null) this.closeLinkWindow('stopped')
          if (this.sock === sock) this.dropSocket()
          if (this.state !== 'logged_out') this.state = 'awaiting_link'
        }
      }).finally(() => {
        if (saveForWrite) {
          saveForWrite.outstanding--
          if (saveForWrite.outstanding === 0) {
            saveForWrite.finish()
            if (this.pendingSave === saveForWrite) this.pendingSave = null
          }
        }
      })
      writes = writeTask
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
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
    if (this.revocationPending && !this.wipeAuth()) throw new LinkError('auth revocation could not be completed')
    if (this.pendingSave && !this.pendingSave.revoked) throw new LinkError('a confirmed link is being saved')
    const cleanup = this.cleanup
    if (cleanup) {
      if (!cleanup.failed) throw new LinkError('a refused link is being cleaned up')
      if (!(await this.retryRefusedCleanup(cleanup))) throw new LinkError('a refused link could not be cleaned up')
    }
    if (this.state === 'open') throw new LinkError('already linked')
    if (this.linkWindowOpen) throw new LinkError('a link window is already open')
    if (this.hasSession()) throw new LinkError('a saved session exists and is connecting')
    if (this.linkWindowUntil !== null) this.closeLinkWindow('expired')
    this.generation++
    this.dropSocket()
    this.discardProvisional()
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
    try {
      await this.connect()
    } catch (err) {
      if (wg === this.windowGeneration) {
        this.closeLinkWindow('stopped')
        this.dropSocket()
        if (this.state !== 'logged_out') this.state = 'awaiting_link'
      }
      throw err
    }
  }

  closeLinkWindow(reason: 'expired' | 'linked' | 'stopped'): void {
    this.clearTimer(this.windowTimer)
    this.windowTimer = null
    this.windowGeneration++
    this.linkWindowUntil = null
    this.pairingRequests = []
    this.qr = null
    this.deps.log.info({ action: reason }, 'link_window_closed')
    // Expiry without a confirmation accepted in time invalidates every pending link.
    const confirmed = this.hasSession() || this.confirmedGen === this.generation ||
      (this.pendingSave !== null && !this.pendingSave.revoked && !this.pendingSave.failed && this.pendingSave.gen === this.authorizedGen)
    if (reason === 'expired' && this.state !== 'open' && !confirmed && this.authorizedGen !== this.generation) this.expirePending()
  }

  /** Ends a pending link: new generation (old callbacks and key writes die), no socket, provisional creds wiped. */
  private expirePending(): void {
    if (this.authorizedGen === this.generation) return
    if (this.linkWindowUntil !== null) {
      this.clearTimer(this.windowTimer)
      this.windowTimer = null
      this.windowGeneration++
      this.linkWindowUntil = null
      this.pairingRequests = []
      this.qr = null
    }
    this.generation++
    this.dropSocket()
    this.discardProvisional()
    if (this.state !== 'logged_out') this.state = 'awaiting_link'
  }

  private dropSocket(): void {
    this.resetBacklog()
    const s = this.sock
    this.sock = null
    this.creds = null
    this.buffer = []
    try {
      s?.end(undefined)
    } catch {
      /* ignore */
    }
  }

  private onConnectionUpdate(sock: SocketLike, gen: number, u: { connection?: string; qr?: string; receivedPendingNotifications?: boolean; lastDisconnect?: { error?: any } }): void {
    if (u.receivedPendingNotifications === true) this.markBacklogDone(gen)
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

  private refuse(sock: SocketLike, evt: 'account_mismatch' | 'identity_missing' | 'pairing_unconfirmed', gen = this.generation): void {
    this.revokePendingSave()
    this.buffer = [] // events of an unverified identity are discarded unseen
    this.generation++
    this.resetBacklog()
    this.sock = null
    this.creds = null
    this.qr = null
    this.deps.log.warn({ action: 'refuse' }, evt)
    if (this.linkWindowUntil) this.closeLinkWindow('stopped')
    if (evt === 'account_mismatch') {
      this.refused = 'account_mismatch'
      this.state = 'logged_out'
      const cleanup = { gen, done: Promise.resolve(), failed: false }
      cleanup.done = (async () => {
        try {
          await new Promise<void>((resolve) => {
            let settled = false
            let timer: unknown
            const finish = () => {
              if (settled) return
              settled = true
              this.clearTimer(timer)
              resolve()
            }
            timer = this.setTimer(finish, LOGOUT_TIMEOUT_MS)
            try {
              Promise.resolve(sock.logout?.('account mismatch')).then(finish, finish)
            } catch {
              finish()
            }
          })
        } catch (err) {
          this.deps.log.warn({ err }, 'refused_logout_failed')
        } finally {
          try {
            sock.end(undefined)
          } catch {
            /* ignore */
          }
          try {
            if (!this.wipeAuth(gen)) throw new Error('auth revocation did not complete')
            if (this.cleanup === cleanup) this.cleanup = null
          } catch (err) {
            cleanup.failed = true
            this.deps.log.error({ err }, 'refused_cleanup_failed')
          }
        }
      })()
      this.cleanup = cleanup
    } else {
      try {
        sock.end(undefined)
      } catch {
        /* ignore */
      }
      this.state = 'connecting'
      if (this.hasSession()) this.schedule(backoffMs(this.attempt++))
      else {
        this.discardProvisional()
        this.state = 'awaiting_link'
      }
    }
  }

  private onOpen(sock: SocketLike, gen: number): void {
    // An open without a confirmed pairing (no creds.account) is not a link: refuse before pinning anything.
    if (this.confirmedGen !== gen || sessionStatus(this.creds) !== 'confirmed') {
      this.refuse(sock, 'pairing_unconfirmed')
      return
    }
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
    this.reconnectHeld = false
    this.deps.antiban?.onOpen()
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
    this.scheduleBacklogCheck(gen)
    this.refreshGroups(sock, gen).catch((err) => this.deps.log.warn({ err }, 'group_refresh_failed'))
  }

  private async refreshGroups(sock: SocketLike, gen: number): Promise<void> {
    if (!sock.groupFetchAllParticipating) return
    const all = await sock.groupFetchAllParticipating()
    if (gen !== this.generation || this.verifiedGeneration !== gen) return
    this.ingestor.onGroups(Object.values(all))
  }

  private onClose(code: number | undefined): void {
    this.deps.antiban?.onDisconnect(code)
    const action = classifyDisconnect(code)
    this.lastDisconnect = { code: code ?? null, action, at: this.now() }
    this.generation++
    this.resetBacklog()
    this.sock = null
    this.creds = null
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
      try {
        this.wipeAuth()
      } catch (err) {
        this.revocationPending = true
        this.deps.log.error({ err }, 'auth_revoke_failed')
      }
      this.state = 'logged_out'
      this.me = null
      if (this.linkWindowUntil) this.closeLinkWindow('stopped')
      return // no automatic new window: the owner opens one at /link
    }
    // Without a confirmed session and without an open window there is nothing to reconnect to (not even on 515).
    if (!this.hasSession() && !this.linkWindowOpen) {
      this.discardProvisional()
      this.state = 'awaiting_link'
      return
    }
    if (this.state !== 'awaiting_link') this.state = 'connecting'
    if (action === 'restart') this.schedule(0, false)
    else this.schedule(Math.max(backoffMs(this.attempt++), this.deps.antiban?.reconnectHint(code) ?? 0))
  }

  private schedule(ms: number, holdable = true): void {
    this.clearTimer(this.timer)
    this.timer = this.setTimer(() => {
      this.timer = null
      if (this.stopped || this.sock) return
      if (holdable && this.holdReconnect()) {
        this.schedule(RISK_RECHECK_MS)
        return
      }
      this.connect().catch((err) => {
        this.deps.log.error({ err }, 'reconnect_failed')
        if (err instanceof NotOwnerError) return // lease lost: index.ts exits; never retry without the lease
        this.schedule(backoffMs(this.attempt++))
      })
    }, ms)
  }

  /**
   * Anti-ban hold: no automatic reconnect while the risk is high, unless the link window is open.
   * Returns true when the reconnect must wait; the caller then schedules a re-check.
   */
  private holdReconnect(): boolean {
    const antiban = this.deps.antiban
    if (!antiban || this.linkWindowOpen || !antiban.riskHigh()) {
      this.reconnectHeld = false
      return false
    }
    if (this.state !== 'logged_out' && this.state !== 'awaiting_link') this.state = 'connecting'
    if (!this.reconnectHeld) this.deps.log.warn({ state: this.state }, 'reconnect_held')
    this.reconnectHeld = true
    return true
  }

  /** Removes the session files. Only when WhatsApp says the device was logged out, or a foreign account linked. */
  private wipeAuth(cleanupGen?: number): boolean {
    if (!this.deps.ownsVolume()) return false
    if (cleanupGen !== undefined && ((this.pendingSave && this.pendingSave.gen > cleanupGen) || this.persistedConfirmedGen > cleanupGen)) return false
    this.revocationPending = true
    this.revokePendingSave()
    try {
      const oldDir = this.ensureEpochDir()
      if (!this.deps.ownsVolume()) return false
      try {
        atomicWrite(path.join(oldDir, 'REVOKED'), 'revoked')
      } catch (err) {
        this.deps.log.error({ err }, 'auth_revoke_failed')
      }
      if (!this.deps.ownsVolume()) return false
      const newId = this.createEpoch()
      if (!this.deps.ownsVolume()) return false
      atomicWrite(path.join(this.deps.authDir, 'CURRENT'), newId)
      if (!this.deps.ownsVolume()) return false
      this.collectOldEpochs(newId)
      if (!this.deps.ownsVolume()) return false
      this.revocationPending = false
      return true
    } catch (err) {
      if (err instanceof NotOwnerError) return false
      this.deps.log.error({ err }, 'auth_revoke_failed')
      this.revocationPending = true
      return false
    }
  }

  async requestPairingCode(phone: string): Promise<string> {
    if (!this.deps.ownsVolume()) throw new NotOwnerError()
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
    if (gen !== this.generation || wg !== this.windowGeneration || sock !== this.sock || !this.linkWindowOpen || !this.deps.ownsVolume()) {
      throw new LinkError('the link window closed; open a new one')
    }
    return code
  }

  stop(): void {
    this.stopped = true
    this.generation++
    this.resetBacklog()
    this.clearTimer(this.timer)
    this.clearTimer(this.windowTimer)
    this.dropSocket()
  }
}
