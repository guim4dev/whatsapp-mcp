import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BACKLOG_STALLED_MS, Disconnect, LINK_WINDOW_MS, LOGOUT_TIMEOUT_MS, NotOwnerError, WhatsAppConnection, backoffMs, classifyDisconnect, sessionStatus } from '../src/wa/connection.js'
import { Store } from '../src/db.js'
import { BufferJSON } from '@whiskeysockets/baileys'
import { ALICE_PN, CONFIRMED_CREDS, FakeSocket, OWNER_PN, PROVISIONAL_CREDS, STRANGER_PN, captureLogger, deferred, fakeAuth, memStore, tmpDir } from './fakes.js'

function setup(opts: { registered?: boolean; creds?: object; owner?: boolean; owns?: () => boolean; authDir?: string; initialize?: boolean; beforeCredsWrite?: () => Promise<void>; beforeKeyWrite?: () => Promise<void>; loadAuth?: (dir: string) => Promise<any>; createSocket?: (auth: any) => FakeSocket | Promise<FakeSocket>; serializeCreds?: (creds: Record<string, any>) => string; removeAuthEntry?: (file: string) => void } = {}) {
  const dir = tmpDir()
  const authDir = opts.authDir ?? path.join(dir, 'auth')
  const store = memStore()
  const sockets: FakeSocket[] = []
  const timers: { fn: () => void; ms: number }[] = []
  let now = 1_700_000_000_000
  const creds = opts.creds ?? (opts.registered ? CONFIRMED_CREDS : null)
  if (creds) {
    if (opts.initialize !== false) {
      const epochId = fs.existsSync(path.join(authDir, 'CURRENT'))
        ? fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8')
        : '1700000000000-abcdef0123456789'
      const epochDir = path.join(authDir, 'epochs', epochId)
      fs.mkdirSync(epochDir, { recursive: true })
      if (!fs.existsSync(path.join(authDir, 'CURRENT'))) fs.writeFileSync(path.join(authDir, 'CURRENT'), epochId)
      fs.writeFileSync(path.join(epochDir, 'creds.json'), JSON.stringify(creds))
      if ((creds as any).account && (creds as any).me?.id) {
        fs.writeFileSync(path.join(epochDir, 'confirmed.json'), JSON.stringify({ id: (creds as any).me.id, accountHash: createHash('sha256').update(JSON.stringify((creds as any).account)).digest('hex') }))
      }
    }
  } else if (opts.initialize !== false) {
    const epochId = fs.existsSync(path.join(authDir, 'CURRENT'))
      ? fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8')
      : '1700000000000-abcdef0123456789'
    fs.mkdirSync(path.join(authDir, 'epochs', epochId), { recursive: true })
    if (!fs.existsSync(path.join(authDir, 'CURRENT'))) fs.writeFileSync(path.join(authDir, 'CURRENT'), epochId)
  }
  const owner = { value: opts.owner ?? true }
  const { log, lines } = captureLogger()
  const conn = new WhatsAppConnection({
    authDir,
    store,
    log,
    ownsVolume: opts.owns ?? (() => owner.value),
    loadAuth: opts.loadAuth ?? fakeAuth(false, opts.beforeKeyWrite),
    createSocket: (auth) => {
      if (opts.createSocket) {
        const s = opts.createSocket(auth)
        if (s instanceof Promise) return s.then((socket) => { socket.creds = auth.creds; socket.keys = auth.keys; sockets.push(socket); return socket })
        s.creds = auth.creds; s.keys = auth.keys; sockets.push(s); return s
      }
      const s = new FakeSocket()
      s.creds = auth.creds
      s.keys = auth.keys
      sockets.push(s)
      return s
    },
    beforeCredsWrite: opts.beforeCredsWrite,
    serializeCreds: opts.serializeCreds,
    removeAuthEntry: opts.removeAuthEntry,
    setTimer: (fn, ms) => {
      const t = { fn, ms }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t as any)
      if (i >= 0) timers.splice(i, 1)
    },
    now: () => now,
  })
  const credsOnDisk = () => {
    const f = path.join(authDir, 'epochs', fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8'), 'creds.json')
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
  }
  const windowTimer = () => timers.find((x) => x.ms === LINK_WINDOW_MS)!
  return { conn, store, sockets, timers, authDir, owner, lines, credsOnDisk, windowTimer, tick: (ms: number) => (now += ms), last: () => sockets[sockets.length - 1]! }
}

/** Every entry under root with its type, mtime, size and content hash. Compared before and after a call. */
function volumeSnapshot(root: string): string {
  const out: string[] = [`. dir mtime=${fs.statSync(root).mtimeMs}`]
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name)
      const st = fs.lstatSync(p)
      const hash = st.isFile() ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : '-'
      out.push(`${path.relative(root, p)} ${st.isDirectory() ? 'dir' : 'file'} mtime=${st.mtimeMs} size=${st.size} sha256=${hash}`)
      if (st.isDirectory()) walk(p)
    }
  }
  walk(root)
  return out.join('\n')
}

function authFile(authDir: string, name: string): string {
  return path.join(authDir, 'epochs', fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8'), name)
}

const flush = () => new Promise((r) => setImmediate(r))

const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })

afterEach(() => vi.restoreAllMocks())

describe('classifyDisconnect', () => {
  it('maps codes to actions', () => {
    expect(classifyDisconnect(Disconnect.loggedOut)).toBe('relink')
    expect(classifyDisconnect(Disconnect.multideviceMismatch)).toBe('relink')
    expect(classifyDisconnect(Disconnect.connectionReplaced)).toBe('stop')
    expect(classifyDisconnect(Disconnect.forbidden)).toBe('stop')
    expect(classifyDisconnect(Disconnect.restartRequired)).toBe('restart')
    for (const c of [Disconnect.connectionClosed, Disconnect.connectionLost, Disconnect.badSession, Disconnect.unavailableService, undefined]) {
      expect(classifyDisconnect(c)).toBe('reconnect')
    }
  })
  it('backoff grows and caps at ~60s', () => {
    const mid = () => 0.5
    expect(backoffMs(0, mid)).toBe(1000)
    expect(backoffMs(3, mid)).toBe(8000)
    expect(backoffMs(20, mid)).toBe(60000)
  })
})

