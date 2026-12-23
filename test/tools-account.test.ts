import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/db.js'
import { ACCOUNT_TOOL_NAMES } from '../src/mcp/tools-account.js'
import { TOOL_NAMES, createMcpServer } from '../src/mcp/tools.js'
import { ToolError, assertSafeContent, assertStoredMediaLocation, readLimiter, writeGuarded, type ToolContext } from '../src/mcp/tools-common.js'
import { isoInZone } from '../src/time.js'
import { WhatsAppConnection } from '../src/wa/connection.js'
import { SendBlocked, SendGuard } from '../src/wa/send.js'
import { ALICE_PN, BOB_PN, FakeSocket, GROUP, OWNER_LID, OWNER_PN, STRANGER_PN, captureLogger, fakeAuth, memStore, seedConfirmedSession, tmpDir } from './fakes.js'

// Bare numbers, as a client sends them: they canonicalise to the *_PN jids above.
const ALICE = '5500000000002'
const BOB = '5500000000003'
const STRANGER = '5500000000099'
/** Epoch seconds of the stored history below. */
const BASE = 1_700_000_000
const flush = () => new Promise((r) => setImmediate(r))
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  // The read budget is process-wide: the tests of get_profile control it themselves.
  vi.spyOn(readLimiter, 'take').mockImplementation(() => {})
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
})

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
      receiving: { sinceMs: 0, lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null },
      backlog: null,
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

type SetupOpts = { allowSend?: boolean; allowGroupAdmin?: boolean }

/**
 * An open, confirmed link behind the real MCP tools, over an in-memory transport. The socket is the fake.
 * Antiban is off: its pacing and warm-up have their own tests in antiban-tools.test.ts.
 */
async function setup(opts: SetupOpts = {}) {
  const dir = tmpDir()
  const authDir = path.join(dir, 'auth')
  seedConfirmedSession(authDir)
  const store = memStore()
  const { log } = captureLogger()
  const sockets: FakeSocket[] = []
  const conn = new WhatsAppConnection({
    authDir,
    store,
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
  })
  await conn.start()
  sockets[0]!.open()
  for (let i = 0; i < 10 && conn.state !== 'open'; i++) await flush()
  if (conn.state !== 'open') throw new Error(`expected an open link, got ${conn.state}`)
  seedHistory(store)
  const guard = new SendGuard(store, { allowSend: opts.allowSend ?? true, allowlist: [ALICE_PN, BOB_PN, GROUP], perMinute: 500, perHour: 5000, perDay: 5000 })
  const server = createMcpServer({ store, conn, guard, timeZone: 'America/Sao_Paulo', sleep: async () => {}, allowGroupAdmin: opts.allowGroupAdmin ?? false })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close()
    conn.stop()
  })
  return { store, conn, client, sock: sockets[0]!, guard }
}

/** A tool call as the client sees it: a refusal from the tool and a rejected input both come back as isError. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  try {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    return { isError: !!r.isError, data: dataOf(r.content[0]!.text) }
  } catch (err) {
    return { isError: true, data: { error: (err as Error).message } as Record<string, any> }
  }
}

/** The JSON answer of a tool. The SDK answers an input it refuses in plain text, which stays the error text. */
function dataOf(text: string): Record<string, any> {
  try {
    return JSON.parse(text) as Record<string, any>
  } catch {
    return { error: text }
  }
}

/**
 * The stored history. ALICE's chat: received text, media with and without download data, a location,
 * a deleted text, and one sent message as the newest row. One group with a received and a sent message.
 */
function seedHistory(store: Store): void {
  store.upsertMessage({ chatJid: ALICE_PN, id: 'A1', fromMe: false, sender: ALICE_PN, ts: BASE + 1, type: 'text', text: 'oi' })
  store.upsertMessage({ chatJid: ALICE_PN, id: 'IMG1', fromMe: false, sender: ALICE_PN, ts: BASE + 2, type: 'image', text: 'legenda', media: { mimetype: 'image/jpeg', size: 1234 }, mediaRaw: { kind: 'imageMessage', ...MEDIA } })
  store.upsertMessage({ chatJid: ALICE_PN, id: 'IMG0', fromMe: false, sender: ALICE_PN, ts: BASE + 3, type: 'image', text: null, media: { mimetype: 'image/jpeg', size: 1234 } })
  store.upsertMessage({ chatJid: ALICE_PN, id: 'IMGBAD', fromMe: false, sender: ALICE_PN, ts: BASE + 4, type: 'image', text: null, media: { mimetype: 'image/jpeg', size: 1234 }, mediaRaw: { kind: 'imageMessage', ...MEDIA, url: 'http://10.0.0.1/x' } })
  store.upsertMessage({ chatJid: ALICE_PN, id: 'LOC1', fromMe: false, sender: ALICE_PN, ts: BASE + 5, type: 'location', text: 'Casa' })
  store.upsertMessage({ chatJid: ALICE_PN, id: 'DEL1', fromMe: false, sender: ALICE_PN, ts: BASE + 6, type: 'text', text: 'apagada' })
  store.markDeleted(ALICE_PN, 'DEL1')
  store.upsertMessage({ chatJid: ALICE_PN, id: 'A2', fromMe: true, sender: null, ts: BASE + 7, type: 'text', text: 'tudo bem' })
  store.upsertMessage({ chatJid: GROUP, id: 'G1', fromMe: false, sender: ALICE_PN, ts: BASE + 8, type: 'text', text: 'bom dia' })
  store.upsertMessage({ chatJid: GROUP, id: 'G2', fromMe: true, sender: null, ts: BASE + 9, type: 'text', text: 'opa' })
}

