import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AntiBanGuard } from '../src/wa/antiban.js'
import { Disconnect, RISK_RECHECK_MS, WhatsAppConnection } from '../src/wa/connection.js'
import { CONFIRMED_CREDS, FakeSocket, captureLogger, fakeAuth, memStore, tmpDir } from './fakes.js'

const T0 = 1_700_000_000_000
const flush = () => new Promise((r) => setImmediate(r))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

/** A confirmed session on disk, same layout as test/connection.test.ts. */
function seedSession(authDir: string) {
  const epoch = '1700000000000-abcdef0123456789'
  const dir = path.join(authDir, 'epochs', epoch)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(authDir, 'CURRENT'), epoch)
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
  const accountHash = createHash('sha256').update(JSON.stringify(CONFIRMED_CREDS.account)).digest('hex')
  fs.writeFileSync(path.join(dir, 'confirmed.json'), JSON.stringify({ id: CONFIRMED_CREDS.me.id, accountHash }))
}

function harness(opts: { session?: boolean; antiban?: AntiBanGuard; authDir?: string } = {}) {
  const authDir = opts.authDir ?? path.join(tmpDir(), 'auth')
  if (opts.session) seedSession(authDir)
  const { log, lines } = captureLogger()
  const sockets: FakeSocket[] = []
  const timers: { fn: () => void; ms: number }[] = []
  const conn = new WhatsAppConnection({
    authDir,
    store: memStore(),
    log,
    ownsVolume: () => true,
    loadAuth: fakeAuth(false),
    createSocket: (auth) => {
      const s = new FakeSocket()
      s.creds = auth.creds
      s.keys = auth.keys
      sockets.push(s)
      return s
    },
    setTimer: (fn, ms) => {
      const t = { fn, ms }
      timers.push(t)
      return t
    },
    clearTimer: (t) => {
      const i = timers.indexOf(t as { fn: () => void; ms: number })
      if (i >= 0) timers.splice(i, 1)
    },
    antiban: opts.antiban,
  })
  /** Runs the most recent pending timer, as the event loop would. */
  const fireLast = async () => {
    const t = timers.pop()
    if (!t) throw new Error('no pending timer')
    t.fn()
    await flush()
    await flush()
  }
  return { conn, sockets, timers, lines, authDir, last: () => sockets.at(-1)!, fireLast }
}

const guardAt = (statePath: string) => new AntiBanGuard({ statePath, isOwner: () => true, log: captureLogger().log })

describe('anti-ban hold on reconnect (item 3)', () => {
  it('high risk holds a reconnect: no socket, reconnect_held is logged, and the re-check connects when the risk falls', async () => {
    const antiban = guardAt(path.join(tmpDir(), 'antiban.json'))
    const h = harness({ session: true, antiban })
    await h.conn.start()
    h.last().open()
    antiban.onDisconnect(403)
    h.last().close(Disconnect.connectionLost)
    await h.fireLast()
    expect(h.sockets).toHaveLength(1)
    expect(h.conn.reconnectHeld).toBe(true)
    expect(h.conn.state).toBe('connecting')
    expect(h.lines.some((l) => l.includes('"reconnect_held"'))).toBe(true)
    vi.setSystemTime(T0 + RISK_RECHECK_MS)
    await h.fireLast()
    expect(h.sockets).toHaveLength(2)
    expect(h.conn.reconnectHeld).toBe(false)
  })

  it('a restart (515) inside the link window is not held, even with high risk', async () => {
    const antiban = guardAt(path.join(tmpDir(), 'antiban.json'))
    antiban.onDisconnect(403)
    const h = harness({ antiban })
    await h.conn.openLinkWindow()
    h.last().pairSuccess()
    await flush()
    h.last().close(Disconnect.restartRequired)
    const restart = h.timers.find((t) => t.ms === 0)!
    restart.fn()
    await flush()
    await flush()
    expect(h.sockets).toHaveLength(2)
    expect(h.lines.some((l) => l.includes('"reconnect_held"'))).toBe(false)
  })

  it('an open link window is never held: openLinkWindow connects even with high risk', async () => {
    const antiban = guardAt(path.join(tmpDir(), 'antiban.json'))
    antiban.onDisconnect(403)
    const h = harness({ antiban })
    await h.conn.openLinkWindow()
    expect(h.sockets).toHaveLength(1)
    expect(h.conn.reconnectHeld).toBe(false)
  })

  it('relink (401) and stop (440) keep their old behaviour with high risk', async () => {
    // The socket connects first (risk still low); the 403 arrives before the close.
    const aGuard = guardAt(path.join(tmpDir(), 'antiban.json'))
    const a = harness({ session: true, antiban: aGuard })
    await a.conn.start()
    a.last().open()
    aGuard.onDisconnect(403)
    a.last().close(Disconnect.loggedOut)
    expect(a.conn.state).toBe('logged_out')
    expect(a.timers).toHaveLength(0)
    expect(a.conn.reconnectHeld).toBe(false)

    const bGuard = guardAt(path.join(tmpDir(), 'antiban.json'))
    const b = harness({ session: true, antiban: bGuard })
    await b.conn.start()
    bGuard.onDisconnect(403)
    b.last().close(Disconnect.connectionReplaced)
    expect(b.conn.stopped).toBe(true)
    expect(b.timers).toHaveLength(0)
  })

  it('429 waits at least 300 s, 412 at least 30 s and 503 at least 60 s; other codes keep the jittered backoff', async () => {
    const delays: Record<number, number> = {}
    for (const code of [429, 412, 503, 408]) {
      const h = harness({ session: true, antiban: guardAt(path.join(tmpDir(), 'antiban.json')) })
      await h.conn.start()
      h.last().open()
      h.last().close(code)
      delays[code] = h.timers.at(-1)!.ms
    }
    expect(delays[429]).toBeGreaterThanOrEqual(300_000)
    expect(delays[412]).toBeGreaterThanOrEqual(30_000)
    expect(delays[503]).toBeGreaterThanOrEqual(60_000)
    expect(delays[408]).toBeGreaterThanOrEqual(800)
    expect(delays[408]).toBeLessThanOrEqual(1200)
  })

  it('a process that starts with a saved session and high risk does not connect; it connects when the risk falls', async () => {
    const antiban = guardAt(path.join(tmpDir(), 'antiban.json'))
    antiban.onDisconnect(403)
    const h = harness({ session: true, antiban })
    await h.conn.start()
    expect(h.sockets).toHaveLength(0)
    expect(h.conn.reconnectHeld).toBe(true)
    expect(h.timers.at(-1)!.ms).toBe(RISK_RECHECK_MS)
    vi.setSystemTime(T0 + 31_000)
    await h.fireLast()
    expect(h.sockets).toHaveLength(1)
  })

  it('A: a restart on the same directory keeps the hold until the risk falls (fake clock)', async () => {
    const dir = tmpDir()
    const statePath = path.join(dir, 'antiban.json')
    guardAt(statePath).onDisconnect(403)
    vi.setSystemTime(T0 + 10_000)
    const rebooted = guardAt(statePath)
    rebooted.load()
    const h = harness({ session: true, antiban: rebooted, authDir: path.join(dir, 'auth') })
    await h.conn.start()
    expect(h.sockets).toHaveLength(0)
    expect(h.conn.reconnectHeld).toBe(true)
    await h.fireLast()
    expect(h.sockets).toHaveLength(0)
    vi.setSystemTime(T0 + 31_000)
    await h.fireLast()
    expect(h.sockets).toHaveLength(1)
  })
})