describe('r3958: auth revocation tolerates a read-only volume', () => {
  function failEpochCreation(t: ReturnType<typeof setup>) {
    const mkdir = fs.mkdirSync
    return vi.spyOn(fs, 'mkdirSync').mockImplementation(((dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      const target = String(dir)
      if (target.startsWith(path.join(t.authDir, 'epochs') + path.sep) && !fs.existsSync(target)) {
        const err = Object.assign(new Error('read-only file system'), { code: 'EROFS' })
        throw err
      }
      return mkdir.call(fs, dir, options as any)
    }) as typeof fs.mkdirSync)
  }

  async function confirmedConnection() {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await flush(); await flush()
    t.last().open()
    return t
  }

  async function confirmedConnectionWithGcFailure(fail: () => boolean) {
    const t = setup({ registered: true, removeAuthEntry: (entry) => {
      if (fail() && fs.existsSync(path.join(entry, 'REVOKED'))) {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' })
      }
      fs.rmSync(entry, { recursive: true, force: true })
    } })
    await t.conn.start()
    t.last().open()
    fs.mkdirSync(path.join(t.authDir, 'epochs', '1700000000001-1111111111111111'))
    return t
  }

  it('T40 logout closes the session when creating the next epoch fails', async () => {
    const t = await confirmedConnection()
    const mkdir = failEpochCreation(t)
    expect(() => t.last().close(Disconnect.loggedOut)).not.toThrow()
    expect(t.conn.state).toBe('logged_out')
    expect((t.conn as any).me).toBeNull()
    expect(t.lines.some((line) => line.includes('auth_revoke_failed'))).toBe(true)
    expect((t.conn as any).hasSession()).toBe(false)
    await expect(t.conn.openLinkWindow()).rejects.toThrow('auth revocation could not be completed')
    mkdir.mockRestore()
  })

  it('T41 invalid CURRENT and EROFS while making an epoch keeps logout closed', async () => {
    const t = await confirmedConnection()
    fs.writeFileSync(path.join(t.authDir, 'CURRENT'), 'invalid')
    const mkdir = failEpochCreation(t)
    expect(() => t.last().close(Disconnect.loggedOut)).not.toThrow()
    expect(t.conn.state).toBe('logged_out')
    expect((t.conn as any).me).toBeNull()
    expect(t.lines.some((line) => line.includes('auth_revoke_failed'))).toBe(true)
    expect((t.conn as any).hasSession()).toBe(false)
    await expect(t.conn.openLinkWindow()).rejects.toThrow('auth revocation could not be completed')
    mkdir.mockRestore()
  })

  it('T42 retries revocation after the volume becomes writable without reusing old creds', async () => {
    const t = await confirmedConnection()
    const oldEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    const mkdir = failEpochCreation(t)
    t.last().close(Disconnect.loggedOut)
    mkdir.mockRestore()
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    const current = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    expect(current).not.toBe(oldEpoch)
    expect(fs.existsSync(path.join(t.authDir, 'epochs', current, 'creds.json'))).toBe(false)
    expect(!fs.existsSync(path.join(t.authDir, 'epochs', oldEpoch)) || fs.existsSync(path.join(t.authDir, 'epochs', oldEpoch, 'REVOKED'))).toBe(true)
    expect((t.conn as any).revocationPending).toBe(false)
    expect(t.conn.linkWindowOpen).toBe(true)
  })

  it('T43 retries failed account mismatch cleanup after EROFS without an unhandled rejection', async () => {
    const t = setup()
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    const mkdir = failEpochCreation(t)
    socket.open(STRANGER_PN)
    await flush(); await flush()
    mkdir.mockRestore()
    expect((t.conn as any).cleanup).toMatchObject({ failed: true })
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect((t.conn as any).cleanup).toBeNull()
    expect((t.conn as any).revocationPending).toBe(false)
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
  })

  it('T44 garbage collection failure does not block the new active epoch or link window', async () => {
    const t = await confirmedConnectionWithGcFailure(() => true)
    const oldEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    expect(() => t.last().close(Disconnect.loggedOut)).not.toThrow()
    expect((t.conn as any).revocationPending).toBe(false)
    expect(t.lines.some((line) => line.includes('auth_gc_failed'))).toBe(true)
    expect(t.lines.some((line) => line.includes('auth_revoke_failed'))).toBe(false)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect((t.conn as any).revocationPending).toBe(false)
    const current = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    expect(current).not.toBe(oldEpoch)
    expect((t.conn as any).activeEpochDir()).toBe(path.join(t.authDir, 'epochs', current))
    expect((t.conn as any).savedStatus()).toBe('none')
    expect(fs.existsSync(path.join(t.authDir, 'epochs', oldEpoch, 'REVOKED'))).toBe(true)
    expect(t.conn.linkWindowOpen).toBe(true)
  })
})

describe('WhatsAppConnection', () => {
  it('without a session it does not connect and shows no QR until a link window is opened', async () => {
    const t = setup()
    await t.conn.start()
    expect(t.sockets).toHaveLength(0)
    expect(t.conn.state).toBe('awaiting_link')
    expect(t.conn.qr).toBeNull()
    expect((fs.statSync(t.authDir).mode & 0o777).toString(8)).toBe('700')
  })

  it('link window: QR appears, pairing code is rate limited, window expires and drops the socket', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    t.last().emit('connection.update', { qr: 'QR-SINTETICO-1' })
    expect(t.conn.qr).toBe('QR-SINTETICO-1')
    expect(await t.conn.requestPairingCode('+55 00 00000-0001')).toBe('ABCD1234')
    expect(t.conn.qr).toBeNull() // one active method
    t.last().emit('connection.update', { qr: 'QR-SINTETICO-2' })
    expect(t.conn.qr).toBeNull()
    await expect(t.conn.requestPairingCode('5500000000001')).rejects.toThrow(/wait a minute/)
    t.tick(61_000)
    await t.conn.requestPairingCode('5500000000001')
    t.tick(61_000)
    await t.conn.requestPairingCode('5500000000001')
    t.tick(61_000)
    await expect(t.conn.requestPairingCode('5500000000001')).rejects.toThrow(/too many codes/)
    const sock = t.last()
    const win = t.timers.find((x) => x.ms === LINK_WINDOW_MS)!
    t.tick(LINK_WINDOW_MS)
    win.fn()
    expect(sock.ended).toBe(true)
    expect(t.conn.linkWindowOpen).toBe(false)
    expect(t.conn.qr).toBeNull()
  })

  it('pairing code is refused without an open window', async () => {
    const t = setup()
    await t.conn.start()
    await expect(t.conn.requestPairingCode('5500000000001')).rejects.toThrow(/open a link window/)
  })

  it('opens, pins the account, closes the window; transient drop reconnects with backoff', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    expect(t.conn.state).toBe('connecting')
    t.last().open()
    expect(t.conn.state).toBe('open')
    expect(t.store.getMeta('account_pn')).toBe(OWNER_PN)
    await flush()
    expect(t.store.listGroups(undefined, 5)).toHaveLength(1)
    t.last().close(Disconnect.connectionLost)
    expect(t.conn.state).toBe('connecting')
    const r = t.timers.at(-1)!
    expect(r.ms).toBeGreaterThan(0)
    r.fn()
    await flush()
    expect(t.sockets).toHaveLength(2)
  })

  it('restartRequired reconnects immediately', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().close(Disconnect.restartRequired)
    expect(t.timers.at(-1)!.ms).toBe(0)
  })

  it('loggedOut wipes the session, goes to logged_out and does NOT reopen pairing', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    t.last().close(Disconnect.loggedOut)
    expect(t.conn.state).toBe('logged_out')
    expect(fs.readdirSync(path.dirname(authFile(t.authDir, 'creds.json')))).toHaveLength(0)
    expect(t.timers.filter((x) => x.ms !== LINK_WINDOW_MS)).toHaveLength(0)
    expect(t.sockets).toHaveLength(1)
    expect(t.conn.socket).toBeNull()
  })

  it('connectionReplaced stops reconnecting', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().close(Disconnect.connectionReplaced)
    expect(t.conn.stopped).toBe(true)
    expect(t.timers).toHaveLength(0)
  })

  it('a different account is refused, logged out, and its data is never stored', async () => {
    const t = setup()
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    s.pairSuccess(STRANGER_PN)
    s.open(STRANGER_PN)
    expect(t.conn.state).toBe('logged_out')
    expect(t.conn.refused).toBe('account_mismatch')
    s.emit('messages.upsert', { messages: [{ key: { remoteJid: STRANGER_PN, id: 'X' }, message: { conversation: 'nao guardar' }, messageTimestamp: 1 }] })
    expect(t.store.counts().messages).toBe(0)
    await flush()
    expect(s.loggedOut).toBe(true)
    expect(t.conn.refused).toBe('account_mismatch')
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect(t.conn.refused).toBeNull()
  })

  it('events of a stale socket are ignored', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    const old = t.last()
    old.close(Disconnect.connectionLost)
    t.timers.at(-1)!.fn()
    await flush()
    old.open()
    expect(t.conn.state).toBe('connecting')
  })

  it('receiving counters survive a reconnect', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    expect(t.conn.receiving).toEqual({ sinceMs: 1_700_000_000_000, lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null })
    t.tick(5_000)
    t.last().emit('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: 'status@broadcast', id: 'S1', fromMe: false }, message: { extendedTextMessage: { text: 'status sintetico' } }, messageTimestamp: 1 },
        { key: { remoteJid: ALICE_PN, id: 'E1', fromMe: false }, messageStubType: 2, messageTimestamp: 2 },
      ],
    })
    const before = t.conn.receiving
    expect(before.lastInboundMs).toBe(1_700_000_000_000 + 5_000)
    expect(before.undecryptedPending).toBe(1)
    t.last().close(Disconnect.connectionLost)
    t.timers.at(-1)!.fn()
    await flush()
    expect(t.sockets).toHaveLength(2)
    expect(t.conn.receiving).toEqual(before)
    t.tick(60_000)
    t.last().open()
    t.last().emit('messages.upsert', {
      type: 'notify',
      messages: [{ key: { remoteJid: ALICE_PN, id: 'E1', fromMe: false }, message: { conversation: 'recuperada' }, messageTimestamp: 3 }],
    })
    expect(t.conn.receiving.sinceMs).toBe(before.sinceMs)
    expect(t.conn.receiving.undecryptedPending).toBe(0)
    expect(t.conn.receiving.lastInboundMs).toBe(before.lastInboundMs! + 60_000)
  })

  it('backlog becomes done when the pending-notifications signal arrives before 2 min', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    expect(t.conn.backlog).toBe('pending')
    const timer = t.timers.find((x) => x.ms === BACKLOG_STALLED_MS)
    expect(timer).toBeDefined()
    t.tick(30_000)
    t.last().emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBe('done')
    expect(t.timers.find((x) => x.ms === BACKLOG_STALLED_MS)).toBeUndefined()
    expect(t.lines.some((l) => l.includes('"backlog_done"'))).toBe(true)
    expect(t.lines.some((l) => l.includes('"backlog_stalled"'))).toBe(false)
  })

  it('backlog becomes stalled after 2 min open without the signal, warned once per connection', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    const timer = t.timers.find((x) => x.ms === BACKLOG_STALLED_MS)!
    expect(timer.ms).toBe(120_000)
    timer.fn()
    expect(t.conn.backlog).toBe('stalled')
    timer.fn() // a duplicate callback must not warn twice
    const warnings = t.lines.filter((l) => l.includes('"backlog_stalled"'))
    expect(warnings).toHaveLength(1)
    expect(t.sockets).toHaveLength(1)
    expect(t.conn.state).toBe('open')
  })

  it('a late pending-notifications signal after stalled moves backlog to done', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    t.timers.find((x) => x.ms === BACKLOG_STALLED_MS)!.fn()
    expect(t.conn.backlog).toBe('stalled')
    t.last().emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBe('done')
    expect(t.lines.filter((l) => l.includes('"backlog_stalled"'))).toHaveLength(1)
    expect(t.lines.filter((l) => l.includes('"backlog_done"'))).toHaveLength(1)
  })

  it('backlog resets on disconnect and reconnect; a stale socket signal is ignored', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    const first = t.last()
    first.emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBe('done')
    first.close(Disconnect.connectionLost)
    expect(t.conn.backlog).toBeNull()
    expect(t.timers.filter((x) => x.ms === BACKLOG_STALLED_MS)).toHaveLength(0)
    t.timers.at(-1)!.fn()
    await flush()
    expect(t.sockets).toHaveLength(2)
    expect(t.conn.backlog).toBeNull()
    t.last().open()
    expect(t.conn.backlog).toBe('pending')
    first.emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBe('pending')
    t.last().emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBe('done')
  })

  it('stop cancels the backlog timer and a stale timer callback does nothing', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    t.last().open()
    const timer = t.timers.find((x) => x.ms === BACKLOG_STALLED_MS)!
    t.conn.stop()
    expect(t.conn.backlog).toBeNull()
    expect(t.timers.filter((x) => x.ms === BACKLOG_STALLED_MS)).toHaveLength(0)
    timer.fn()
    expect(t.conn.backlog).toBeNull()
    expect(t.lines.some((l) => l.includes('"backlog_stalled"'))).toBe(false)
  })

  it('accepts the pending-notifications signal before open and in the same open update', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    const sock = t.last()
    sock.user = { id: OWNER_PN.replace('@', ':7@'), lid: undefined, name: 'Dono' }
    sock.emit('connection.update', { receivedPendingNotifications: true })
    expect(t.conn.backlog).toBeNull()
    sock.emit('connection.update', { connection: 'open' })
    expect(t.conn.state).toBe('open')
    expect(t.conn.backlog).toBe('done')
    expect(t.timers.filter((x) => x.ms === BACKLOG_STALLED_MS)).toHaveLength(0)

    const o = setup({ registered: true })
    await o.conn.start()
    const same = o.last()
    same.user = { id: OWNER_PN.replace('@', ':7@'), lid: undefined, name: 'Dono' }
    same.emit('connection.update', { connection: 'open', receivedPendingNotifications: true })
    expect(o.conn.state).toBe('open')
    expect(o.conn.backlog).toBe('done')
    expect(o.timers.filter((x) => x.ms === BACKLOG_STALLED_MS)).toHaveLength(0)
  })
})

