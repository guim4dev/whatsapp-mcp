import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Disconnect, LINK_WINDOW_MS, WhatsAppConnection, backoffMs, classifyDisconnect } from '../src/wa/connection.js'
import { FakeSocket, OWNER_PN, STRANGER_PN, captureLogger, fakeAuth, memStore, tmpDir } from './fakes.js'

function setup(opts: { registered?: boolean } = {}) {
  const dir = tmpDir()
  const authDir = path.join(dir, 'auth')
  const store = memStore()
  const sockets: FakeSocket[] = []
  const timers: { fn: () => void; ms: number }[] = []
  let now = 1_700_000_000_000
  if (opts.registered) {
    fs.mkdirSync(authDir, { recursive: true })
    fs.writeFileSync(path.join(authDir, 'creds.json'), JSON.stringify({ registered: true, me: { id: OWNER_PN } }))
  }
  const { log } = captureLogger()
  const conn = new WhatsAppConnection({
    authDir,
    store,
    log,
    loadAuth: fakeAuth(false),
    createSocket: () => {
      const s = new FakeSocket()
      sockets.push(s)
      return s
    },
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
  return { conn, store, sockets, timers, authDir, tick: (ms: number) => (now += ms), last: () => sockets[sockets.length - 1]! }
}

const flush = () => new Promise((r) => setImmediate(r))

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
    expect(fs.readdirSync(t.authDir)).toHaveLength(0)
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
    s.open(STRANGER_PN)
    expect(t.conn.state).toBe('logged_out')
    expect(t.conn.refused).toBe('account_mismatch')
    s.emit('messages.upsert', { messages: [{ key: { remoteJid: STRANGER_PN, id: 'X' }, message: { conversation: 'nao guardar' }, messageTimestamp: 1 }] })
    expect(t.store.counts().messages).toBe(0)
    await flush()
    expect(s.loggedOut).toBe(true)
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