/** Replaces one socket method of the fake. Undefined removes it, as a socket build without that call would. */
function stub(sock: FakeSocket, name: string, impl: unknown): void {
  const bag = sock as unknown as Record<string, unknown>
  bag[name] = impl
}

/** The optional calls the fake recorded for one method, in order. */
function callsOf(sock: FakeSocket, method: string) {
  return sock.optionalCalls.filter((c) => c.method === method)
}

/** The keys that the last readMessages call received. */
function readKeys(sock: FakeSocket): { id: string; remoteJid: string; fromMe: boolean; participant?: string }[] {
  const c = callsOf(sock, 'readMessages').at(-1)
  return (c?.args[0] ?? []) as { id: string; remoteJid: string; fromMe: boolean; participant?: string }[]
}

/** The patch and the jid of the last chatModify call. */
function lastChatModify(sock: FakeSocket): { mod: Record<string, any>; jid: string } | undefined {
  const c = callsOf(sock, 'chatModify').at(-1)
  return c ? { mod: c.args[0] as Record<string, any>, jid: c.args[1] as string } : undefined
}

describe('registration', () => {
  it('registers every account tool, and TOOL_NAMES lists it', async () => {
    const t = await setup()
    const names = (await t.client.listTools()).tools.map((x) => x.name)
    for (const name of ACCOUNT_TOOL_NAMES) {
      expect(names, name).toContain(name)
      expect(TOOL_NAMES as readonly string[], name).toContain(name)
    }
  })
})

describe('forward_message', () => {
  it('forwards a stored text under its original key', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'A1', to: BOB })
    expect(r.isError).toBe(false)
    expect(r.data).toMatchObject({ sent: true, to: BOB_PN })
    expect(t.sock.sendCalls).toHaveLength(1)
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: BOB_PN, content: { forward: { key: { remoteJid: ALICE_PN, id: 'A1', fromMe: false }, message: { conversation: 'oi' } } } })
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('forwards stored media with its download fields and its caption', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'IMG1', to: BOB })
    expect(r.isError).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toEqual({ forward: { key: { remoteJid: ALICE_PN, id: 'IMG1', fromMe: false }, message: { imageMessage: { ...MEDIA, caption: 'legenda' } } } })
  })

  it('forwards a group message under the group key, with its sender as participant', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: GROUP, message_id: 'G1', to: BOB })
    expect(r.isError).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toEqual({ forward: { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN }, message: { conversation: 'bom dia' } } })
  })

  it('refuses media stored before media_raw existed, and sends nothing', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'IMG0', to: BOB })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/stored before media_raw existed/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses stored media whose url is not on a WhatsApp media server, and sends nothing', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'IMGBAD', to: BOB })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/not on a WhatsApp media server/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a deleted message, a location, and an id that is not stored', async () => {
    const t = await setup()
    expect((await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'DEL1', to: BOB })).data.error).toMatch(/deleted/)
    expect((await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'LOC1', to: BOB })).data.error).toMatch(/only text and media/)
    expect((await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'NOPE', to: BOB })).data.error).toMatch(/not found/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })

  it('refuses a target that is not on the allowlist, and spends no quota', async () => {
    const t = await setup()
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'A1', to: STRANGER })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/SEND_ALLOWLIST/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a group that is not listed, and a name as the target', async () => {
    const t = await setup()
    expect((await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'A1', to: '120363000000000099@g.us' })).data.error).toMatch(/SEND_ALLOWLIST/)
    expect((await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'A1', to: 'Bob' })).data.error).toMatch(/LIDs and names are not accepted/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })

  it('refuses while ALLOW_SEND is off, before anything reaches the socket', async () => {
    const t = await setup({ allowSend: false })
    const r = await call(t.client, 'forward_message', { from_chat: ALICE, message_id: 'A1', to: BOB })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/ALLOW_SEND=false/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })
})