describe('identity gating and generations (review r2 reproductions)', () => {
  it('history of a foreign account that arrives BEFORE open is never stored', async () => {
    const t = setup()
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    s.emit('messaging-history.set', { chats: [{ id: STRANGER_PN }], contacts: [{ id: STRANGER_PN, name: 'Estranho' }], messages: [{ key: { remoteJid: STRANGER_PN, id: 'H1' }, message: { conversation: 'historico alheio' }, messageTimestamp: 1 }] })
    s.emit('messages.upsert', { messages: [{ key: { remoteJid: STRANGER_PN, id: 'U1' }, message: { conversation: 'alheia' }, messageTimestamp: 2 }] })
    expect(t.store.counts()).toMatchObject({ messages: 0, chats: 0, contacts: 0 })
    s.pairSuccess(STRANGER_PN)
    s.open(STRANGER_PN)
    expect(t.conn.refused).toBe('account_mismatch')
    expect(t.store.counts()).toMatchObject({ messages: 0, chats: 0, contacts: 0 })
  })

  it('events of the pinned account that arrive before open are kept and stored once verified', async () => {
    const t = setup({ registered: true })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const s = t.last()
    s.emit('messages.upsert', { messages: [{ key: { remoteJid: STRANGER_PN, id: 'U1' }, message: { conversation: 'ok' }, messageTimestamp: 2 }] })
    expect(t.store.counts().messages).toBe(0)
    s.open()
    expect(t.store.counts().messages).toBe(1)
  })

  it('open without a phone-number identity is not treated as open', async () => {
    const t = setup({ registered: true })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const s = t.last()
    s.user = { lid: '900000000000001@lid' }
    s.emit('connection.update', { connection: 'open' })
    expect(t.conn.state).not.toBe('open')
    expect(t.conn.socket).toBeNull()
    expect(t.conn.binding()).toBeNull()
  })

  it('a pairing code that comes back after the window expired is refused', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    let resolve!: (c: string) => void
    s.requestPairingCode = () => new Promise((r) => (resolve = r))
    const pending = t.conn.requestPairingCode('5500000000001')
    const win = t.timers.find((x) => x.ms === LINK_WINDOW_MS)!
    t.tick(LINK_WINDOW_MS)
    win.fn()
    resolve('LATE1234')
    await expect(pending).rejects.toThrow(/window closed/)
  })

  it('only one link window / connect in flight', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    await expect(t.conn.openLinkWindow()).rejects.toThrow(/already open/)
    expect(t.sockets).toHaveLength(1)
  })

  it('binding changes on reconnect (generation) and is null for unverified sockets', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    expect(t.conn.binding()).toBeNull()
    t.last().open()
    const b1 = t.conn.binding()!
    expect(b1.accountPn).toBe(OWNER_PN)
    t.last().close(Disconnect.connectionLost)
    t.timers.at(-1)!.fn()
    await flush()
    t.last().open()
    expect(t.conn.stillBound(b1)).toBe(false)
    expect(t.conn.binding()!.generation).toBeGreaterThan(b1.generation)
  })
})

