import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/db.js'
import { createMcpServer } from '../src/mcp/tools.js'
import { AntiBanGuard } from '../src/wa/antiban.js'
import { WhatsAppConnection } from '../src/wa/connection.js'
import { Ingestor } from '../src/wa/ingest.js'
import { SendGuard } from '../src/wa/send.js'
import { ALICE_LID, ALICE_PN, BOB_PN, FakeSocket, GROUP, captureLogger, fakeAuth, memStore, msg, seedConfirmedSession, tmpDir } from './fakes.js'

// Synthetic numbers only (see test/fakes.ts).
const T0 = 1_700_000_000_000
const NOW_S = Math.floor(T0 / 1000)
const ALICE = '5500000000002'
const BOB = '5500000000003'
const STRANGER = '5500000000099'
const OTHER_GROUP = '120363000000000099@g.us'

const flush = () => new Promise((r) => setImmediate(r))
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
})

type SetupOpts = { allowSend?: boolean; perDay?: number }

/** An open, confirmed link behind the real MCP tools, over an in-memory transport. Same harness as test/tools-media.test.ts. */
async function setup(opts: SetupOpts = {}) {
  const dir = tmpDir()
  const authDir = path.join(dir, 'auth')
  seedConfirmedSession(authDir)
  const store = memStore()
  const { log, lines } = captureLogger()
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
  const antiban = new AntiBanGuard({ statePath: path.join(dir, 'antiban.json'), isOwner: () => true, log })
  const guard = new SendGuard(store, {
    allowSend: opts.allowSend ?? true,
    allowlist: [ALICE_PN, BOB_PN, GROUP],
    perMinute: 50,
    perHour: 500,
    perDay: opts.perDay ?? 500,
  })
  const server = createMcpServer({ store, conn, guard, antiban, timeZone: 'America/Sao_Paulo', sleep: async () => {} })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close()
    conn.stop()
  })
  return { store, conn, client, sock: sockets[0]!, lines }
}

/** Calls a tool. A schema refusal from the SDK is plain text, not JSON: it comes back as { error }. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean }
  const text = r.content[0]?.text ?? ''
  let data: Record<string, any>
  try {
    data = JSON.parse(text)
  } catch {
    data = { error: text }
  }
  return { isError: !!r.isError, data, content: r.content }
}

const errorOf = (r: { data: Record<string, any> }) => String(r.data.error ?? '')

/** Stores one text message the way the ingest does. */
function seedText(store: Store, chat: string, id: string, text: string, opts: { fromMe?: boolean; ts?: number; participant?: string } = {}) {
  new Ingestor(store).onMessages([msg(chat, id, text, opts.ts ?? NOW_S, { fromMe: opts.fromMe, participant: opts.participant })])
}

/** Stores one own image message (not text). */
function seedOwnImage(store: Store, chat: string, id: string) {
  new Ingestor(store).onMessages([{ key: { remoteJid: chat, id, fromMe: true }, message: { imageMessage: { mimetype: 'image/png' } }, messageTimestamp: NOW_S }])
}