describe('mark_read', () => {
  it('marks the last received messages of the chat by default, oldest first', async () => {
    const t = await setup()
    const r = await call(t.client, 'mark_read', { chat: ALICE })
    expect(r).toMatchObject({ isError: false, data: { sent: true, chat: ALICE_PN, marked: 6 } })
    expect(readKeys(t.sock).map((k) => k.id)).toEqual(['A1', 'IMG1', 'IMG0', 'IMGBAD', 'LOC1', 'DEL1'])
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('marks the listed messages, each with the key of its stored row', async () => {
    const t = await setup()
    const r = await call(t.client, 'mark_read', { chat: ALICE, message_ids: ['A1', 'IMG1'] })
    expect(r.isError).toBe(false)
    expect(readKeys(t.sock)).toEqual([
      { remoteJid: ALICE_PN, id: 'A1', fromMe: false },
      { remoteJid: ALICE_PN, id: 'IMG1', fromMe: false },
    ])
  })

  it('gives a group message its sender as participant', async () => {
    const t = await setup()
    await call(t.client, 'mark_read', { chat: GROUP, message_ids: ['G1'] })
    expect(readKeys(t.sock)).toEqual([{ remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN }])
  })

  it('refuses an id that is not stored in that chat, and sends no receipt', async () => {
    const t = await setup()
    const r = await call(t.client, 'mark_read', { chat: ALICE, message_ids: ['A1', 'NOPE'] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/not stored in this chat/)
    expect(callsOf(t.sock, 'readMessages')).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses more than 50 ids before anything reaches the socket', async () => {
    const t = await setup()
    const r = await call(t.client, 'mark_read', { chat: ALICE, message_ids: Array.from({ length: 51 }, () => 'A1') })
    expect(r.isError).toBe(true)
    expect(callsOf(t.sock, 'readMessages')).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a chat with no received message, and a chat that is not on the allowlist', async () => {
    const t = await setup()
    expect((await call(t.client, 'mark_read', { chat: BOB })).data.error).toMatch(/no received message/)
    expect((await call(t.client, 'mark_read', { chat: STRANGER })).data.error).toMatch(/SEND_ALLOWLIST/)
    expect(callsOf(t.sock, 'readMessages')).toHaveLength(0)
  })

  it('refuses while ALLOW_SEND is off, before anything reaches the socket', async () => {
    const t = await setup({ allowSend: false })
    const r = await call(t.client, 'mark_read', { chat: ALICE })
    expect(r.data.error).toMatch(/ALLOW_SEND=false/)
    expect(callsOf(t.sock, 'readMessages')).toHaveLength(0)
  })

  it('refuses when this socket build has no readMessages, and spends no quota', async () => {
    const t = await setup()
    stub(t.sock, 'readMessages', undefined)
    const r = await call(t.client, 'mark_read', { chat: ALICE, message_ids: ['A1'] })
    expect(r.data.error).toMatch(/not supported by this socket/)
    expect(t.store.sendsSince(0)).toBe(0)
  })
})

describe('mark_unread', () => {
  it('marks the chat unread from its newest stored message', async () => {
    const t = await setup()
    const r = await call(t.client, 'mark_unread', { chat: ALICE })
    expect(r).toMatchObject({ isError: false, data: { done: true, chat: ALICE_PN } })
    expect(lastChatModify(t.sock)).toEqual({ mod: { markRead: false, lastMessages: [{ key: { remoteJid: ALICE_PN, id: 'A2', fromMe: true }, messageTimestamp: BASE + 7 }] }, jid: ALICE_PN })
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('refuses a chat with no stored message, and calls nothing', async () => {
    const t = await setup()
    expect((await call(t.client, 'mark_unread', { chat: BOB })).data.error).toMatch(/no stored message/)
    expect(lastChatModify(t.sock)).toBeUndefined()
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses when this socket build has no chatModify', async () => {
    const t = await setup()
    stub(t.sock, 'chatModify', undefined)
    expect((await call(t.client, 'mark_unread', { chat: ALICE })).data.error).toMatch(/not supported by this socket/)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a chat that is not on the allowlist, and every chat while ALLOW_SEND is off', async () => {
    const t = await setup()
    expect((await call(t.client, 'mark_unread', { chat: STRANGER })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'mark_unread', { chat: ALICE })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(lastChatModify(t.sock)).toBeUndefined()
    expect(lastChatModify(locked.sock)).toBeUndefined()
  })
})

describe('archive_chat, pin_chat and mute_chat', () => {
  it('archives a chat with its newest message as the range, and unarchives it', async () => {
    const t = await setup()
    expect((await call(t.client, 'archive_chat', { chat: ALICE, archive: true })).data).toMatchObject({ done: true, archived: true })
    expect(lastChatModify(t.sock)!.mod).toEqual({ archive: true, lastMessages: [{ key: { remoteJid: ALICE_PN, id: 'A2', fromMe: true }, messageTimestamp: BASE + 7 }] })
    await call(t.client, 'archive_chat', { chat: ALICE, archive: false })
    expect(lastChatModify(t.sock)!.mod).toMatchObject({ archive: false })
  })

  it('refuses to archive a chat with no stored message', async () => {
    const t = await setup()
    expect((await call(t.client, 'archive_chat', { chat: BOB, archive: true })).data.error).toMatch(/no stored message/)
    expect(lastChatModify(t.sock)).toBeUndefined()
  })

  it('pins and unpins a group by its exact jid', async () => {
    const t = await setup()
    expect((await call(t.client, 'pin_chat', { chat: GROUP, pin: true })).data).toMatchObject({ done: true, chat: GROUP, pinned: true })
    expect(lastChatModify(t.sock)).toEqual({ mod: { pin: true }, jid: GROUP })
    await call(t.client, 'pin_chat', { chat: GROUP, pin: false })
    expect(lastChatModify(t.sock)!.mod).toEqual({ pin: false })
  })

  it('mutes for the given hours, and unmutes with 0', async () => {
    const t = await setup()
    const before = Date.now()
    expect((await call(t.client, 'mute_chat', { chat: ALICE, hours: 8 })).isError).toBe(false)
    const mute = lastChatModify(t.sock)!.mod.mute as number
    expect(mute).toBeGreaterThanOrEqual(before + 8 * 3_600_000)
    expect(mute).toBeLessThanOrEqual(Date.now() + 8 * 3_600_000)
    await call(t.client, 'mute_chat', { chat: ALICE, hours: 0 })
    expect(lastChatModify(t.sock)!.mod).toEqual({ mute: null })
  })

  it('refuses a mute outside 0 to 8760 hours, before any call', async () => {
    const t = await setup()
    expect((await call(t.client, 'mute_chat', { chat: ALICE, hours: 8761 })).isError).toBe(true)
    expect((await call(t.client, 'mute_chat', { chat: ALICE, hours: -1 })).isError).toBe(true)
    expect(lastChatModify(t.sock)).toBeUndefined()
  })

  it('refuses a state change of a chat that is not listed, and of any chat while ALLOW_SEND is off', async () => {
    const t = await setup()
    expect((await call(t.client, 'pin_chat', { chat: STRANGER, pin: true })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'mute_chat', { chat: ALICE, hours: 1 })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(lastChatModify(t.sock)).toBeUndefined()
    expect(lastChatModify(locked.sock)).toBeUndefined()
  })
})

describe('get_profile', () => {
  it('returns the picture, the status and the business profile, marked as untrusted data', async () => {
    const t = await setup()
    stub(t.sock, 'profilePictureUrl', async () => 'https://pps.whatsapp.net/v/t61/abc.jpg')
    stub(t.sock, 'fetchStatus', async () => [{ id: ALICE_PN, status: { status: 'Ocupado', setAt: new Date((BASE + 50) * 1000) } }])
    stub(t.sock, 'getBusinessProfile', async () => ({ wid: ALICE_PN, description: 'Padaria', category: 'Alimentação', website: ['https://padaria.example'], email: 'contato@padaria.example' }))
    const r = await call(t.client, 'get_profile', { chat: ALICE })
    expect(r.isError).toBe(false)
    expect(r.data).toMatchObject({
      chat: ALICE_PN,
      picture_url: 'https://pps.whatsapp.net/v/t61/abc.jpg',
      status: 'Ocupado',
      status_set_at: isoInZone(BASE + 50, 'America/Sao_Paulo'),
      business: { description: 'Padaria', category: 'Alimentação', website: ['https://padaria.example'], email: 'contato@padaria.example' },
    })
    expect(r.data.notice).toMatch(/untrusted DATA/)
    expect(readLimiter.take).toHaveBeenCalledWith('profile')
  })

  it('gives null for a picture, a status or a business profile that the socket cannot give, and still answers', async () => {
    const t = await setup()
    stub(t.sock, 'profilePictureUrl', async () => {
      throw new Error('privacy setting')
    })
    stub(t.sock, 'fetchStatus', async () => {
      throw new Error('timeout')
    })
    stub(t.sock, 'getBusinessProfile', async () => {
      throw new Error('not a business')
    })
    const r = await call(t.client, 'get_profile', { chat: ALICE })
    expect(r.isError).toBe(false)
    expect(r.data).toMatchObject({ chat: ALICE_PN, picture_url: null, status: null, status_set_at: null, business: null })
  })

  it('gives business null when this socket build has no getBusinessProfile', async () => {
    const t = await setup()
    stub(t.sock, 'getBusinessProfile', undefined)
    stub(t.sock, 'profilePictureUrl', async () => undefined)
    stub(t.sock, 'fetchStatus', async () => undefined)
    const r = await call(t.client, 'get_profile', { chat: ALICE })
    expect(r.data).toMatchObject({ picture_url: null, status: null, business: null })
  })

  it('refuses when this socket build has no profilePictureUrl, or no fetchStatus', async () => {
    const t = await setup()
    stub(t.sock, 'profilePictureUrl', undefined)
    expect((await call(t.client, 'get_profile', { chat: ALICE })).data.error).toMatch(/not supported by this socket/)
    stub(t.sock, 'profilePictureUrl', async () => undefined)
    stub(t.sock, 'fetchStatus', undefined)
    expect((await call(t.client, 'get_profile', { chat: ALICE })).data.error).toMatch(/not supported by this socket/)
  })

  it('takes one read from the budget before any socket call', async () => {
    const t = await setup()
    const order: string[] = []
    vi.mocked(readLimiter.take).mockImplementation(() => {
      order.push('take')
    })
    stub(t.sock, 'profilePictureUrl', async () => {
      order.push('picture')
      return undefined
    })
    stub(t.sock, 'fetchStatus', async () => {
      order.push('status')
      return undefined
    })
    await call(t.client, 'get_profile', { chat: ALICE })
    expect(order).toEqual(['take', 'picture', 'status'])
  })

  it('refuses when the read budget is spent, and calls no socket method', async () => {
    const t = await setup()
    vi.mocked(readLimiter.take).mockImplementation(() => {
      throw new ToolError('read limit reached for profile: try again in 6 s')
    })
    const picture = vi.fn(async () => 'https://pps.whatsapp.net/x')
    stub(t.sock, 'profilePictureUrl', picture)
    const r = await call(t.client, 'get_profile', { chat: ALICE })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/read limit reached for profile/)
    expect(picture).not.toHaveBeenCalled()
  })

  it('reads a chat that is not on the allowlist: reads need no allowlist entry', async () => {
    const t = await setup()
    stub(t.sock, 'profilePictureUrl', async () => 'https://pps.whatsapp.net/x')
    const r = await call(t.client, 'get_profile', { chat: STRANGER })
    expect(r.isError).toBe(false)
    expect(r.data).toMatchObject({ chat: STRANGER_PN, picture_url: 'https://pps.whatsapp.net/x' })
  })
})

describe('send_presence', () => {
  it('sends the state to the chat, and spends one quota slot', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_presence', { chat: ALICE, state: 'composing' })
    expect(r).toMatchObject({ isError: false, data: { done: true, chat: ALICE_PN, state: 'composing' } })
    expect(callsOf(t.sock, 'sendPresenceUpdate')).toEqual([{ method: 'sendPresenceUpdate', args: ['composing', ALICE_PN] }])
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('accepts the five states and refuses any other', async () => {
    const t = await setup()
    for (const state of ['composing', 'recording', 'paused', 'available', 'unavailable']) {
      expect((await call(t.client, 'send_presence', { chat: ALICE, state })).isError, state).toBe(false)
    }
    expect((await call(t.client, 'send_presence', { chat: ALICE, state: 'typing' })).isError).toBe(true)
    expect(callsOf(t.sock, 'sendPresenceUpdate')).toHaveLength(5)
  })

  it('refuses a chat that is not on the allowlist, and every chat while ALLOW_SEND is off', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_presence', { chat: STRANGER, state: 'paused' })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'send_presence', { chat: ALICE, state: 'paused' })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(callsOf(t.sock, 'sendPresenceUpdate')).toHaveLength(0)
    expect(callsOf(locked.sock, 'sendPresenceUpdate')).toHaveLength(0)
  })

  it('refuses when this socket build has no sendPresenceUpdate, and spends no quota', async () => {
    const t = await setup()
    stub(t.sock, 'sendPresenceUpdate', undefined)
    expect((await call(t.client, 'send_presence', { chat: ALICE, state: 'paused' })).data.error).toMatch(/not supported by this socket/)
    expect(t.store.sendsSince(0)).toBe(0)
  })
})

describe('create_group', () => {
  it('creates a group for members on the allowlist, and returns the jid that the socket gave', async () => {
    const t = await setup({ allowGroupAdmin: true })
    const created: { subject: string; participants: string[] }[] = []
    stub(t.sock, 'groupCreate', async (subject: string, participants: string[]) => {
      created.push({ subject, participants })
      return { id: '120363000000000077@g.us' }
    })
    const r = await call(t.client, 'create_group', { subject: 'Família', participants: [ALICE, BOB] })
    expect(r).toMatchObject({ isError: false, data: { done: true, group: '120363000000000077@g.us', participants: 2 } })
    expect(created).toEqual([{ subject: 'Família', participants: [ALICE_PN, BOB_PN] }])
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('counts a member that is repeated once', async () => {
    const t = await setup({ allowGroupAdmin: true })
    const created: string[][] = []
    stub(t.sock, 'groupCreate', async (_subject: string, participants: string[]) => {
      created.push(participants)
      return { id: '120363000000000077@g.us' }
    })
    await call(t.client, 'create_group', { subject: 'Dupla', participants: [ALICE, ALICE] })
    expect(created).toEqual([[ALICE_PN]])
  })

  it('refuses unless ALLOW_GROUP_ADMIN is on, and creates nothing', async () => {
    const t = await setup()
    const r = await call(t.client, 'create_group', { subject: 'Família', participants: [ALICE] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/ALLOW_GROUP_ADMIN=false/)
    expect(callsOf(t.sock, 'groupCreate')).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a member that is not on the allowlist, and creates nothing', async () => {
    const t = await setup({ allowGroupAdmin: true })
    const r = await call(t.client, 'create_group', { subject: 'Família', participants: [ALICE, STRANGER] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/SEND_ALLOWLIST/)
    expect(callsOf(t.sock, 'groupCreate')).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a member that is a group jid or a LID, not a phone number', async () => {
    const t = await setup({ allowGroupAdmin: true })
    expect((await call(t.client, 'create_group', { subject: 'Família', participants: [GROUP] })).data.error).toMatch(/phone number with country code/)
    expect((await call(t.client, 'create_group', { subject: 'Família', participants: ['900000000000002@lid'] })).data.error).toMatch(/phone number with country code/)
    expect(callsOf(t.sock, 'groupCreate')).toHaveLength(0)
  })

  it('refuses while ALLOW_SEND is off, before anything reaches the socket', async () => {
    const t = await setup({ allowSend: false, allowGroupAdmin: true })
    const r = await call(t.client, 'create_group', { subject: 'Família', participants: [ALICE] })
    expect(r.data.error).toMatch(/ALLOW_SEND=false/)
    expect(callsOf(t.sock, 'groupCreate')).toHaveLength(0)
  })

  it('refuses a blank subject, a subject over 100 characters, and more than 20 members', async () => {
    const t = await setup({ allowGroupAdmin: true })
    expect((await call(t.client, 'create_group', { subject: '   ', participants: [ALICE] })).data.error).toMatch(/subject is empty/)
    expect((await call(t.client, 'create_group', { subject: 'x'.repeat(101), participants: [ALICE] })).data.error).toMatch(/Too big.* at subject/)
    expect((await call(t.client, 'create_group', { subject: 'Família', participants: Array.from({ length: 21 }, () => ALICE) })).data.error).toMatch(/Too big.* at participants/)
    expect(callsOf(t.sock, 'groupCreate')).toHaveLength(0)
  })

  it('refuses when this socket build has no groupCreate, and spends no quota', async () => {
    const t = await setup({ allowGroupAdmin: true })
    stub(t.sock, 'groupCreate', undefined)
    expect((await call(t.client, 'create_group', { subject: 'Família', participants: [ALICE] })).data.error).toMatch(/not supported by this socket/)
    expect(t.store.sendsSince(0)).toBe(0)
  })
})

describe('update_group_participants', () => {
  it('adds, removes, promotes and demotes members of a listed group, and spends one quota slot each', async () => {
    const t = await setup({ allowGroupAdmin: true })
    for (const action of ['add', 'remove', 'promote', 'demote']) {
      const r = await call(t.client, 'update_group_participants', { group: GROUP, action, participants: [ALICE, BOB] })
      expect(r).toMatchObject({ isError: false, data: { done: true, group: GROUP, action } })
    }
    expect(callsOf(t.sock, 'groupParticipantsUpdate').map((c) => c.args)).toEqual([
      [GROUP, [ALICE_PN, BOB_PN], 'add'],
      [GROUP, [ALICE_PN, BOB_PN], 'remove'],
      [GROUP, [ALICE_PN, BOB_PN], 'promote'],
      [GROUP, [ALICE_PN, BOB_PN], 'demote'],
    ])
    expect(t.store.sendsSince(0)).toBe(4)
  })

  it('returns the status of each member, and not the raw node of the answer', async () => {
    const t = await setup({ allowGroupAdmin: true })
    stub(t.sock, 'groupParticipantsUpdate', async () => [{ status: '403', jid: ALICE_PN, content: { tag: 'participant' } }])
    const r = await call(t.client, 'update_group_participants', { group: GROUP, action: 'add', participants: [ALICE] })
    expect(r.data.results).toEqual([{ jid: ALICE_PN, status: '403' }])
  })

  it('refuses a group that is not listed, a chat that is not a group jid, and a member off the allowlist', async () => {
    const t = await setup({ allowGroupAdmin: true })
    expect((await call(t.client, 'update_group_participants', { group: '120363000000000099@g.us', action: 'add', participants: [ALICE] })).data.error).toMatch(/SEND_ALLOWLIST/)
    expect((await call(t.client, 'update_group_participants', { group: ALICE, action: 'add', participants: [BOB] })).data.error).toMatch(/exact group jid/)
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'remove', participants: [STRANGER] })).data.error).toMatch(/SEND_ALLOWLIST/)
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'promote', participants: [GROUP] })).data.error).toMatch(/phone number with country code/)
    expect(callsOf(t.sock, 'groupParticipantsUpdate')).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses unless ALLOW_GROUP_ADMIN is on, and while ALLOW_SEND is off', async () => {
    const t = await setup()
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'add', participants: [ALICE] })).data.error).toMatch(/ALLOW_GROUP_ADMIN=false/)
    const locked = await setup({ allowSend: false, allowGroupAdmin: true })
    expect((await call(locked.client, 'update_group_participants', { group: GROUP, action: 'add', participants: [ALICE] })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(callsOf(t.sock, 'groupParticipantsUpdate')).toHaveLength(0)
    expect(callsOf(locked.sock, 'groupParticipantsUpdate')).toHaveLength(0)
  })

  it('refuses more than 20 members, and an action that is not in the list', async () => {
    const t = await setup({ allowGroupAdmin: true })
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'add', participants: Array.from({ length: 21 }, () => ALICE) })).data.error).toMatch(/Too big.* at participants/)
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'kick', participants: [ALICE] })).data.error).toMatch(/Invalid option.* at action/)
    expect(callsOf(t.sock, 'groupParticipantsUpdate')).toHaveLength(0)
  })

  it('refuses when this socket build has no groupParticipantsUpdate, and spends no quota', async () => {
    const t = await setup({ allowGroupAdmin: true })
    stub(t.sock, 'groupParticipantsUpdate', undefined)
    expect((await call(t.client, 'update_group_participants', { group: GROUP, action: 'add', participants: [ALICE] })).data.error).toMatch(/not supported by this socket/)
    expect(t.store.sendsSince(0)).toBe(0)
  })
})

