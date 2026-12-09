import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Store } from '../src/db.js'
import { MAX_CAPTION, MAX_TEXT, SendBlocked, SendGuard, canonicalGroup, canonicalPn } from '../src/wa/send.js'
import { ALICE_LID, ALICE_PN, BOB_PN, GROUP, OWNER_PN, memStore, tmpDir } from './fakes.js'

const noSleep = async () => {}
type B = { generation: number; accountPn: string }

/** A controllable stand-in for the connection's verified binding. */
function link(initial: B | null = { generation: 1, accountPn: OWNER_PN }) {
  const l = {
    current: initial,
    binding: () => l.current,
    stillBound: (b: B) => !!l.current && l.current.generation === b.generation && l.current.accountPn === b.accountPn,
  }
  return l
}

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

const ok = async () => 'ok'

describe('send guard: policy', () => {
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
    expect(reason(() => g.check(GROUP, 'oi'))).toBe('not_allowlisted')
  })

  it('a group is a target only by its exact jid, and only when that jid is on the allowlist', () => {
    expect(canonicalGroup(GROUP)).toBe(GROUP)
    expect(canonicalGroup(' ' + GROUP + ' ')).toBe(GROUP)
    expect(canonicalGroup('5500000000002-1600000000@g.us')).toBe('5500000000002-1600000000@g.us')
    for (const bad of ['Grupo Teste', '120363000000000001', '120363000000000001@g.us.evil', 'abc@g.us', '120363000000000001:2@g.us', ALICE_PN, 'status@broadcast']) {
      expect(canonicalGroup(bad)).toBeNull()
    }
    const on = guard({ allowlist: [GROUP] }).g
    expect(on.check(GROUP, 'oi')).toBe(GROUP)
    expect(reason(() => on.check(ALICE_PN, 'oi'))).toBe('not_allowlisted')
    expect(reason(() => guard().g.check(GROUP, 'oi'))).toBe('not_allowlisted')
    expect(reason(() => guard({ allowlist: [GROUP] }).g.check('Grupo Teste', 'oi'))).toBe('invalid')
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

  it('"*" admits any valid target but still rejects invalid ones and needs ALLOW_SEND', () => {
    const all = guard({ allowlist: ['*'] }).g
    expect(all.check(BOB_PN, 'oi')).toBe(BOB_PN)
    expect(all.check(GROUP, 'oi')).toBe(GROUP)
    expect(all.check(OWNER_PN, 'oi')).toBe(OWNER_PN)
    expect(reason(() => all.check(ALICE_LID, 'oi'))).toBe('invalid')
    expect(reason(() => all.check('Grupo Teste', 'oi'))).toBe('invalid')
    expect(reason(() => guard({ allowlist: ['*'], allowSend: false }).g.check(BOB_PN, 'oi'))).toBe('disabled')
  })

  it('rejects empty and oversized text', () => {
    const { g } = guard()
    expect(reason(() => g.check(ALICE_PN, '  '))).toBe('invalid')
    expect(reason(() => g.check(ALICE_PN, 'x'.repeat(5000)))).toBe('invalid')
  })
})

describe('send guard: checkTarget and writes without text', () => {
  it('checkTarget applies the target policy alone: no text check and no quota', () => {
    const { g, store } = guard()
    expect(g.checkTarget(ALICE_PN)).toBe(ALICE_PN)
    expect(g.checkTarget(OWNER_PN)).toBe(OWNER_PN)
    expect(reason(() => g.checkTarget(BOB_PN))).toBe('not_allowlisted')
    expect(reason(() => g.checkTarget(ALICE_LID))).toBe('invalid')
    expect(store.sendsSince(0)).toBe(0)
  })

  it('checkTarget refuses every target while ALLOW_SEND is off', () => {
    const { g } = guard({ allowSend: false })
    expect(reason(() => g.checkTarget(ALICE_PN))).toBe('disabled')
  })

  it('checkTarget takes a group only by its exact jid, and only when that jid is on the allowlist', () => {
    const { g } = guard({ allowlist: ['self', GROUP] })
    expect(g.checkTarget(GROUP)).toBe(GROUP)
    expect(reason(() => g.checkTarget('120363000000000002@g.us'))).toBe('not_allowlisted')
    expect(reason(() => g.checkTarget('Grupo Teste'))).toBe('invalid')
  })

  it('a write without text (a reaction) spends the same quota as a text send', async () => {
    const { g } = guard({ perMinute: 2 })
    await g.run(ALICE_PN, { kind: 'text', text: 'um' }, link(), 0, noSleep, ok)
    await g.run(ALICE_PN, { kind: 'reaction' }, link(), 0, noSleep, ok)
    await expect(g.run(ALICE_PN, { kind: 'presence' }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'rate_minute' })
  })

  it('a media caption has the caption limit; a text message has MAX_TEXT', async () => {
    const { g } = guard({ perMinute: 100, perHour: 100, perDay: 100 })
    const longer = 'x'.repeat(MAX_CAPTION + 1)
    await expect(g.run(ALICE_PN, { kind: 'media', text: longer }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'invalid' })
    await expect(g.run(ALICE_PN, { kind: 'text', text: longer }, link(), 0, noSleep, ok)).resolves.toMatchObject({ jid: ALICE_PN })
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x'.repeat(MAX_TEXT + 1) }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'invalid' })
  })
})

