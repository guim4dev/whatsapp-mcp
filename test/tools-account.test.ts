import { describe, expect, it } from 'vitest'
import { SendBlocked, SendGuard } from '../src/wa/send.js'
import { ToolError, assertSafeContent, assertStoredMediaLocation, writeGuarded, type ToolContext } from '../src/mcp/tools-common.js'
import { ALICE_PN, FakeSocket, GROUP, OWNER_LID, OWNER_PN, STRANGER_PN, memStore } from './fakes.js'

// Bare number, as a client sends it: canonicalises to ALICE_PN.
const ALICE = '5500000000002'

/** Download fields of a stored media message, as the ingest keeps them (media_raw). */
const MEDIA = {
  url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m269/abc',
  directPath: '/o1/v/t24/f2/m269/abc',
  mediaKey: Buffer.alloc(32, 7),
  fileLength: 1234,
  mimetype: 'image/jpeg',
}

/** A tool context over an open, verified link to the fake socket. */
function ctxWith(sock: FakeSocket, opts: { allowSend?: boolean } = {}): ToolContext {
  const store = memStore()
  store.setMeta('account_pn', OWNER_PN)
  const guard = new SendGuard(store, { allowSend: opts.allowSend ?? true, allowlist: [ALICE_PN, GROUP], perMinute: 50, perHour: 500, perDay: 500 })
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
      binding: () => ({ generation: 1, accountPn: OWNER_PN }),
      stillBound: () => true,
    },
    timeZone: 'America/Sao_Paulo',
    sleep: async () => {},
    allowGroupAdmin: false,
  }
}

describe('assertStoredMediaLocation', () => {
  it('accepts an https url on a WhatsApp host and one absolute directPath', () => {
    expect(() => assertStoredMediaLocation(MEDIA)).not.toThrow()
  })

  it('refuses a url that is not https on a WhatsApp host, or that carries credentials or a port', () => {
    const urls = [
      'http://mmg.whatsapp.net/x',
      'https://evil.example/x',
      'https://mmg.whatsapp.net.evil.example/x',
      'https://whatsapp.net/x',
      'https://user:secret@mmg.whatsapp.net/x',
      'https://mmg.whatsapp.net:8443/x',
      'file:///etc/passwd',
      'not a url',
    ]
    for (const url of urls) expect(() => assertStoredMediaLocation({ ...MEDIA, url }), url).toThrow(ToolError)
  })

  it('refuses a directPath that is not one absolute path', () => {
    for (const directPath of ['x', '//evil.example/x', '/a@b', '']) {
      expect(() => assertStoredMediaLocation({ ...MEDIA, directPath }), directPath).toThrow(ToolError)
    }
  })

  it('refuses a location with no url, no directPath, or no object at all', () => {
    expect(() => assertStoredMediaLocation({ ...MEDIA, url: undefined })).toThrow(ToolError)
    expect(() => assertStoredMediaLocation({ ...MEDIA, directPath: undefined })).toThrow(ToolError)
    expect(() => assertStoredMediaLocation('https://mmg.whatsapp.net/x')).toThrow(ToolError)
  })
})

describe('assertSafeContent: the forward exception', () => {
  const forwardOf = (message: Record<string, unknown>) => ({ forward: { key: { remoteJid: ALICE_PN, id: 'IMG1', fromMe: false }, message } })

  it('accepts a forward of stored media that points at a WhatsApp media server, and of text', () => {
    expect(() => assertSafeContent(forwardOf({ imageMessage: { ...MEDIA, caption: 'legenda' } }))).not.toThrow()
    expect(() => assertSafeContent(forwardOf({ conversation: 'oi' }))).not.toThrow()
  })

  it('refuses a forwarded media with an http url on an internal host', () => {
    expect(() => assertSafeContent(forwardOf({ imageMessage: { ...MEDIA, url: 'http://10.0.0.1/x' } }))).toThrow(ToolError)
  })

  it('refuses a forwarded media with a directPath that is not one absolute path', () => {
    expect(() => assertSafeContent(forwardOf({ videoMessage: { ...MEDIA, directPath: '//evil.example/x' } }))).toThrow(ToolError)
  })

  it('refuses a media submessage that is a string instead of its download fields', () => {
    expect(() => assertSafeContent(forwardOf({ imageMessage: 'https://mmg.whatsapp.net/x' }))).toThrow(ToolError)
  })

  it('refuses a url or a directPath anywhere else in a forward', () => {
    expect(() => assertSafeContent(forwardOf({ conversation: 'oi', contextInfo: { url: 'https://mmg.whatsapp.net/x' } }))).toThrow(ToolError)
    expect(() => assertSafeContent({ forward: { key: {}, url: 'https://mmg.whatsapp.net/x', message: { conversation: 'oi' } } })).toThrow(ToolError)
  })

  it('keeps refusing a media field that is an object with a url, outside a forward', () => {
    expect(() => assertSafeContent({ image: { url: 'https://mmg.whatsapp.net/x' } })).toThrow(ToolError)
    expect(() => assertSafeContent({ image: { ...MEDIA } })).toThrow(ToolError)
  })

  it('refuses a forward that is not an object, or that has no message object', () => {
    expect(() => assertSafeContent({ forward: 'x' })).toThrow(ToolError)
    expect(() => assertSafeContent({ forward: { key: {} } })).toThrow(ToolError)
  })
})

describe('writeGuarded with a send call instead of content', () => {
  it('passes the canonical target and the verified socket, and spends one quota slot', async () => {
    const sock = new FakeSocket()
    const ctx = ctxWith(sock)
    let seen: { target: string; verified: boolean } | undefined
    const r = await writeGuarded(ctx, { target: ALICE, kind: 'presence' }, async (target, s) => {
      seen = { target, verified: s === sock }
      return 'ok'
    })
    expect(seen).toEqual({ target: ALICE_PN, verified: true })
    expect(r.result).toBe('ok')
    expect(ctx.store.sendsSince(0)).toBe(1)
  })

  it('a refused target never runs the send call and spends no quota', async () => {
    const sock = new FakeSocket()
    const ctx = ctxWith(sock)
    let ran = false
    await expect(
      writeGuarded(ctx, { target: STRANGER_PN, kind: 'presence' }, async () => {
        ran = true
      }),
    ).rejects.toBeInstanceOf(SendBlocked)
    expect(ran).toBe(false)
    expect(ctx.store.sendsSince(0)).toBe(0)
  })

  it('refuses a write that has neither content nor a send call, and one that has both', async () => {
    const ctx = ctxWith(new FakeSocket())
    // Built on purpose without content or send: the types refuse it, the runtime must refuse it too.
    await expect(writeGuarded(ctx, { target: ALICE_PN, kind: 'presence' } as never)).rejects.toThrow(ToolError)
    await expect(writeGuarded(ctx, { target: ALICE_PN, kind: 'text', content: { text: 'oi' } }, async () => undefined)).rejects.toThrow(ToolError)
  })
})