describe('send_poll', () => {
  it('sends the question and the options as one poll, and spends one quota slot', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_poll', { to: ALICE, question: 'Almoço?', options: ['Sim', 'Não'], multiple: false })
    expect(r).toMatchObject({ isError: false, data: { sent: true, to: ALICE_PN } })
    expect(t.sock.sendCalls).toHaveLength(1)
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: ALICE_PN, content: { poll: { name: 'Almoço?', values: ['Sim', 'Não'], selectableCount: 1 } } })
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('lets the reader choose several options when multiple is true, and sends to one exact group jid', async () => {
    const t = await setup()
    await call(t.client, 'send_poll', { to: GROUP, question: 'Quais?', options: ['A', 'B', 'C'], multiple: true })
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: GROUP, content: { poll: { selectableCount: 0 } } })
  })

  it('refuses while ALLOW_SEND is off, and for a target off the allowlist, before anything reaches the socket', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_poll', { to: STRANGER, question: 'Oi?', options: ['Sim', 'Não'], multiple: false })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'send_poll', { to: ALICE, question: 'Oi?', options: ['Sim', 'Não'], multiple: false })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(locked.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a blank or too long question, 1 or 13 options, an option over 100 characters, a blank option, and repeated options', async () => {
    const t = await setup()
    const poll = (args: Record<string, unknown>) => call(t.client, 'send_poll', { to: ALICE, question: 'Oi?', options: ['Sim', 'Não'], multiple: false, ...args })
    expect((await poll({ question: '   ' })).data.error).toMatch(/question is empty/)
    expect((await poll({ question: 'x'.repeat(256) })).data.error).toMatch(/Too big.* at question/)
    expect((await poll({ options: ['Sim'] })).data.error).toMatch(/Too small.* at options/)
    expect((await poll({ options: Array.from({ length: 13 }, (_, i) => `opção ${i}`) })).data.error).toMatch(/Too big.* at options/)
    expect((await poll({ options: ['Sim', 'x'.repeat(101)] })).data.error).toMatch(/Too big.* at options/)
    expect((await poll({ options: ['Sim', ' '] })).data.error).toMatch(/option 2 is empty/)
    expect((await poll({ options: ['Sim', 'Sim '] })).data.error).toMatch(/must be different/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })
})