describe('react sends one reaction, with the key read from the database', () => {
  it('reacts with the emoji, and takes the key from the database even when the agent sends another one', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'M1', 'oi')
    const r = await call(t.client, 'react', { chat: ALICE, message_id: 'M1', emoji: '👍', fromMe: true, remoteJid: STRANGER })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.data).toMatchObject({ reacted: true, to: ALICE_PN, message_id: 'M1' })
    expect(t.sock.sendCalls).toHaveLength(1)
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: ALICE_PN, content: { react: { text: '👍', key: { remoteJid: ALICE_PN, id: 'M1', fromMe: false } } } })
  })

  it('an empty emoji removes the reaction', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'M1', 'oi')
    expect((await call(t.client, 'react', { chat: ALICE, message_id: 'M1', emoji: '' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ react: { text: '' } })
  })

  it('refuses text that is not exactly one emoji, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'M1', 'oi')
    for (const emoji of ['ab', '👍👍']) {
      expect(errorOf(await call(t.client, 'react', { chat: ALICE, message_id: 'M1', emoji })), emoji).toMatch(/one emoji/)
    }
    expect(t.sock.sendCalls).toEqual([])
  })

  it('in a group, the key names the member who wrote the message', async () => {
    const t = await setup()
    seedText(t.store, GROUP, 'G1', 'bom dia', { participant: ALICE_PN })
    expect((await call(t.client, 'react', { chat: GROUP, message_id: 'G1', emoji: '❤️' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: GROUP, content: { react: { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN } } } })
  })

  it('finds a message stored under the LID of the chat, and sends to the phone-number chat', async () => {
    const t = await setup()
    t.store.setLidMapping(ALICE_LID, ALICE_PN)
    seedText(t.store, ALICE_LID, 'L1', 'oi pelo LID')
    expect(t.store.getMessage([ALICE_LID], 'L1')?.chat_jid).toBe(ALICE_LID)
    expect((await call(t.client, 'react', { chat: ALICE, message_id: 'L1', emoji: '👍' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]).toMatchObject({ jid: ALICE_PN, content: { react: { key: { remoteJid: ALICE_LID, id: 'L1' } } } })
  })

  it('refuses a message id that exists only in another chat', async () => {
    const t = await setup()
    seedText(t.store, BOB_PN, 'B1', 'oi do bob')
    expect(errorOf(await call(t.client, 'react', { chat: ALICE, message_id: 'B1', emoji: '👍' }))).toMatch(/not found in this chat/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a deleted message', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'D1', 'apagada')
    t.store.markDeleted(ALICE_PN, 'D1')
    expect(errorOf(await call(t.client, 'react', { chat: ALICE, message_id: 'D1', emoji: '👍' }))).toMatch(/deleted/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses while sending is off, a number off the allowlist, a name and a LID, and sends nothing', async () => {
    const locked = await setup({ allowSend: false })
    seedText(locked.store, ALICE_PN, 'M1', 'oi')
    expect(errorOf(await call(locked.client, 'react', { chat: ALICE, message_id: 'M1', emoji: '👍' }))).toMatch(/disabled/)
    const t = await setup()
    seedText(t.store, ALICE_PN, 'M1', 'oi')
    expect(errorOf(await call(t.client, 'react', { chat: STRANGER, message_id: 'M1', emoji: '👍' }))).toMatch(/SEND_ALLOWLIST/)
    expect(errorOf(await call(t.client, 'react', { chat: 'Alice', message_id: 'M1', emoji: '👍' }))).toMatch(/names are not accepted/)
    expect(errorOf(await call(t.client, 'react', { chat: ALICE_LID, message_id: 'M1', emoji: '👍' }))).toMatch(/names are not accepted/)
    expect(locked.sock.sendCalls).toEqual([])
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a group that is not on the allowlist, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, GROUP, 'G9', 'mensagem do grupo')
    expect(errorOf(await call(t.client, 'react', { chat: OTHER_GROUP, message_id: 'G9', emoji: '👍' }))).toMatch(/SEND_ALLOWLIST/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('spends the same send quota as send_message', async () => {
    const t = await setup({ perDay: 1 })
    seedText(t.store, ALICE_PN, 'M1', 'oi')
    expect((await call(t.client, 'react', { chat: ALICE, message_id: 'M1', emoji: '👍' })).isError).toBe(false)
    expect(errorOf(await call(t.client, 'send_message', { to: ALICE, text: 'oi' }))).toMatch(/at most 1 per day/)
  })
})

describe('edit_message changes only your own text, up to 15 minutes after sending', () => {
  it('edits an own text message, with the key read from the database', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'E1', 'versão um', { fromMe: true, ts: NOW_S - 60 })
    const r = await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E1', text: 'versão dois' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.data).toMatchObject({ edited: true, to: ALICE_PN, message_id: 'E1' })
    expect(t.sock.sendCalls[0]!.content).toEqual({ text: 'versão dois', edit: { remoteJid: ALICE_PN, id: 'E1', fromMe: true } })
  })

  it('refuses a message of another person, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'E2', 'oi')
    expect(errorOf(await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E2', text: 'troca' }))).toMatch(/only your own messages/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a message older than 15 minutes, and accepts one exactly 15 minutes old', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'E3', 'velho', { fromMe: true, ts: NOW_S - 901 })
    expect(errorOf(await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E3', text: 'troca' }))).toMatch(/15 minutes/)
    seedText(t.store, ALICE_PN, 'E4', 'no limite', { fromMe: true, ts: NOW_S - 900 })
    expect((await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E4', text: 'troca' })).isError).toBe(false)
    expect(t.sock.sendCalls).toHaveLength(1)
  })

  it('refuses a message that is not text', async () => {
    const t = await setup()
    seedOwnImage(t.store, ALICE_PN, 'E5')
    expect(errorOf(await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E5', text: 'troca' }))).toMatch(/only text messages/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses an empty new text and a text above the limit', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'E6', 'oi', { fromMe: true })
    expect(errorOf(await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E6', text: '   ' }))).toMatch(/empty/)
    expect(errorOf(await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E6', text: 'x'.repeat(4097) }))).toMatch(/longer than 4096/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a group that is not on the allowlist, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, GROUP, 'E9', 'mensagem do grupo', { fromMe: true })
    expect(errorOf(await call(t.client, 'edit_message', { chat: OTHER_GROUP, message_id: 'E9', text: 'troca' }))).toMatch(/SEND_ALLOWLIST/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('spends the same send quota as send_message, so a delete after an edit is refused', async () => {
    const t = await setup({ perDay: 1 })
    seedText(t.store, ALICE_PN, 'E8', 'oi', { fromMe: true })
    expect((await call(t.client, 'edit_message', { chat: ALICE, message_id: 'E8', text: 'troca' })).isError).toBe(false)
    expect(errorOf(await call(t.client, 'delete_message', { chat: ALICE, message_id: 'E8' }))).toMatch(/at most 1 per day/)
    expect(t.sock.sendCalls).toHaveLength(1)
  })

  it('refuses while sending is off, and sends nothing', async () => {
    const locked = await setup({ allowSend: false })
    seedText(locked.store, ALICE_PN, 'E7', 'oi', { fromMe: true })
    expect(errorOf(await call(locked.client, 'edit_message', { chat: ALICE, message_id: 'E7', text: 'troca' }))).toMatch(/disabled/)
    expect(locked.sock.sendCalls).toEqual([])
  })
})

describe('delete_message removes only your own message, for everyone', () => {
  it('deletes an own message, with the key read from the database', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'X1', 'apague-me', { fromMe: true })
    const r = await call(t.client, 'delete_message', { chat: ALICE, message_id: 'X1' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.data).toMatchObject({ deleted: true, to: ALICE_PN, message_id: 'X1' })
    expect(t.sock.sendCalls[0]!.content).toEqual({ delete: { remoteJid: ALICE_PN, id: 'X1', fromMe: true } })
  })

  it('refuses a message of another person, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'X2', 'oi')
    expect(errorOf(await call(t.client, 'delete_message', { chat: ALICE, message_id: 'X2' }))).toMatch(/only your own messages/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses an unknown message and an already deleted one', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'X3', 'ja foi', { fromMe: true })
    t.store.markDeleted(ALICE_PN, 'X3')
    expect(errorOf(await call(t.client, 'delete_message', { chat: ALICE, message_id: 'NAO-EXISTE' }))).toMatch(/not found in this chat/)
    expect(errorOf(await call(t.client, 'delete_message', { chat: ALICE, message_id: 'X3' }))).toMatch(/deleted/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a group that is not on the allowlist, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, GROUP, 'X9', 'mensagem do grupo', { fromMe: true })
    expect(errorOf(await call(t.client, 'delete_message', { chat: OTHER_GROUP, message_id: 'X9' }))).toMatch(/SEND_ALLOWLIST/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses while sending is off, and sends nothing', async () => {
    const locked = await setup({ allowSend: false })
    seedText(locked.store, ALICE_PN, 'X4', 'oi', { fromMe: true })
    expect(errorOf(await call(locked.client, 'delete_message', { chat: ALICE, message_id: 'X4' }))).toMatch(/disabled/)
    expect(locked.sock.sendCalls).toEqual([])
  })
})

describe('get_messages and search_messages show the reply target and the reactions', () => {
  const RECENT = NOW_S - 120

  it('a reply shows the id it replies to, and each message shows its reactions with sender and emoji', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'P1', 'qual a agenda?', { ts: RECENT })
    new Ingestor(t.store).onMessages([{ key: { remoteJid: ALICE_PN, id: 'P2', fromMe: false }, message: { extendedTextMessage: { text: 'as dez', contextInfo: { stanzaId: 'P1' } } }, messageTimestamp: RECENT + 30 }])
    new Ingestor(t.store).onReactions([{ key: { remoteJid: ALICE_PN, id: 'P1', fromMe: false }, reaction: { text: '👍', key: { remoteJid: ALICE_PN, id: 'R1', fromMe: false } } }])
    const r = await call(t.client, 'get_messages', { chat: ALICE })
    expect(r.isError, errorOf(r)).toBe(false)
    const byId = Object.fromEntries((r.data.messages as any[]).map((m) => [m.id, m]))
    expect(byId.P1).toMatchObject({ text: 'qual a agenda?', reply_to: null, reactions: [{ sender: ALICE_PN, emoji: '👍' }] })
    expect(byId.P2).toMatchObject({ text: 'as dez', reply_to: 'P1', reactions: [] })
  })

  it('a removed reaction is not shown', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'P3', 'curtida')
    new Ingestor(t.store).onReactions([{ key: { remoteJid: ALICE_PN, id: 'P3', fromMe: false }, reaction: { text: '👍', key: { remoteJid: ALICE_PN, id: 'R2', fromMe: false } } }])
    new Ingestor(t.store).onReactions([{ key: { remoteJid: ALICE_PN, id: 'P3', fromMe: false }, reaction: { text: '', key: { remoteJid: ALICE_PN, id: 'R3', fromMe: false } } }])
    const r = await call(t.client, 'get_messages', { chat: ALICE })
    expect((r.data.messages as any[]).find((m) => m.id === 'P3')).toMatchObject({ reactions: [] })
  })

  it('search shows reply_to and reactions, and a message id repeated in another chat keeps its own reactions', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'Q1', 'relatorio mensal da equipe')
    seedText(t.store, BOB_PN, 'Q1', 'relatorio mensal do bob')
    new Ingestor(t.store).onReactions([{ key: { remoteJid: ALICE_PN, id: 'Q1', fromMe: false }, reaction: { text: '❤️', key: { remoteJid: ALICE_PN, id: 'RQ', fromMe: false } } }])
    const r = await call(t.client, 'search_messages', { query: 'relatorio' })
    expect(r.isError, errorOf(r)).toBe(false)
    const results = r.data.results as any[]
    expect(results.find((m) => m.chat === ALICE_PN)).toMatchObject({ id: 'Q1', reply_to: null, reactions: [{ sender: ALICE_PN, emoji: '❤️' }] })
    expect(results.find((m) => m.chat === BOB_PN)).toMatchObject({ id: 'Q1', reactions: [] })
  })

  it('the output never contains a media key, a direct path or a URL', async () => {
    const t = await setup()
    new Ingestor(t.store).onMessages([
      {
        key: { remoteJid: ALICE_PN, id: 'I1', fromMe: false },
        message: {
          imageMessage: {
            mimetype: 'image/png',
            fileLength: 1234,
            url: 'https://mmg.whatsapp.net/SYNTH/x.enc',
            directPath: '/v/t62.7118-24/SYNTH-PATH.enc',
            mediaKey: Buffer.alloc(32, 9),
            fileSha256: Buffer.alloc(32, 3),
            fileEncSha256: Buffer.alloc(32, 4),
          },
        },
        messageTimestamp: NOW_S,
      },
    ])
    const r = await call(t.client, 'get_messages', { chat: ALICE })
    expect(r.data.messages[0]).toMatchObject({ id: 'I1', type: 'image' })
    const raw = JSON.stringify(r.data)
    expect(raw).not.toContain('mmg.whatsapp.net')
    expect(raw).not.toContain('SYNTH-PATH')
    expect(raw).not.toContain(Buffer.alloc(32, 9).toString('base64'))
    expect(raw).not.toMatch(/mediaKey|directPath|"url"/)
  })
})

describe('send_message replies to one stored message of the same chat', () => {
  it('quotes the stored message, with its key and its text, read from the database', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'Q1', 'pergunta original')
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'resposta', reply_to: 'Q1' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls).toHaveLength(1)
    expect(t.sock.sendCalls[0]!.options).toEqual({ quoted: { key: { remoteJid: ALICE_PN, id: 'Q1', fromMe: false }, message: { conversation: 'pergunta original' } } })
  })

  it('names the sender in the quoted key of a group message', async () => {
    const t = await setup()
    seedText(t.store, GROUP, 'G1', 'oi grupo', { participant: ALICE_PN })
    const r = await call(t.client, 'send_message', { to: GROUP, text: 'respondo', reply_to: 'G1' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls[0]!.options).toEqual({ quoted: { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN }, message: { conversation: 'oi grupo' } } })
  })

  it('sends no options when reply_to is not given', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'oi' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls[0]!.options).toBeUndefined()
  })

  it('refuses a reply to a message of another chat, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, BOB_PN, 'B1', 'de outra conversa')
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'resposta', reply_to: 'B1' })
    expect(errorOf(r)).toMatch(/not found in this chat/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a reply to a deleted message, and sends nothing', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'D1', 'apagada')
    t.store.markDeleted(ALICE_PN, 'D1')
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'resposta', reply_to: 'D1' })
    expect(errorOf(r)).toMatch(/deleted/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('applies the send policy first: a locked server sends nothing, even with a valid reply_to', async () => {
    const t = await setup({ allowSend: false })
    seedText(t.store, ALICE_PN, 'Q2', 'pergunta')
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'resposta', reply_to: 'Q2' })
    expect(errorOf(r)).toMatch(/disabled/)
    expect(t.sock.sendCalls).toEqual([])
  })
})

describe('the log keeps no message text', () => {
  it('reacts, edits and deletes without writing the text to the log', async () => {
    const t = await setup()
    seedText(t.store, ALICE_PN, 'S1', 'texto-alheio-789')
    seedText(t.store, ALICE_PN, 'S2', 'texto-proprio-123', { fromMe: true })
    expect((await call(t.client, 'react', { chat: ALICE, message_id: 'S1', emoji: '👍' })).isError).toBe(false)
    expect((await call(t.client, 'edit_message', { chat: ALICE, message_id: 'S2', text: 'texto-novo-456' })).isError).toBe(false)
    expect((await call(t.client, 'delete_message', { chat: ALICE, message_id: 'S2' })).isError).toBe(false)
    expect(t.sock.sendCalls).toHaveLength(3)
    expect(t.lines.length).toBeGreaterThan(0)
    const log = t.lines.join('\n')
    for (const secret of ['texto-alheio-789', 'texto-proprio-123', 'texto-novo-456']) expect(log).not.toContain(secret)
  })
})
