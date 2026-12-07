import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AntiBanGuard, levelOf, scoreAt } from '../src/wa/antiban.js'
import { ALICE_PN, BOB_PN, captureLogger, tmpDir } from './fakes.js'

// Synthetic clock: only Date is faked, so AntiBanGuard (which defaults to Date.now) and baileys-antiban agree.
const T0 = 1_700_000_000_000
const MIN = 60_000
const HOUR = 3_600_000

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})

afterEach(() => {
  vi.useRealTimers()
})

function open(dir: string, owner = true) {
  const { log, lines } = captureLogger()
  const g = new AntiBanGuard({ statePath: path.join(dir, 'antiban.json'), isOwner: () => owner, log })
  return { g, lines }
}

/** A new guard on the same directory, as after a process restart. Reads the state like index.ts does. */
function reboot(dir: string, owner = true) {
  const r = open(dir, owner)
  r.g.load()
  return r
}

const setTime = (t: number) => vi.setSystemTime(t)

describe('risk model: baileys-antiban 3.8.1 weights and decay', () => {
  it('one 403 is high at once and falls to medium after about 30 s', () => {
    const events = [{ t: 'forbidden' as const, at: T0 }]
    expect(scoreAt(events, T0)).toBe(40)
    expect(levelOf(40)).toBe('high')
    expect(scoreAt(events, T0 + 31_000)).toBe(39)
    expect(levelOf(39)).toBe('medium')
    const { g } = open(tmpDir())
    g.onDisconnect(403)
    expect(g.riskHigh()).toBe(true)
    setTime(T0 + 20_000)
    expect(g.riskHigh()).toBe(true)
    setTime(T0 + 31_000)
    expect(g.riskHigh()).toBe(false)
  })

  it('D: a restart (515) and a normal close (428) are not bad disconnects', () => {
    const { g } = open(tmpDir())
    for (let i = 0; i < 6; i++) {
      g.onDisconnect(515)
      g.onDisconnect(428)
    }
    expect(g.status(false)).toMatchObject({ risk: 'low', score: 0, disconnects_last_hour: 0 })
    expect(g.riskHigh()).toBe(false)
    expect((g as any).health.getStatus().stats.disconnectsLastHour).toBe(0)
  })

  it('other close codes count as disconnects', () => {
    const { g } = open(tmpDir())
    for (let i = 0; i < 3; i++) g.onDisconnect(408)
    expect(g.status(false)).toMatchObject({ risk: 'medium', score: 30, disconnects_last_hour: 3 })
  })

  it('reconnectHint: 412 waits 30 s, 429 waits 300 s, 503 waits 60 s, any other code waits 0', () => {
    const { g } = open(tmpDir())
    expect(g.reconnectHint(412)).toBe(30_000)
    expect(g.reconnectHint(429)).toBe(300_000)
    expect(g.reconnectHint(503)).toBe(60_000)
    expect(g.reconnectHint(408)).toBe(0)
    expect(g.reconnectHint(undefined)).toBe(0)
  })
})

describe('E: a restart keeps the risk of a run without restart', () => {
  it('a bad event at t0 and a restart later give the same risk, score and counts', () => {
    const live = open(tmpDir()).g
    const dirRestarted = tmpDir()
    const first = open(dirRestarted).g
    for (const g of [live, first]) {
      for (let i = 0; i < 4; i++) g.onDisconnect(408)
      g.onDisconnect(403)
    }
    for (const minutes of [10, 30, 45]) {
      setTime(T0 + minutes * MIN)
      const restarted = reboot(dirRestarted).g.status(false)
      const same = live.status(false)
      expect(restarted, `at +${minutes} min`).toEqual(same)
    }
    setTime(T0 + 10 * MIN)
    expect(live.status(false)).toMatchObject({ risk: 'high', score: 50 })
  })
})