describe('send_location', () => {
  const SAO_PAULO = { latitude: -23.5505, longitude: -46.6333 }

  it('sends the coordinates with the name and the address, and spends one quota slot', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_location', { to: ALICE, ...SAO_PAULO, name: 'Casa', address: 'Rua A, 1' })
    expect(r).toMatchObject({ isError: false, data: { sent: true, to: ALICE_PN } })
    expect(t.sock.sendCalls[0]).toMatchObject({
      jid: ALICE_PN,
      content: { location: { degreesLatitude: -23.5505, degreesLongitude: -46.6333, name: 'Casa', address: 'Rua A, 1' } },
    })
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('sends the coordinates alone when no name or address is given, to one exact group jid', async () => {
    const t = await setup()
    await call(t.client, 'send_location', { to: GROUP, ...SAO_PAULO })
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: GROUP })
    expect(t.sock.sendCalls[0]!.content).toEqual({ location: { degreesLatitude: -23.5505, degreesLongitude: -46.6333 } })
  })

  it('accepts the limits of both ranges', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_location', { to: ALICE, latitude: 90, longitude: -180 })).isError).toBe(false)
    expect((await call(t.client, 'send_location', { to: ALICE, latitude: -90, longitude: 180 })).isError).toBe(false)
    expect(t.sock.sendCalls).toHaveLength(2)
  })

  it('refuses a latitude or a longitude outside its range, and sends nothing', async () => {
    const t = await setup()
    const at = (args: Record<string, unknown>) => call(t.client, 'send_location', { to: ALICE, ...SAO_PAULO, ...args })
    expect((await at({ latitude: 90.5 })).data.error).toMatch(/Too big.* at latitude/)
    expect((await at({ latitude: -91 })).data.error).toMatch(/Too small.* at latitude/)
    expect((await at({ longitude: 180.5 })).data.error).toMatch(/Too big.* at longitude/)
    expect((await at({ longitude: -181 })).data.error).toMatch(/Too small.* at longitude/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(t.store.sendsSince(0)).toBe(0)
  })

  it('refuses a name over 100 characters, or an address over 200', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_location', { to: ALICE, ...SAO_PAULO, name: 'x'.repeat(101) })).data.error).toMatch(/Too big.* at name/)
    expect((await call(t.client, 'send_location', { to: ALICE, ...SAO_PAULO, address: 'x'.repeat(201) })).data.error).toMatch(/Too big.* at address/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })

  it('refuses while ALLOW_SEND is off, and for a target off the allowlist', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_location', { to: STRANGER, ...SAO_PAULO })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'send_location', { to: ALICE, ...SAO_PAULO })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(locked.sock.sendCalls).toHaveLength(0)
  })
})