describe('pairing window ownership (r3863)', () => {
  it('T1 rejects a late confirmation from the expired window after opening a new one', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const a = t.last()
    await t.conn.requestPairingCode('5500000000001')
    t.tick(LINK_WINDOW_MS + 1)
    await t.conn.openLinkWindow()
    a.pairSuccess()
    await flush()
    expect(t.sockets).toHaveLength(2)
    expect(a.ended).toBe(true)
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(t.store.getMeta('account_pn')).toBeNull()
  })

  it('T2 accepts confirmation from the new window within its deadline', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    t.tick(LINK_WINDOW_MS + 1)
    await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
  })

  it('T3 creates a new socket after a stopped window', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const a = t.last()
    t.conn.closeLinkWindow('stopped')
    await t.conn.openLinkWindow()
    expect(t.last()).not.toBe(a)
    expect(t.sockets).toHaveLength(2)
    expect(a.ended).toBe(true)
  })
})

describe('authorized credential persistence and pending sockets (r3903)', () => {
  it('T4 discards a provisional write after its window expires before release', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const a = t.last()
    await t.conn.requestPairingCode('5500000000001')
    await started
    t.tick(LINK_WINDOW_MS + 1)
    t.windowTimer().fn()
    a.pairSuccess()
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    expect(t.store.getMeta('account_pn')).toBeNull()
  })

  it('T10 late write from dead window A cannot expire live window B', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const a = t.last()
    await t.conn.requestPairingCode('5500000000001')
    await started
    t.tick(LINK_WINDOW_MS + 1)
    t.windowTimer().fn()
    await t.conn.openLinkWindow()
    const b = t.last()
    a.pairSuccess()
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    expect(b.ended).toBe(false)
    expect(t.conn.linkWindowOpen).toBe(true)
    expect(t.sockets).toHaveLength(2)
  })

  it('T4b refuses a queued confirmed write when its generation authorization is absent', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await started
    ;(t.conn as any).authorizedGen = -1
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
  })

  it('T5 keeps an authorized confirmation when the window expires during its write', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    ;(t.conn as any).expirePending()
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(true)
  })

  it('T6 discards confirmed creds without a matching authorization marker at boot', async () => {
    const t = setup({ creds: CONFIRMED_CREDS })
    fs.rmSync(authFile(t.authDir, 'confirmed.json'))
    expect((t.conn as any).hasSession()).toBe(false)
    await t.conn.start()
    expect(t.conn.state).toBe('awaiting_link')
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
  })

  it('confirmed session reconnect authorizes credential updates for its generation', async () => {
    const t = setup({ creds: CONFIRMED_CREDS })
    await t.conn.start()
    t.last().emit('creds.update', t.last().creds)
    await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
    expect(t.conn.state).toBe('connecting')
  })

  it('T7 waits for stale loadAuth and publishes only the new window socket', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    let first = true
    const t = setup({ loadAuth: async (dir) => { if (first) { first = false; entered(); await gate } return fakeAuth(false)(dir) } })
    await t.conn.start()
    const openingA = t.conn.openLinkWindow()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    const openingB = t.conn.openLinkWindow()
    release(); await Promise.all([openingA, openingB])
    expect(t.sockets).toHaveLength(1)
    expect(t.conn.socket).toBeNull()
    const current = t.last()
    await t.conn.requestPairingCode('5500000000001')
    expect(current.pairingCalls).toEqual(['5500000000001'])
    expect(FakeSocket.pairingRequests.at(-1)?.socket).toBe(current)
  })

  it('T8 drops stale socket creation and sends the pairing request to B socket', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    let first = true
    const t = setup({ createSocket: async (_auth) => { if (first) { first = false; entered(); await gate } return new FakeSocket() } })
    await t.conn.start()
    const openingA = t.conn.openLinkWindow()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    const openingB = t.conn.openLinkWindow()
    release(); await Promise.all([openingA, openingB])
    expect(t.sockets).toHaveLength(2)
    expect(t.sockets[0]!.ended).toBe(true)
    const current = t.last()
    expect(current.ended).toBe(false)
    await expect(t.conn.requestPairingCode('5500000000001')).resolves.toBe('ABCD1234')
    expect(current.pairingCalls).toEqual(['5500000000001'])
    expect(FakeSocket.pairingRequests.at(-1)?.socket).toBe(current)

    let releaseLate!: () => void
    let enteredLate!: () => void
    const lateGate = new Promise<void>((r) => { releaseLate = r })
    const lateStarted = new Promise<void>((r) => { enteredLate = r })
    let lateFirst = true
    const stale = setup({ createSocket: async () => {
      if (lateFirst) { lateFirst = false; enteredLate(); await lateGate }
      return new FakeSocket()
    } })
    await stale.conn.start()
    const staleOpening = stale.conn.openLinkWindow()
    await lateStarted
    ;(stale.conn as any).windowGeneration++
    ;(stale.conn as any).linkWindowUntil = 1_700_000_000_000
    releaseLate(); await staleOpening
    expect(stale.last().ended).toBe(true)
  })

  it('T14 ignores a rejected stale loadAuth and connects the new window socket', async () => {
    let reject!: (err: Error) => void
    let entered!: () => void
    const started = new Promise<void>((r) => { entered = r })
    const gate = new Promise<any>((_r, j) => { reject = j })
    let first = true
    const t = setup({ loadAuth: async (dir) => { if (first) { first = false; entered(); return gate } return fakeAuth(false)(dir) } })
    await t.conn.start()
    const a = t.conn.openLinkWindow()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    const b = t.conn.openLinkWindow()
    reject(new Error('stale load failed'))
    await expect(a).rejects.toThrow('stale load failed')
    await expect(b).resolves.toBeUndefined()
    const current = t.last()
    expect(current).not.toBeUndefined()
    await expect(t.conn.requestPairingCode('5500000000001')).resolves.toBe('ABCD1234')
    expect(current.pairingCalls).toEqual(['5500000000001'])
  })

  it('T15 ignores a rejected stale createSocket and connects the new window socket', async () => {
    let reject!: (err: Error) => void
    let entered!: () => void
    const started = new Promise<void>((r) => { entered = r })
    const gate = new Promise<FakeSocket>((_r, j) => { reject = j })
    let first = true
    const t = setup({ createSocket: async () => { if (first) { first = false; entered(); return gate } return new FakeSocket() } })
    await t.conn.start()
    const a = t.conn.openLinkWindow()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    const b = t.conn.openLinkWindow()
    reject(new Error('stale socket failed'))
    await expect(a).rejects.toThrow('stale socket failed')
    await expect(b).resolves.toBeUndefined()
    const current = t.last()
    await expect(t.conn.requestPairingCode('5500000000001')).resolves.toBe('ABCD1234')
    expect(current.pairingCalls).toEqual(['5500000000001'])
  })

  it('T16 closes a failed new window and allows a later window', async () => {
    let fail = true
    const t = setup({ createSocket: async () => { if (fail) { fail = false; throw new Error('new socket failed') } return new FakeSocket() } })
    await t.conn.start()
    await expect(t.conn.openLinkWindow()).rejects.toThrow('new socket failed')
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect(t.sockets).toHaveLength(1)
    expect(t.conn.linkWindowOpen).toBe(true)
  })

  it('T9 rejects confirmation after the absolute deadline before timer callback', async () => {
    const t = setup()
    await t.conn.start(); await t.conn.openLinkWindow()
    const a = t.last()
    ;(t.conn as any).windowGeneration++
    a.pairSuccess()
    await flush()
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(t.store.getMeta('account_pn')).toBeNull()
  })
})

