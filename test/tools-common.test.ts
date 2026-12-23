import { describe, expect, it } from 'vitest'
import { SendGuard } from '../src/wa/send.js'
import { ToolError, assertSafeContent, createReadLimiter, writeGuarded, type ToolContext } from '../src/mcp/tools-common.js'
import { ALICE_PN, FakeSocket, OWNER_LID, OWNER_PN, memStore } from './fakes.js'

/** A tool context over an open, verified link to the fake socket. */
function ctxWith(sock: FakeSocket, opts: { allowSend?: boolean } = {}): ToolContext {
  const store = memStore()
  store.setMeta('account_pn', OWNER_PN)
  const guard = new SendGuard(store, { allowSend: opts.allowSend ?? true, allowlist: [ALICE_PN], perMinute: 50, perHour: 500, perDay: 500 })
  return {
    store,
    guard,
    conn: {
      state: 'open',
      socket: sock,
      me: { pn: OWNER_PN, lid: OWNER_LID, name: 'Dono' },
      lastDisconnect: null,
      stopped: false,
      refused: null,
      receiving: { sinceMs: 0, lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null },
      backlog: null,
      binding: () => ({ generation: 1, accountPn: OWNER_PN }),
      stillBound: () => true,
    },
    timeZone: 'America/Sao_Paulo',
    sleep: async () => {},
  }
}

describe('assertSafeContent', () => {
  it('refuses a url or a directPath key at any depth', () => {
    expect(() => assertSafeContent({ image: { url: '/etc/passwd' } })).toThrow(ToolError)
    expect(() => assertSafeContent({ text: 'oi', contextInfo: { directPath: '/x' } })).toThrow(ToolError)
  })

  it('refuses a media field that is not a Buffer: a file: or http: string, a path, or an object', () => {
    expect(() => assertSafeContent({ document: 'file:///x' })).toThrow(ToolError)
    expect(() => assertSafeContent({ video: { url: 'http://10.0.0.1/x' } })).toThrow(ToolError)
    expect(() => assertSafeContent({ sticker: '/tmp/s.webp' })).toThrow(ToolError)
  })

  it('accepts text and Buffer media', () => {
    expect(() => assertSafeContent({ text: 'oi', mentions: [ALICE_PN] })).not.toThrow()
    expect(() => assertSafeContent({ image: Buffer.from([0x89, 0x50]), mimetype: 'image/png', caption: 'x' })).not.toThrow()
  })
})

describe('writeGuarded', () => {
  const unsafe = [{ image: { url: '/etc/passwd' } }, { document: 'file:///x' }, { video: { url: 'http://10.0.0.1/x' } }]

  it('refuses url and path media, and nothing reaches the socket or the quota', async () => {
    const sock = new FakeSocket()
    const ctx = ctxWith(sock)
    for (const content of unsafe) {
      await expect(writeGuarded(ctx, { target: ALICE_PN, kind: 'media', text: 'x', content } as any)).rejects.toThrow(ToolError)
    }
    expect(sock.sent).toEqual([])
    expect(sock.sentImages).toEqual([])
    expect(ctx.store.sendsSince(0)).toBe(0)
  })

  it('refuses unsafe content before the policy check: a locked server still reports the content error', async () => {
    const sock = new FakeSocket()
    const ctx = ctxWith(sock, { allowSend: false })
    for (const content of unsafe) {
      await expect(writeGuarded(ctx, { target: ALICE_PN, kind: 'media', text: 'x', content } as any)).rejects.toThrow(ToolError)
    }
  })

  it('sends a Buffer image through the guard and spends one quota slot', async () => {
    const sock = new FakeSocket()
    const ctx = ctxWith(sock)
    const r = await writeGuarded(ctx, {
      target: ALICE_PN,
      kind: 'media',
      text: 'legenda',
      content: { image: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimetype: 'image/png', caption: 'legenda' },
    })
    expect(r.jid).toBe(ALICE_PN)
    expect(sock.sentImages).toEqual([{ jid: ALICE_PN, bytes: 4, mimetype: 'image/png', caption: 'legenda' }])
    expect(ctx.store.sendsSince(0)).toBe(1)
  })
})

describe('readLimiter', () => {
  it('allows 10 reads a minute, refuses the 11th and names the kind, then refills', () => {
    let t = 0
    const lim = createReadLimiter({ perMinute: 10, perHour: 60, now: () => t })
    for (let i = 0; i < 10; i++) lim.take('get_profile')
    expect(() => lim.take('get_profile')).toThrow(ToolError)
    expect(() => lim.take('get_profile')).toThrow(/read limit reached for get_profile: try again in/)
    t += 6_000 // the minute bucket refills one token in 6 s
    expect(() => lim.take('get_profile')).not.toThrow()
  })

  it('caps 60 reads an hour even while the minute bucket still has tokens', () => {
    const lim = createReadLimiter({ perMinute: 100, perHour: 60, now: () => 0 })
    for (let i = 0; i < 60; i++) lim.take('group_metadata')
    expect(() => lim.take('group_metadata')).toThrow(/read limit reached for group_metadata/)
  })
})