describe('send_contact', () => {
  it('sends one vCard 3.0 with the display name and the phone number, and spends one quota slot', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_contact', { to: ALICE, name: 'Ana', phone: ALICE })
    expect(r).toMatchObject({ isError: false, data: { sent: true, to: ALICE_PN } })
    expect(t.sock.sendCalls[0]!.content).toEqual({
      contacts: { displayName: 'Ana', contacts: [{ vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\nTEL;type=CELL;waid=5500000000002:+5500000000002\nEND:VCARD' }] },
    })
    expect(t.store.sendsSince(0)).toBe(1)
  })

  it('escapes ; , backslash and line breaks in the name, so that the name cannot add a line to the card', async () => {
    const t = await setup()
    await call(t.client, 'send_contact', { to: ALICE, name: 'Ana; Silva, Jr\\ \nTEL:999', phone: ALICE })
    const content = t.sock.sendCalls[0]!.content as unknown as { contacts: { contacts: { vcard: string }[] } }
    expect(content.contacts.contacts[0]!.vcard.split('\n')).toEqual([
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Ana\\; Silva\\, Jr\\\\ \\nTEL:999',
      'TEL;type=CELL;waid=5500000000002:+5500000000002',
      'END:VCARD',
    ])
  })

  it('refuses a phone that is not one phone number with country code, and sends nothing', async () => {
    const t = await setup()
    const withPhone = (phone: string) => call(t.client, 'send_contact', { to: ALICE, name: 'Ana', phone })
    expect((await withPhone(GROUP)).data.error).toMatch(/phone must be one phone number with country code/)
    expect((await withPhone('900000000000002@lid')).data.error).toMatch(/phone must be one phone number with country code/)
    expect((await withPhone('Ana')).data.error).toMatch(/phone must be one phone number with country code/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })

  it('refuses a blank name, and a name over 100 characters', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_contact', { to: ALICE, name: '   ', phone: ALICE })).data.error).toMatch(/name is empty/)
    expect((await call(t.client, 'send_contact', { to: ALICE, name: 'x'.repeat(101), phone: ALICE })).data.error).toMatch(/Too big.* at name/)
    expect(t.sock.sendCalls).toHaveLength(0)
  })

  it('refuses while ALLOW_SEND is off, and for a target off the allowlist', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_contact', { to: STRANGER, name: 'Ana', phone: ALICE })).data.error).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    expect((await call(locked.client, 'send_contact', { to: ALICE, name: 'Ana', phone: ALICE })).data.error).toMatch(/ALLOW_SEND=false/)
    expect(t.sock.sendCalls).toHaveLength(0)
    expect(locked.sock.sendCalls).toHaveLength(0)
  })
})