describe('r3912 persisted confirmation and pending save', () => {
  it('T11 keeps a confirmed account with byte fields across production serializer restart', async () => {
    const dir = tmpDir()
    const authDir = path.join(dir, 'auth')
    const bytes = new Uint8Array([1, 2, 255])
    const buffer = Buffer.from([9, 8, 7])
    const serializer = (creds: Record<string, any>) => JSON.stringify(creds, BufferJSON.replacer)
    const loadAuth = async (target: string) => {
      const file = path.join(target, 'creds.json')
      const creds = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'), BufferJSON.reviver) : { registered: false }
      return { state: { creds, keys: {} }, saveCreds: async () => {} }
    }
    const t = setup({ authDir, serializeCreds: serializer, loadAuth })
    await t.conn.start()
    await t.conn.openLinkWindow()
    t.last().pairSuccess()
    t.last().creds!.account.byteField = bytes
    t.last().creds!.account.bufferField = buffer
    await flush(); await flush()
    const persisted = JSON.parse(fs.readFileSync(authFile(authDir, 'creds.json'), 'utf8'), BufferJSON.reviver)
    expect(persisted.account.byteField).toEqual(Buffer.from(bytes))
    expect(persisted.account.bufferField).toEqual(buffer)

    const t2 = setup({ authDir, serializeCreds: serializer, loadAuth })
    await t2.conn.start()
    expect(t2.sockets).toHaveLength(1)
    expect((t2.conn as any).confirmedGen).toBe(t2.conn.generation)
    expect(t2.credsOnDisk()?.account).toBeDefined()
  })

  it('T12 does not promote confirmed creds without a matching marker', async () => {
    const t = setup({ creds: CONFIRMED_CREDS, loadAuth: async (dir) => {
      fs.rmSync(path.join(dir, 'confirmed.json'))
      return fakeAuth(true)(dir)
    } })
    await t.conn.start()
    expect((t.conn as any).confirmedGen).toBe(-1)
    expect(t.sockets).toHaveLength(1)
  })

  it('T13 keeps an accepted confirmation while its write is pending after the deadline', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const sock = t.last()
    sock.pairSuccess()
    await started
    t.tick(LINK_WINDOW_MS + 1)
    for (const timer of [...t.timers]) timer.fn()
    await expect(t.conn.openLinkWindow()).rejects.toThrow('a confirmed link is being saved')
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(true)
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(1)
  })

  it('T17 persists an authorized confirmation after socket close 515 while its write is pending', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await started
    socket.close(Disconnect.restartRequired)
    release(); await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(true)
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(1)
  })

  it('T18 releases a failed confirmed write so a new link window can open', async () => {
    const t = setup({ beforeCredsWrite: async () => { throw new Error('synthetic write failure') } })
    await t.conn.start(); await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await flush(); await flush()
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect((t.conn as any).pendingSave).toBeNull()
    expect(t.lines.some((line) => line.includes('creds_save_failed'))).toBe(true)
    expect(t.conn.linkWindowOpen).toBe(true)
  })

  it('T19 waits for a pending confirmed write before reconnecting after 515', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const oldSocket = t.last()
    oldSocket.pairSuccess()
    await started
    oldSocket.close(Disconnect.restartRequired)
    t.tick(LINK_WINDOW_MS + 1)
    for (const timer of [...t.timers]) timer.fn()
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    await expect(t.conn.openLinkWindow()).rejects.toThrow('a confirmed link is being saved')
    release(); await flush(); await flush(); await flush()
    expect(t.sockets).toHaveLength(2)
    expect(t.last().creds?.account).toBeDefined()
    expect((t.conn as any).sock).toBe(t.last())
    expect(t.conn.state).toBe('connecting')
    t.last().open()
    expect(t.conn.socket).toBe(t.last())
  })

  it('T20 logout revokes a queued confirmed write before wiping auth', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    t.last().pairSuccess()
    await started
    t.last().close(Disconnect.loggedOut)
    release(); await flush(); await flush()
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
  })

  it('T21 account refusal revokes a queued confirmed write before wiping auth', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    let finishLogout!: () => void
    const logoutGate = new Promise<void>((resolve) => { finishLogout = resolve })
    socket.logoutImpl = () => logoutGate
    socket.pairSuccess(STRANGER_PN)
    await started
    socket.open(STRANGER_PN)
    release(); await flush(); await flush()
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    finishLogout(); await flush()
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
  })

  it('T22 revoke releases a reconnect wait so a new link can start', async () => {
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const started = new Promise<void>((r) => { entered = r })
    const t = setup({ beforeCredsWrite: async () => { entered(); await gate } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await started
    socket.close(Disconnect.restartRequired)
    t.timers.find((timer) => timer.ms === 0)!.fn()
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    ;(t.conn as any).refuse(socket, 'identity_missing')
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    const opening = t.conn.openLinkWindow().then(() => 'opened', () => 'rejected')
    const result = await Promise.race([opening, new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 50))])
    release(); await flush(); await flush()
    expect(result).toBe('opened')
    expect(t.sockets).toHaveLength(2)
  })

  it('T23 waits for every confirmed write before reconnecting after 515', async () => {
    const gates = [deferred<void>(), deferred<void>()]
    const started = [deferred<void>(), deferred<void>()]
    let writeCount = 0
    const t = setup({ beforeCredsWrite: async () => {
      const index = writeCount++
      started[index]!.resolve()
      await gates[index]!.promise
    } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await started[0]!.promise
    socket.pairSuccess()
    socket.close(Disconnect.restartRequired)
    for (const timer of [...t.timers]) timer.fn()
    gates[0]!.resolve(); await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    await started[1]!.promise
    gates[1]!.resolve(); await flush(); await flush(); await flush()
    expect(t.sockets).toHaveLength(2)
    expect(t.last().creds?.account).toBeDefined()
  })

  it('T24 a failed confirmed write prevents reconnect and releases the link window', async () => {
    const gates = [deferred<void>(), deferred<void>()]
    const firstStarted = deferred<void>()
    let count = 0
    const t = setup({ beforeCredsWrite: async () => {
      const index = count++
      if (index === 0) firstStarted.resolve()
      if (index === 0) await gates[index]!.promise
      else await gates[index]!.promise
    } })
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await firstStarted.promise
    expect((t.conn as any).hasSession()).toBe(false)
    socket.pairSuccess()
    socket.close(Disconnect.restartRequired)
    gates[0]!.reject(new Error('synthetic first write failure')); await flush(); await flush()
    for (const timer of [...t.timers]) timer.fn()
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    expect(t.conn.state).toBe('awaiting_link')
    gates[1]!.resolve(); await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    expect(t.credsOnDisk()?.account).toBeUndefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
  })

  it('T25 blocks a new link while a refused account cleanup is pending', async () => {
    const t = setup()
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    const logoutGate = deferred<void>()
    socket.logoutImpl = () => logoutGate.promise
    socket.open(STRANGER_PN)
    expect(t.conn.refused).toBe('account_mismatch')
    const opening = t.conn.openLinkWindow().then(() => 'opened', (err) => err.message)
    expect(await Promise.race([opening, flush().then(() => 'pending')])).toBe('a refused link is being cleaned up')
    logoutGate.resolve(); await flush(); await flush()
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect(t.sockets).toHaveLength(2)
  })

  it('T26 waits for refused cleanup before start and reconnect can create a new confirmed session', async () => {
    const t = setup()
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start(); await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    const logoutGate = deferred<void>()
    socket.logoutImpl = () => logoutGate.promise
    socket.open(STRANGER_PN)
    ;(t.conn as any).schedule(0)
    let startDone = false
    const restart = t.conn.start().then(() => { startDone = true })
    for (const timer of [...t.timers].filter((timer) => timer.ms === 0)) timer.fn()
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    expect(startDone).toBe(false)
    logoutGate.resolve(); await restart; await flush(); await flush()
    await t.conn.openLinkWindow()
    t.last().pairSuccess(OWNER_PN)
    await flush(); await flush()
    expect(t.credsOnDisk()?.account).toBeDefined()
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(true)
  })

  it('T27 times out a refused logout, wipes auth, and releases the link window', async () => {
    const t = setup({ creds: CONFIRMED_CREDS })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const socket = t.last()
    socket.logoutImpl = () => new Promise<void>(() => {})
    socket.open(STRANGER_PN)
    expect(t.conn.refused).toBe('account_mismatch')
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(true)
    t.tick(LOGOUT_TIMEOUT_MS + 1)
    for (const timer of [...t.timers]) timer.fn()
    await flush(); await flush()
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
    expect(fs.existsSync(authFile(t.authDir, 'confirmed.json'))).toBe(false)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
  })

  it('T28 records wipe failure without an unhandled rejection and retries before opening a new link', async () => {
    let removals = 0
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    const t = setup({ registered: true, removeAuthEntry: (file) => {
      if (removals++ === 0) throw new Error('synthetic wipe failure')
      fs.rmSync(file, { recursive: true, force: true })
    } })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const socket = t.last()
    const logoutGate = deferred<void>()
    socket.logoutImpl = () => logoutGate.promise
    socket.pairSuccess(STRANGER_PN)
    process.on('unhandledRejection', onUnhandled)
    let restarting: Promise<void>
    try {
    socket.open(STRANGER_PN)
      restarting = t.conn.start()
      await flush()
      expect(t.sockets).toHaveLength(1)
      logoutGate.resolve()
      await restarting
      await flush(); await flush()
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }

    expect(unhandled).toHaveLength(0)
    expect(t.conn.state).toBe('logged_out')
    expect((t.conn as any).cleanup).toBeNull()
    expect(t.lines.join('')).toContain('errType')
    expect((t.conn as any).hasSession()).toBe(false)
    for (const timer of [...t.timers]) timer.fn()
    await flush(); await flush()
    expect(t.sockets).toHaveLength(1)
    expect((t.conn as any).hasSession()).toBe(false)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect((t.conn as any).cleanup).toBeNull()
    expect(removals).toBeGreaterThanOrEqual(1)
    expect(fs.readdirSync(path.dirname(authFile(t.authDir, 'creds.json')))).toHaveLength(0)
    expect(t.sockets).toHaveLength(2)
  })

  it('T29 keeps refused credentials unusable when every wipe attempt fails', async () => {
    let loads = 0
    const t = setup({
      registered: true,
      loadAuth: async (dir) => { loads++; return fakeAuth(false)(dir) },
      removeAuthEntry: () => { throw new Error('synthetic persistent wipe failure') },
    })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    socket.open(STRANGER_PN)
    await flush(); await flush()
    expect(fs.existsSync(authFile(t.authDir, 'creds.json'))).toBe(false)
    expect((t.conn as any).hasSession()).toBe(false)
    const before = loads
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect(t.sockets).toHaveLength(2)
    expect(loads).toBeGreaterThan(before)
  })

  it('start retries a failed refused cleanup before checking for a session', async () => {
    let removals = 0
    const t = setup({ registered: true, removeAuthEntry: (file) => {
      if (removals++ === 0) throw new Error('synthetic first wipe failure')
      fs.rmSync(file, { recursive: true, force: true })
    } })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const socket = t.last()
    socket.open(STRANGER_PN)
    await flush(); await flush()
    expect((t.conn as any).cleanup).toBeNull()
    await t.conn.start()
    expect(removals).toBeGreaterThanOrEqual(2)
    expect((t.conn as any).cleanup).toBeNull()
    expect(t.conn.refused).toBe('account_mismatch')
    expect(t.sockets).toHaveLength(1)
    expect((t.conn as any).hasSession()).toBe(false)
    expect(fs.readdirSync(path.dirname(authFile(t.authDir, 'creds.json')))).toHaveLength(0)
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect(t.conn.refused).toBeNull()
  })
})