describe('F: the clock', () => {
  it('events from the future are discarded, and a saved hold never lasts past one hour', () => {
    const dir = tmpDir()
    open(dir).g.onDisconnect(403)
    setTime(T0 - HOUR)
    const r = reboot(dir)
    expect(r.g.status(false).score).toBe(0)
    expect(r.g.riskHigh()).toBe(true)
    setTime(T0)
    expect(r.g.riskHigh()).toBe(false)
  })

  it('a held_until far in the future is capped at one hour after the load', () => {
    const dir = tmpDir()
    fs.writeFileSync(
      path.join(dir, 'antiban.json'),
      JSON.stringify({ v: 1, risk: 'high', held_until: T0 + 10 * HOUR, events: [], warmup: null, chats: [] }),
    )
    const r = reboot(dir)
    expect(r.g.riskHigh()).toBe(true)
    setTime(T0 + HOUR)
    expect(r.g.riskHigh()).toBe(false)
  })
})

describe('G: the state file is read after the lease; an invalid file means zero risk', () => {
  it('a truncated antiban.json starts with zero risk, logs antiban_state_invalid and does not throw', () => {
    const dir = tmpDir()
    open(dir).g.onDisconnect(403)
    const file = path.join(dir, 'antiban.json')
    const full = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, full.slice(0, Math.floor(full.length / 2)))
    const r = open(dir)
    expect(() => r.g.load()).not.toThrow()
    expect(r.g.riskHigh()).toBe(false)
    expect(r.g.status(false)).toMatchObject({ risk: 'low', score: 0 })
    expect(r.lines.some((l) => l.includes('"antiban_state_invalid"'))).toBe(true)
  })

  it('a missing antiban.json is zero risk and is not logged as invalid', () => {
    const r = open(tmpDir())
    expect(() => r.g.load()).not.toThrow()
    expect(r.g.status(false)).toMatchObject({ risk: 'low', score: 0 })
    expect(r.lines.some((l) => l.includes('"antiban_state_invalid"'))).toBe(false)
  })
})

describe('f: the state file is written only by the owner, with mode 600', () => {
  it('a process without the lease never writes it', () => {
    const dir = tmpDir()
    open(dir, false).g.onDisconnect(403)
    expect(fs.existsSync(path.join(dir, 'antiban.json'))).toBe(false)
  })

  it('the owner writes it with mode 600', () => {
    const dir = tmpDir()
    open(dir, true).g.onDisconnect(403)
    const file = path.join(dir, 'antiban.json')
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600')
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).events).toEqual([{ t: 'forbidden', at: T0 }])
  })
})

describe('send checks at the adapter', () => {
  it('high risk blocks a send with SendBlocked("risk")', async () => {
    const { g } = open(tmpDir())
    g.onDisconnect(403)
    await expect(g.beforeSend(ALICE_PN, 'oi')).rejects.toMatchObject({ reason: 'risk' })
  })

  it('a 463 marks the timelock and blocks a new chat', async () => {
    const { g } = open(tmpDir())
    g.onSendError({ output: { statusCode: 463 } })
    expect(g.status(false)).toMatchObject({ timelocked: true })
    await expect(g.beforeSend(BOB_PN, 'oi')).rejects.toMatchObject({ reason: 'timelock' })
  })

  it('a healthy send gets a delay of zero or more', async () => {
    const { g } = open(tmpDir())
    await expect(g.beforeSend(ALICE_PN, 'oi')).resolves.toBeGreaterThanOrEqual(0)
  })

  it('afterSend counts in the warm-up and in the rate limiter', () => {
    const { g } = open(tmpDir())
    g.afterSend(ALICE_PN, 'oi')
    expect(g.status(false).warmup.today_sent).toBe(1)
    expect((g as any).limiter.getStats().lastMinute).toBe(1)
  })

  it('the status has no number, JID or text', () => {
    const { g } = open(tmpDir())
    g.afterSend(ALICE_PN, 'texto sintetico')
    g.onDisconnect(403)
    g.onSendError({ output: { statusCode: 463 } })
    const json = JSON.stringify(g.status(true))
    expect(json).not.toMatch(/\d{10,}/)
    expect(json).not.toContain('@')
    expect(json).not.toContain('texto sintetico')
  })
})