describe('send guard: admission and binding', () => {
  it('quota is consumed before the send, a lost reply still counts, and a restart does not reset it', async () => {
    const { g, store } = guard()
    await g.run(ALICE_PN, { kind: 'text', text: 'um' }, link(), 0, noSleep, ok)
    await g.run(ALICE_PN, { kind: 'text', text: 'dois' }, link(), 0, noSleep, async () => {
      throw new Error('reply lost')
    }).catch(() => {})
    const restarted = new SendGuard(store, { allowSend: true, allowlist: [ALICE_PN], perMinute: 2, perHour: 10, perDay: 20 })
    await expect(restarted.run(ALICE_PN, { kind: 'text', text: 'tres' }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'rate_minute' })
  })

  it('hour and day limits', async () => {
    let now = 1_700_000_000_000
    const { g, store } = guard({ perMinute: 100, perHour: 3, perDay: 4, now: () => now })
    for (let i = 0; i < 3; i++) store.recordSend(ALICE_PN, Math.floor(now / 1000) - 100)
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'rate_hour' })
    now += 2 * 3600 * 1000
    store.recordSend(ALICE_PN, Math.floor(now / 1000) - 7200 + 10)
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'rate_day' })
  })

  it('two database connections (two processes) cannot both take the last slot', () => {
    const file = path.join(tmpDir(), 'shared.db')
    const a = new Store(file)
    const b = new Store(file)
    const limits = { perMinute: 1, perHour: 10, perDay: 10 }
    // Interleave: both "see" an empty log first, then both try to admit.
    expect(a.sendsSince(0)).toBe(0)
    expect(b.sendsSince(0)).toBe(0)
    const r1 = a.admitSend(ALICE_PN, 1000, limits)
    const r2 = b.admitSend(ALICE_PN, 1000, limits)
    expect([r1, r2].filter((r) => r === null)).toHaveLength(1)
    expect(a.sendsSince(0)).toBe(1)
    a.close()
    b.close()
  })

  it('concurrent sends in one process: only one runs; the other is refused without sending', async () => {
    const { g } = guard({ perMinute: 10 })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const sent: string[] = []
    const first = g.run(ALICE_PN, { kind: 'text', text: 'a' }, link(), 0, () => gate, async (j) => sent.push(j))
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'b' }, link(), 0, noSleep, async (j) => sent.push(j))).rejects.toMatchObject({ reason: 'busy' })
    release()
    await first
    expect(sent).toEqual([ALICE_PN])
  })

  it('refuses when the link is not verified, and when it changes during the delay', async () => {
    const { g } = guard({ perMinute: 10 })
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, link(null), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'stale' })
    const l = link()
    const sent: string[] = []
    const swap = async () => {
      l.current = { generation: 2, accountPn: OWNER_PN } // reconnect happened while waiting
    }
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, l, 0, swap, async (j) => sent.push(j))).rejects.toMatchObject({ reason: 'stale' })
    const l2 = link()
    await expect(
      g.run(ALICE_PN, { kind: 'text', text: 'x' }, l2, 0, async () => {
        l2.current = { generation: 1, accountPn: BOB_PN } // another account
      }, async (j) => sent.push(j)),
    ).rejects.toMatchObject({ reason: 'stale' })
    expect(sent).toHaveLength(0)
  })

  it('refuses without the single-owner lease', async () => {
    let owner = false
    const { g } = guard({ isOwner: () => owner })
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, link(), 0, noSleep, ok)).rejects.toMatchObject({ reason: 'lease' })
    owner = true
    await expect(g.run(ALICE_PN, { kind: 'text', text: 'x' }, link(), 0, noSleep, ok)).resolves.toMatchObject({ jid: ALICE_PN })
  })
})

describe('single-owner lease', () => {
  it('second instance waits until the first releases or goes stale', () => {
    const file = path.join(tmpDir(), 'lease.db')
    const a = new Store(file)
    const b = new Store(file)
    expect(a.acquireLease('A', 1000, 30_000)).toBe(true)
    expect(b.acquireLease('B', 2000, 30_000)).toBe(false)
    expect(a.renewLease('A', 20_000)).toBe(true)
    expect(b.acquireLease('B', 40_000, 30_000)).toBe(false)
    expect(b.acquireLease('B', 60_000, 30_000)).toBe(true) // A stale
    expect(a.renewLease('A', 61_000)).toBe(false) // A learns it lost the lease
    expect(a.holdsLease('A', 61_000, 30_000)).toBe(false)
    b.releaseLease('B')
    expect(a.acquireLease('A', 62_000, 30_000)).toBe(true)
    a.close()
    b.close()
  })
})