describe('link states (r3856 ALTA 1): provisional creds are never a session', () => {
  it('sessionStatus: none / provisional / confirmed', () => {
    expect(sessionStatus(null)).toBe('none')
    expect(sessionStatus({ registered: false })).toBe('none')
    expect(sessionStatus(PROVISIONAL_CREDS)).toBe('provisional')
    expect(sessionStatus({ registered: true, me: { id: OWNER_PN } })).toBe('provisional') // registered without account: link code accepted, pair-success missing
    expect(sessionStatus(CONFIRMED_CREDS)).toBe('confirmed')
  })

  it('[aguardando codigo x timer] code requested, window expires: socket ends, provisional creds wiped, late open of the old generation pins nothing', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    await t.conn.requestPairingCode('5500000000001')
    expect(sessionStatus(t.credsOnDisk())).toBe('provisional') // Baileys wrote creds.me and we saved it
    t.tick(LINK_WINDOW_MS)
    t.windowTimer().fn()
    expect(s.ended).toBe(true)
    expect(t.credsOnDisk()).toBeNull()
    s.open() // Sol's reproduction: open arrives on the old generation after the deadline
    expect(t.conn.state).toBe('awaiting_link')
    expect(t.store.getMeta('account_pn')).toBeNull()
    expect(t.conn.socket).toBeNull()
  })

  it('[provisorio x creds.update de geracao velha] creds of the expired socket are not written back', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    await t.conn.requestPairingCode('5500000000001')
    t.tick(LINK_WINDOW_MS)
    t.windowTimer().fn()
    s.pairSuccess() // late pair-success on the dead socket
    await flush()
    expect(t.credsOnDisk()).toBeNull()
  })

  it('[provisorio x restart] boot with provisional creds on disk: no socket, creds wiped, awaiting_link', async () => {
    const t = setup({ creds: PROVISIONAL_CREDS })
    await t.conn.start()
    expect(t.sockets).toHaveLength(0)
    expect(t.conn.state).toBe('awaiting_link')
    expect(t.credsOnDisk()).toBeNull()
    expect(t.lines.some((l) => l.includes('"provisional_discarded"'))).toBe(true)
  })

  it('[provisorio x connection.open] open on the live generation without pair-success is refused', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    await t.conn.requestPairingCode('5500000000001')
    s.open()
    expect(t.conn.state).not.toBe('open')
    expect(t.store.getMeta('account_pn')).toBeNull()
    expect(s.ended).toBe(true)
  })

  it('[provisorio x abrir janela] a provisional session does not block a new window and is wiped by it', async () => {
    const t = setup({ creds: PROVISIONAL_CREDS })
    await t.conn.openLinkWindow()
    expect(t.credsOnDisk()?.me).toBeUndefined()
    expect(t.sockets).toHaveLength(1)
  })

  it('[aguardando codigo x pair-success + 515] pairing confirmed inside the window: restart, open, pin, window closed', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    await t.conn.requestPairingCode('5500000000001')
    t.last().pairSuccess()
    await flush()
    expect(sessionStatus(t.credsOnDisk())).toBe('confirmed')
    t.last().close(Disconnect.restartRequired)
    t.timers.find((x) => x.ms === 0)!.fn()
    await flush()
    t.last().open()
    expect(t.conn.state).toBe('open')
    expect(t.store.getMeta('account_pn')).toBe(OWNER_PN)
    expect(t.conn.linkWindowOpen).toBe(false)
  })

  it('[confirmado x timer] a confirmed pairing is kept when the window timer fires before open', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    s.pairSuccess()
    await flush()
    t.tick(LINK_WINDOW_MS)
    t.windowTimer().fn()
    expect(s.ended).toBe(false)
    expect(sessionStatus(t.credsOnDisk())).toBe('confirmed')
    s.open()
    expect(t.conn.state).toBe('open')
  })

  it('[expirado x restart] boot after expiry with no creds: nothing connects', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    await t.conn.requestPairingCode('5500000000001')
    t.tick(LINK_WINDOW_MS)
    t.windowTimer().fn()
    const t2 = setup()
    await t2.conn.start()
    expect(t2.sockets).toHaveLength(0)
  })
})

