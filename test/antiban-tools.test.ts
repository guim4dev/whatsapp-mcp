import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMcpServer } from '../src/mcp/tools.js'
import { AntiBanGuard } from '../src/wa/antiban.js'
import { WhatsAppConnection } from '../src/wa/connection.js'
import { Ingestor } from '../src/wa/ingest.js'
import { SendGuard } from '../src/wa/send.js'
import { ALICE_PN, BOB_PN, FakeSocket, GROUP, captureLogger, fakeAuth, memStore, msg, seedConfirmedSession, tmpDir } from './fakes.js'

const T0 = 1_700_000_000_000
const MINUTE = 60_000
// Bare numbers, as a client sends them. ALICE and BOB are on the allowlist, STRANGER is not.
const ALICE = '5500000000002'
const BOB = '5500000000003'
const STRANGER = '5500000000099'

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

type SetupOpts = { allowSend?: boolean; withAntiban?: boolean; perMinute?: number; perDay?: number }

/**
 * An open, confirmed link behind the real MCP tools, over an in-memory transport.
 * The antiban guard goes to the tools only. The connection hook has its own tests in antiban-connection.test.ts:
 * an open link there would start the 60 s post-reconnect ramp, and this fake clock does not advance it.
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
  const antiban = opts.withAntiban === false ? null : new AntiBanGuard({ statePath: path.join(dir, 'antiban.json'), isOwner: () => true, log })
  const guard = new SendGuard(store, {
    allowSend: opts.allowSend ?? true,
    allowlist: [ALICE_PN, BOB_PN, GROUP],
    perMinute: opts.perMinute ?? 50,
    perHour: 500,
    perDay: opts.perDay ?? 500,
  })
  const server: McpServer = createMcpServer({ store, conn, guard, antiban: antiban ?? undefined, timeZone: 'America/Sao_Paulo', sleep: async () => {} })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close()
    conn.stop()
  })
  return { store, conn, client, sock: sockets[0]!, antiban }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
  return { isError: !!r.isError, data: JSON.parse(r.content[0]!.text) as Record<string, any> }
}

describe('whatsapp_status and the antiban state', () => {
  it('shows risk, counts and flags, with no number, JID or text', async () => {
    const t = await setup()
    const st = await call(t.client, 'whatsapp_status')
    expect(st.data.state).toBe('open')
    expect(st.data.antiban).toMatchObject({ risk: 'low', score: 0, reconnect_held: false, send_throttled: false, timelocked: false, warmup: { total_days: 7 } })
    expect(JSON.stringify(st.data.antiban)).not.toMatch(/\d{8,}|@/)
  })

  it('shows reconnect_held from the connection', async () => {
    const t = await setup()
    t.conn.reconnectHeld = true
    expect((await call(t.client, 'whatsapp_status')).data.antiban.reconnect_held).toBe(true)
  })

  it('is null when the server runs without antiban', async () => {
    const t = await setup({ withAntiban: false })
    expect((await call(t.client, 'whatsapp_status')).data.antiban).toBeNull()
  })
})

describe('send_message with antiban', () => {
  it('ALLOW_SEND off refuses before antiban runs', async () => {
    const t = await setup({ allowSend: false })
    const beforeSend = vi.spyOn(t.antiban!, 'beforeSend')
    const r = await call(t.client, 'send_message', { to: ALICE, text: 'oi' })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/ALLOW_SEND=false/)
    expect(beforeSend).not.toHaveBeenCalled()
    expect(t.sock.sent).toHaveLength(0)
  })

  it('a sent message counts in the send quota and in the warm-up', async () => {
    const t = await setup({ perMinute: 1 })
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'oi' })).isError).toBe(false)
    expect(t.antiban!.status(false).warmup.today_sent).toBe(1)
    const again = await call(t.client, 'send_message', { to: ALICE, text: 'de novo' })
    expect(again.isError).toBe(true)
    expect(again.data.error).toMatch(/at most 1 per minute/)
    expect(t.sock.sent).toHaveLength(1)
  })

  it('a risk block sends nothing and spends no daily quota', async () => {
    const t = await setup({ perDay: 1 })
    t.antiban!.onDisconnect(403) // one 403 is high risk for about 30 s
    const blocked = await call(t.client, 'send_message', { to: ALICE, text: 'oi' })
    expect(blocked.isError).toBe(true)
    expect(blocked.data.error).toMatch(/risk is high/)
    expect(t.sock.sent).toHaveLength(0)
    vi.setSystemTime(T0 + 40 * MINUTE) // the risk falls; the one daily send is still free
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'depois' })).isError).toBe(false)
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'mais uma' })).data.error).toMatch(/at most 1 per day/)
  })

  it('a 463 from WhatsApp blocks new chats only; a known chat still gets through', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'oi' })).isError).toBe(false) // ALICE is now a known chat
    t.sock.sendImpl = async () => {
      throw Object.assign(new Error('reachout'), { output: { statusCode: 463 } })
    }
    expect((await call(t.client, 'send_message', { to: BOB, text: 'oi' })).isError).toBe(true)
    t.sock.sendImpl = async () => ({ key: { id: 'OK' } })
    expect((await call(t.client, 'send_message', { to: BOB, text: 'de novo' })).data.error).toMatch(/new contacts are blocked/)
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'segue' })).isError).toBe(false)
    expect(t.antiban!.status(false).timelocked).toBe(true)
  })

  it('only a failed WhatsApp send counts as a message failure', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_message', { to: STRANGER, text: 'oi' })).data.error).toMatch(/SEND_ALLOWLIST/)
    expect(t.antiban!.status(false).failed_last_hour).toBe(0)
    t.sock.sendImpl = async () => {
      throw new Error('socket closed')
    }
    expect((await call(t.client, 'send_message', { to: ALICE, text: 'oi' })).isError).toBe(true)
    expect(t.antiban!.status(false).failed_last_hour).toBe(1)
  })

  it('a rate window longer than the pacing cap blocks instead of holding the request', async () => {
    const t = await setup({ perMinute: 100 })
    for (let i = 0; i < 8; i++) expect((await call(t.client, 'send_message', { to: ALICE, text: `mensagem ${i}` })).isError).toBe(false)
    const ninth = await call(t.client, 'send_message', { to: ALICE, text: 'mensagem 8' })
    expect(ninth.isError).toBe(true)
    expect(ninth.data.error).toMatch(/rate limit window is full/)
    expect(t.sock.sent).toHaveLength(8)
  })
})

describe('send_message to an allowlisted group with mentions', () => {
  const ALICE_USER = ALICE_PN.split('@')[0]

  it('sends to the group and passes the mentions of members whose @number is in the text', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_message', { to: GROUP, text: `@${ALICE_USER} olha o link`, mentions: [ALICE_PN] })
    expect(r.isError).toBe(false)
    expect(r.data.to).toBe(GROUP)
    expect(t.sock.sent).toEqual([{ jid: GROUP, text: `@${ALICE_USER} olha o link`, mentions: [ALICE_PN] }])
  })

  it('a plain message to the group has no mentions field', async () => {
    const t = await setup()
    expect((await call(t.client, 'send_message', { to: GROUP, text: 'oi grupo' })).isError).toBe(false)
    expect(t.sock.sent).toEqual([{ jid: GROUP, text: 'oi grupo' }])
  })

  it('refuses a mention of someone who is not a member, and sends nothing', async () => {
    const t = await setup()
    const user = BOB_PN.split('@')[0]
    const r = await call(t.client, 'send_message', { to: GROUP, text: `@${user} oi`, mentions: [BOB_PN] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/not a member/)
    expect(t.sock.sent).toHaveLength(0)
    expect(t.antiban!.status(false).warmup.today_sent).toBe(0)
  })

  it('refuses a mention whose @number is missing from the text', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_message', { to: GROUP, text: 'olha o link', mentions: [ALICE_PN] })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/must contain @/)
    expect(t.sock.sent).toHaveLength(0)
  })

  it('refuses mentions in a message to a person, and malformed mention jids', async () => {
    const t = await setup()
    const toPerson = await call(t.client, 'send_message', { to: ALICE, text: `@${ALICE_USER} oi`, mentions: [ALICE_PN] })
    expect(toPerson.data.error).toMatch(/only in a group/)
    const bad = await call(t.client, 'send_message', { to: GROUP, text: '@todos oi', mentions: ['todos'] })
    expect(bad.data.error).toMatch(/mention/)
    expect(t.sock.sent).toHaveLength(0)
  })

  it('a group that is not on the allowlist is refused before anything else', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_message', { to: '120363000000000099@g.us', text: 'oi' })
    expect(r.data.error).toMatch(/SEND_ALLOWLIST/)
    expect(t.sock.sent).toHaveLength(0)
  })
})

describe('read tools', () => {
  it('never call a method that marks messages, sends receipts or changes presence', async () => {
    const t = await setup()
    const sock = t.sock as unknown as Record<string, unknown>
    const marks = ['readMessages', 'sendPresenceUpdate', 'sendReceipt', 'presenceSubscribe', 'chatModify'].map((name) => {
      const spy = vi.fn()
      sock[name] = spy
      return spy
    })
    const sendMessage = vi.spyOn(t.sock, 'sendMessage')
    const ts = Math.floor(T0 / 1000)
    new Ingestor(t.store).onMessages([
      msg(ALICE_PN, 'A1', 'Reunião sintética amanhã', ts, { pushName: 'Alice' }),
      msg(GROUP, 'G1', 'oi grupo', ts, { participant: ALICE_PN }),
    ])
    t.store.upsertContact({ jid: ALICE_PN, name: 'Alice Sintética' })
    const reads: [string, Record<string, unknown>][] = [
      ['whatsapp_status', {}],
      ['list_chats', {}],
      ['get_messages', { chat: ALICE_PN }],
      ['search_messages', { query: 'Reunião' }],
      ['find_contact', { query: 'Alice' }],
      ['list_groups', {}],
      ['get_group', { group: GROUP }],
    ]
    for (const [name, args] of reads) {
      const r = await call(t.client, name, args)
      expect(r.isError, name).toBe(false)
    }
    for (const spy of [...marks, sendMessage]) expect(spy).not.toHaveBeenCalled()
  })
})
