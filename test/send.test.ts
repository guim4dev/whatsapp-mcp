import { describe, expect, it } from 'vitest'
import { SendBlocked, SendGuard, canonicalPn } from '../src/wa/send.js'
import { ALICE_LID, ALICE_PN, BOB_PN, GROUP, OWNER_PN, memStore } from './fakes.js'

const noSleep = async () => {}

function guard(opts: Partial<ConstructorParameters<typeof SendGuard>[1]> = {}, store = memStore()) {
  store.setMeta('account_pn', OWNER_PN)
  return { store, g: new SendGuard(store, { allowSend: true, allowlist: ['self', '55 00 0000-00002'], perMinute: 2, perHour: 10, perDay: 20, ...opts }) }
}

const reason = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return (e as SendBlocked).reason
  }
  return 'passed'
}

describe('send guard', () => {
  it('is disabled by default config', () => {
    const { g } = guard({ allowSend: false })
    expect(reason(() => g.check(ALICE_PN, 'oi'))).toBe('disabled')
  })

  it('accepts only canonical individual phone-number targets', () => {
    expect(canonicalPn('+55 (00) 0000-00002')).toBe(ALICE_PN)
    expect(canonicalPn(ALICE_PN)).toBe(ALICE_PN)
    for (const bad of [ALICE_LID, GROUP, 'status@broadcast', '123@newsletter', 'Alice', '5500000000002:3@s.whatsapp.net', '12345']) {
      expect(canonicalPn(bad)).toBeNull()
    }
    const { g } = guard()
    expect(reason(() => g.check(ALICE_LID, 'oi'))).toBe('invalid')
    expect(reason(() => g.check(GROUP, 'oi'))).toBe('invalid')
  })

  it('allowlist is enforced; self only when "self" is listed; LID aliases never authorise', () => {
    const { g, store } = guard()
    store.setLidMapping(ALICE_LID, BOB_PN) // a stale/forged alias must not matter
    expect(g.check(ALICE_PN, 'oi')).toBe(ALICE_PN)
    expect(g.check(OWNER_PN, 'oi')).toBe(OWNER_PN)
    expect(reason(() => g.check(BOB_PN, 'oi'))).toBe('not_allowlisted')
    const noSelf = guard({ allowlist: [ALICE_PN] }).g
    expect(reason(() => noSelf.check(OWNER_PN, 'oi'))).toBe('not_allowlisted')
  })

  it('rate limit is consumed before the send and survives a new guard (restart)', async () => {
    const { g, store } = guard()
    await g.run(ALICE_PN, 'um', 0, noSleep, async () => 'ok')
    await g.run(ALICE_PN, 'dois', 0, noSleep, async () => {
      throw new Error('reply lost')
    }).catch(() => {})
    const restarted = new SendGuard(store, { allowSend: true, allowlist: [ALICE_PN], perMinute: 2, perHour: 10, perDay: 20 })
    expect(reason(() => restarted.check(ALICE_PN, 'tres'))).toBe('rate_minute')
  })

  it('hour and day limits', () => {
    let now = 1_700_000_000_000
    const { g, store } = guard({ perMinute: 100, perHour: 3, perDay: 4, now: () => now })
    for (let i = 0; i < 3; i++) store.recordSend(ALICE_PN, Math.floor(now / 1000) - 100)
    expect(reason(() => g.check(ALICE_PN, 'x'))).toBe('rate_hour')
    now += 2 * 3600 * 1000
    store.recordSend(ALICE_PN, Math.floor(now / 1000) - 7200 + 10)
    expect(reason(() => g.check(ALICE_PN, 'x'))).toBe('rate_day')
  })

  it('concurrent sends: only one runs; the other is refused without sending', async () => {
    const { g } = guard({ perMinute: 10 })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const sent: string[] = []
    const first = g.run(ALICE_PN, 'a', 0, () => gate, async (j) => sent.push(j))
    await expect(g.run(ALICE_PN, 'b', 0, noSleep, async (j) => sent.push(j))).rejects.toMatchObject({ reason: 'busy' })
    release()
    await first
    expect(sent).toEqual([ALICE_PN])
  })

  it('rejects empty and oversized text', () => {
    const { g } = guard()
    expect(reason(() => g.check(ALICE_PN, '  '))).toBe('invalid')
    expect(reason(() => g.check(ALICE_PN, 'x'.repeat(5000)))).toBe('invalid')
  })
})