describe('volume ownership (r3856 ALTA 2): no lease, no socket', () => {
  it('without the lease: start, openLinkWindow and requestPairingCode create no socket', async () => {
    const t = setup({ registered: true, owner: false })
    await t.conn.start()
    expect(t.sockets).toHaveLength(0)
    await expect(t.conn.openLinkWindow()).rejects.toBeInstanceOf(NotOwnerError)
    expect(t.conn.linkWindowOpen).toBe(false)
    await expect(t.conn.requestPairingCode('5500000000001')).rejects.toBeInstanceOf(NotOwnerError)
    expect(t.sockets).toHaveLength(0)
  })

  it('lease lost while connected: reconnect creates no socket and creds are not saved', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    const s = t.last()
    s.open()
    t.owner.value = false
    const before = fs.readFileSync(authFile(t.authDir, 'creds.json'), 'utf8')
    s.creds!.me = { id: STRANGER_PN }
    s.emit('creds.update', s.creds)
    await flush()
    expect(fs.readFileSync(authFile(t.authDir, 'creds.json'), 'utf8')).toBe(before)
    s.close(Disconnect.connectionLost)
    for (const x of [...t.timers]) x.fn()
    await flush()
    expect(t.sockets).toHaveLength(1)
  })

  it('lease lost between loadAuth and createSocket: the socket factory refuses', async () => {
    const t = setup({ registered: true })
    const orig = (t.conn as any).deps.loadAuth
    ;(t.conn as any).deps.loadAuth = async (d: string) => {
      const a = await orig(d)
      t.owner.value = false
      return a
    }
    await t.conn.start().catch(() => {})
    expect(t.sockets).toHaveLength(0)
  })

  it('without the lease the session files are never wiped', async () => {
    const t = setup({ creds: PROVISIONAL_CREDS, owner: false })
    await t.conn.start()
    expect(t.credsOnDisk()).not.toBeNull()
  })
})

describe('r3937 credential epochs', () => {
  it('T30 restart after refused-account cleanup failure never loads the refused epoch', async () => {
    const authDir = path.join(tmpDir(), 'auth')
    let failRemoval = true
    const t = setup({ authDir, creds: CONFIRMED_CREDS, removeAuthEntry: (file) => {
      if (failRemoval) throw new Error('synthetic remove failure')
      fs.rmSync(file, { recursive: true, force: true })
    } })
    const refusedEpoch = fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8')
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.start()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    socket.open(STRANGER_PN)
    await flush(); await flush()
    expect(fs.existsSync(path.join(authDir, 'epochs', refusedEpoch, 'REVOKED'))).toBe(true)
    // Simulate a pointer swap that failed after the durable tombstone was written.
    fs.writeFileSync(path.join(authDir, 'CURRENT'), refusedEpoch)
    const loads: string[] = []
    const restarted = setup({ authDir, loadAuth: async (dir) => { loads.push(dir); return fakeAuth(false)(dir) } })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
    expect(loads).toHaveLength(0)
    await restarted.conn.openLinkWindow()
    expect(restarted.sockets).toHaveLength(1)
    const activeEpoch = fs.readFileSync(path.join(authDir, 'CURRENT'), 'utf8')
    expect(activeEpoch).not.toBe(refusedEpoch)
    expect(loads).toEqual([path.join(authDir, 'epochs', activeEpoch)])
    expect(fs.existsSync(path.join(authDir, 'epochs', activeEpoch, 'creds.json'))).toBe(false)
    failRemoval = false
  })

  it('T31 relink revokes the old epoch before a failed removal can survive restart', async () => {
    const authDir = path.join(tmpDir(), 'auth')
    const t = setup({ authDir, creds: CONFIRMED_CREDS, removeAuthEntry: () => { throw new Error('synthetic remove failure') } })
    await t.conn.start()
    t.last().close(Disconnect.loggedOut)
    await flush(); await flush()
    const loads: string[] = []
    const restarted = setup({ authDir, loadAuth: async (dir) => { loads.push(dir); return fakeAuth(false)(dir) } })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
    expect(loads).toHaveLength(0)
    await restarted.conn.openLinkWindow()
    expect(restarted.sockets).toHaveLength(1)
  })

  it('T32 lease loss during cleanup retry reports failure and retries after lease recovery', async () => {
    let owns = true
    let losses = 0
    const t = setup({ owns: () => owns, removeAuthEntry: (entry) => {
      if (losses++ < 2) { owns = false; return }
      fs.rmSync(entry, { recursive: true, force: true })
    } })
    t.store.setMeta('account_pn', OWNER_PN)
    await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess(STRANGER_PN)
    socket.open(STRANGER_PN)
    await flush(); await flush()
    expect((t.conn as any).cleanup).toMatchObject({ failed: true })
    owns = true
    await expect(t.conn.openLinkWindow()).rejects.toThrow('auth revocation could not be completed')
    expect((t.conn as any).cleanup).toMatchObject({ failed: true })
    expect(t.sockets).toHaveLength(1)
    owns = true
    await expect(t.conn.openLinkWindow()).resolves.toBeUndefined()
    expect((t.conn as any).cleanup).toBeNull()
    expect(t.sockets).toHaveLength(2)
  })

  it('T33 a delayed confirmed creds writer remains bound to the revoked epoch', async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const t = setup({ beforeCredsWrite: async () => { entered.resolve(); await gate.promise } })
    await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await entered.promise
    const oldEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    socket.close(Disconnect.loggedOut)
    gate.resolve()
    await flush(); await flush()
    const newEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    expect(newEpoch).not.toBe(oldEpoch)
    expect(fs.existsSync(path.join(t.authDir, 'epochs', newEpoch, 'creds.json'))).toBe(false)
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
  })

  it('T34 delayed key writes cannot land in the new epoch', async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const t = setup({ beforeKeyWrite: async () => { entered.resolve(); await gate.promise } })
    await t.conn.openLinkWindow()
    const socket = t.last()
    const keyWrite = socket.keys!.set({ session: { late: { value: 'synthetic' } } })
    await entered.promise
    const oldEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    socket.close(Disconnect.loggedOut)
    const newEpoch = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    gate.resolve()
    await keyWrite
    expect(newEpoch).not.toBe(oldEpoch)
    expect(fs.existsSync(path.join(t.authDir, 'epochs', newEpoch, 'session-late.json'))).toBe(false)
    const restarted = setup({ authDir: t.authDir })
    await restarted.conn.start()
    expect(restarted.sockets).toHaveLength(0)
  })

  it('T33b a retained creds write stays in its captured epoch when the pointer moves without revocation', async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const t = setup({ beforeCredsWrite: async () => { entered.resolve(); await gate.promise } })
    await t.conn.openLinkWindow()
    const socket = t.last()
    socket.pairSuccess()
    await entered.promise
    const captured = fs.readFileSync(path.join(t.authDir, 'CURRENT'), 'utf8')
    const moved = `${Date.now()}-${'a'.repeat(16)}`
    fs.mkdirSync(path.join(t.authDir, 'epochs', moved))
    fs.writeFileSync(path.join(t.authDir, 'CURRENT'), moved)
    gate.resolve()
    await flush(); await flush()
    expect(fs.existsSync(path.join(t.authDir, 'epochs', moved, 'creds.json'))).toBe(false)
    expect(fs.existsSync(path.join(t.authDir, 'epochs', moved, 'confirmed.json'))).toBe(false)
    expect(fs.existsSync(path.join(t.authDir, 'epochs', captured, 'creds.json'))).toBe(true)
  })

  it('T34b a key write issued after the pointer moved never lands in the active epoch', async () => {
    const t = setup()
    await t.conn.openLinkWindow()
    const socket = t.last()
    const moved = `${Date.now()}-${'b'.repeat(16)}`
    fs.mkdirSync(path.join(t.authDir, 'epochs', moved))
    fs.writeFileSync(path.join(t.authDir, 'CURRENT'), moved)
    await socket.keys!.set({ session: { moved: { value: 'synthetic' } } }).catch(() => {}) // refused, or kept in the captured epoch
    expect(fs.existsSync(path.join(t.authDir, 'epochs', moved, 'session-moved.json'))).toBe(false)
  })

  it('T34c a key write of the current epoch that fails rejects, so Baileys sees ENOSPC', async () => {
    const t = setup({ beforeKeyWrite: async () => { throw enospc() } })
    await t.conn.openLinkWindow()
    await expect(t.last().keys!.set({ session: { now: { value: 'synthetic' } } })).rejects.toThrow(/ENOSPC/)
  })

  it('T34d a failing key write of a revoked epoch resolves and logs auth_key_write_failed', async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const t = setup({ beforeKeyWrite: async () => { entered.resolve(); await gate.promise; throw enospc() } })
    await t.conn.openLinkWindow()
    const socket = t.last()
    const keyWrite = socket.keys!.set({ session: { late: { value: 'synthetic' } } })
    await entered.promise
    socket.close(Disconnect.loggedOut)
    gate.resolve()
    await expect(keyWrite).resolves.toBeUndefined()
    const logged = t.lines.map((l) => JSON.parse(l)).filter((l) => l.evt === 'auth_key_write_failed')
    expect(logged).toHaveLength(1)
  })

  it('T35 legacy root credentials without CURRENT are garbage and never load', async () => {
    const authDir = path.join(tmpDir(), 'auth')
    fs.mkdirSync(authDir, { recursive: true })
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
    fs.writeFileSync(path.join(authDir, 'confirmed.json'), JSON.stringify({ id: OWNER_PN, accountHash: 'old' }))
    let loadedDir = ''
    const t = setup({ authDir, initialize: false, loadAuth: async (dir) => { loadedDir = dir; return fakeAuth(false)(dir) } })
    await t.conn.start()
    expect(t.sockets).toHaveLength(0)
    expect(loadedDir).toBe('')
    expect(fs.existsSync(path.join(authDir, 'creds.json'))).toBe(false)
    expect(fs.existsSync(path.join(authDir, 'confirmed.json'))).toBe(false)
  })

  it('T36 an instance without the lease never writes or deletes the volume, even when it reads the state', async () => {
    const authDir = path.join(tmpDir(), 'auth')
    const revoked = '1700000000000-aaaaaaaaaaaaaaaa'
    const old = '1700000000001-bbbbbbbbbbbbbbbb'
    fs.mkdirSync(path.join(authDir, 'epochs', revoked), { recursive: true })
    fs.writeFileSync(path.join(authDir, 'epochs', revoked, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
    fs.writeFileSync(path.join(authDir, 'epochs', revoked, 'REVOKED'), 'revoked')
    fs.mkdirSync(path.join(authDir, 'epochs', old), { recursive: true })
    fs.writeFileSync(path.join(authDir, 'epochs', old, 'session-x.json'), '{}')
    fs.writeFileSync(path.join(authDir, 'CURRENT'), revoked)
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
    const before = volumeSnapshot(authDir)
    const t = setup({ authDir, owner: false, initialize: false })
    await t.conn.start()
    await expect(t.conn.openLinkWindow()).rejects.toBeInstanceOf(NotOwnerError)
    const state = t.conn as any
    expect(() => state.savedStatus()).not.toThrow()
    expect(state.savedStatus()).toBe('none')
    expect(state.confirmedMarkerMatches()).toBe(false)
    expect(state.hasSession()).toBe(false)
    t.conn.closeLinkWindow('expired')
    expect(t.sockets).toHaveLength(0)
    expect(volumeSnapshot(authDir)).toBe(before)
  })

  it('T36b a window timer that fires after the lease is lost never writes or deletes the volume', async () => {
    const authDir = path.join(tmpDir(), 'auth')
    let owned = true
    const t = setup({ authDir, owns: () => owned, initialize: false })
    await t.conn.openLinkWindow()
    owned = false
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
    const before = volumeSnapshot(authDir)
    t.windowTimer().fn()
    expect(volumeSnapshot(authDir)).toBe(before)
  })

  it('T37 a lease lost while a relink collects old epochs fails the wipe without throwing', async () => {
    let owned = true
    let calls = 0
    const t = setup({ registered: true, owns: () => owned, removeAuthEntry: () => {
      calls++
      if (calls === 1) throw new Error('synthetic remove failure') // the pre-revocation collection keeps this epoch
      owned = false // the post-revocation collection loses the lease on its first removal
    } })
    await t.conn.start()
    t.last().open()
    fs.mkdirSync(path.join(t.authDir, 'epochs', '1700000000001-1111111111111111'))
    expect(() => t.last().close(Disconnect.loggedOut)).not.toThrow()
    expect(t.conn.state).toBe('logged_out')
    expect((t.conn as any).revocationPending).toBe(true)
  })
})

describe('r3862: deadline on the confirmation itself, and key files under the lease', () => {
  it('[aguardando codigo x confirmacao apos o prazo, antes do timer] confirmation is refused, nothing persisted or pinned', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    await t.conn.requestPairingCode('5500000000001')
    t.tick(LINK_WINDOW_MS + 1) // past the absolute deadline; the timer callback has NOT run
    s.pairSuccess()
    await flush()
    expect(s.ended).toBe(true)
    expect(t.credsOnDisk()).toBeNull()
    for (const x of [...t.timers]) x.fn()
    s.open()
    expect(t.conn.state).not.toBe('open')
    expect(t.store.getMeta('account_pn')).toBeNull()
    expect(t.lines.some((l) => l.includes('"pairing_unconfirmed"'))).toBe(true)
  })

  it('[confirmado dentro do prazo x open depois do prazo] a confirmation received in time is kept', async () => {
    const t = setup()
    await t.conn.start()
    await t.conn.openLinkWindow()
    const s = t.last()
    t.tick(LINK_WINDOW_MS - 1000)
    s.pairSuccess()
    await flush()
    t.tick(2000)
    t.windowTimer().fn()
    expect(s.ended).toBe(false)
    s.open()
    expect(t.conn.state).toBe('open')
    expect(t.store.getMeta('account_pn')).toBe(OWNER_PN)
  })

  it('key adapter: after another instance takes the stale lease, the old instance cannot write or remove key files', async () => {
    const dir = tmpDir()
    const db = path.join(dir, 'shared.db')
    const a = new Store(db)
    const b = new Store(db)
    let clock = 1_700_000_000_000
    expect(a.acquireLease('A', clock, 30_000)).toBe(true)
    const t = setup({ registered: true, owns: () => a.holdsLease('A', clock, 30_000), authDir: path.join(dir, 'auth') })
    await t.conn.start()
    const s = t.last()
    s.open()
    await s.keys!.set({ session: { x: { v: 1 } } })
    expect(fs.existsSync(authFile(path.join(dir, 'auth'), 'session-x.json'))).toBe(true)
    clock += 31_000
    expect(b.acquireLease('B', clock, 30_000)).toBe(true) // B takes over the stale lease
    await expect(s.keys!.set({ session: { y: { v: 2 } } })).rejects.toBeInstanceOf(NotOwnerError)
    await expect(s.keys!.set({ session: { x: null } })).rejects.toBeInstanceOf(NotOwnerError)
    await expect(s.keys!.get('session', ['x'])).rejects.toBeInstanceOf(NotOwnerError)
    expect(fs.existsSync(authFile(path.join(dir, 'auth'), 'session-y.json'))).toBe(false)
    expect(fs.existsSync(authFile(path.join(dir, 'auth'), 'session-x.json'))).toBe(true)
    a.close()
    b.close()
  })

  it('key adapter: a socket of an older generation cannot touch key files', async () => {
    const t = setup({ registered: true })
    await t.conn.start()
    const old = t.last()
    old.open()
    old.close(Disconnect.connectionLost)
    t.timers.at(-1)!.fn()
    await flush()
    expect(t.sockets).toHaveLength(2)
    await expect(old.keys!.set({ session: { z: { v: 3 } } })).rejects.toBeInstanceOf(NotOwnerError)
    expect(fs.existsSync(authFile(t.authDir, 'session-z.json'))).toBe(false)
    await t.last().keys!.set({ session: { z: { v: 3 } } })
    expect(fs.existsSync(authFile(t.authDir, 'session-z.json'))).toBe(true)
  })
})
