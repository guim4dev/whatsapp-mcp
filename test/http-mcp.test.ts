import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import { FailureLimiter, csrfToken } from '../src/http/auth.js'
import { createHttpServer } from '../src/http/server.js'
import { TOOL_NAMES, createMcpServer } from '../src/mcp/tools.js'
import { WhatsAppConnection } from '../src/wa/connection.js'
import { Ingestor } from '../src/wa/ingest.js'
import { SendGuard } from '../src/wa/send.js'
import { ALICE_PN, FakeSocket, GROUP, LINK_TOKEN, MCP_TOKEN, OWNER_PN, STRANGER_PN, captureLogger, fakeAuth, memStore, msg, tmpDir } from './fakes.js'

const servers: { close(): void }[] = []
afterEach(() => {
  while (servers.length) servers.pop()!.close()
})

export const PROXY_SECRET = 'test-proxy-secret-aaaabbbbccccddddeeeeffff00001111'

async function boot(opts: { allowSend?: boolean; publicHost?: string | null; limiter?: FailureLimiter; proxy?: boolean; owner?: boolean } = {}) {
  const store = memStore()
  const { log, lines } = captureLogger()
  const sockets: FakeSocket[] = []
  const conn = new WhatsAppConnection({
    authDir: path.join(tmpDir(), 'auth'),
    store,
    log,
    ownsVolume: () => opts.owner ?? true,
    loadAuth: fakeAuth(false),
    createSocket: (auth) => {
      const s = new FakeSocket()
      s.creds = auth.creds
      sockets.push(s)
      return s
    },
  })
  await conn.start()
  const guard = new SendGuard(store, { allowSend: !!opts.allowSend, allowlist: ['self', ALICE_PN], perMinute: 5, perHour: 20, perDay: 50 })
  const port = await reservePort()
  const server = createHttpServer({
    token: MCP_TOKEN,
    linkToken: LINK_TOKEN,
    publicHost: opts.publicHost ?? null,
    proxySecret: opts.proxy ? PROXY_SECRET : null,
    localPort: opts.publicHost ? null : port,
    log,
    link: conn,
    limiter: opts.limiter,
    createMcp: () => createMcpServer({ store, conn, guard, timeZone: 'America/Sao_Paulo', sleep: async () => {} }),
  })
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r))
  servers.push({ close: () => { conn.stop(); server.close() } })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { base, port, store, conn, sockets, lines }
}

async function client(base: string, token = MCP_TOKEN) {
  const c = new Client({ name: 'test', version: '1.0.0' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  return c
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await c.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
  return { isError: !!r.isError, data: JSON.parse(r.content[0]!.text) }
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }
const H = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const basic = (secret: string) => `Basic ${Buffer.from(`guima:${secret}`).toString('base64')}`

/** Port picked before the server exists: the local Host check compares against it. */
function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port
      probe.close(() => resolve(port))
    })
  })
}

/** node:http can set or drop the Host header, which fetch cannot. Resolves with the status code only. */
function raw(base: string, method: string, p: string, headers: Record<string, string>, body?: string, opts: { noHost?: boolean } = {}): Promise<number> {
  const u = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: p, method, headers, setHost: !opts.noHost }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function linkOpen(c: Awaited<ReturnType<typeof boot>>) {
  c.sockets.length = 0
  await c.conn.openLinkWindow()
  c.sockets[0]!.pairSuccess()
  c.sockets[0]!.open()
  new Ingestor(c.store).onMessages([
    msg(ALICE_PN, 'A1', 'Reunião sintética amanhã', 1_764_780_000, { pushName: 'Alice' }),
    msg(ALICE_PN, 'A2', 'Combinado', 1_764_780_060, { fromMe: true }),
    msg(GROUP, 'G1', 'oi grupo', 1_764_780_120, { participant: ALICE_PN }),
  ])
  c.store.upsertContact({ jid: ALICE_PN, name: 'Alice Sintética' })
}

describe('HTTP surface', () => {
  it('/healthz is public and only reveals ok + state', async () => {
    const { base } = await boot()
    const r = await fetch(`${base}/healthz`)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true, state: 'awaiting_link' })
  })

  it('/mcp: 401 without token, with wrong token and with the link token; no detail in body', async () => {
    const { base } = await boot()
    for (const auth of [undefined, 'Bearer wrong', `Bearer ${LINK_TOKEN}`, basic(MCP_TOKEN)]) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(INIT) })
      expect(r.status).toBe(401)
      expect(await r.text()).toBe('unauthorized')
    }
  })

  it('auth happens before the body is read (huge unauthenticated body gets 401, not 413)', async () => {
    const { base } = await boot()
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: H, body: 'x'.repeat(2 * 1024 * 1024) })
    expect(r.status).toBe(401)
  })

  it('limiter: 429 after repeated failures, keyed on the last X-Forwarded-For hop (forged first hops do not help)', async () => {
    const { base } = await boot({ limiter: new FailureLimiter(3, 60_000), proxy: true })
    const hit = (xff: string, auth = 'Bearer nope') =>
      fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, authorization: auth, 'x-forwarded-for': xff, 'x-forwarded-proto': 'https', 'x-wa-proxy-auth': PROXY_SECRET }, body: '{}' })
    for (let i = 0; i < 3; i++) expect((await hit(`10.0.0.${i}, 203.0.113.7`)).status).toBe(401)
    expect((await hit('1.1.1.1, 203.0.113.7')).status).toBe(429)
    expect((await hit('203.0.113.7', `Bearer ${MCP_TOKEN}`)).status).toBe(429) // locked out even with the right token
    expect((await hit('203.0.113.8')).status).toBe(401) // other client unaffected
  })

  it('proxy mode: direct access without the proxy secret is refused before auth, even with the right token', async () => {
    const { base } = await boot({ proxy: true, limiter: new FailureLimiter(2, 60_000) })
    const auth = { authorization: `Bearer ${MCP_TOKEN}` }
    const post = (h: Record<string, string>) => fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, ...auth, ...h }, body: JSON.stringify(INIT) })
    expect((await post({ 'x-forwarded-proto': 'https' })).status).toBe(403) // no proxy header (overlay peer)
    expect((await post({ 'x-forwarded-proto': 'https', 'x-wa-proxy-auth': 'wrong-secret-wrong-secret-wrong-secret' })).status).toBe(403)
    expect((await post({ 'x-wa-proxy-auth': PROXY_SECRET })).status).toBe(403) // no X-Forwarded-Proto
    expect((await post({ 'x-wa-proxy-auth': PROXY_SECRET, 'x-forwarded-proto': 'http' })).status).toBe(403)
    // A direct peer cannot spoof X-Forwarded-For to dodge the limiter: without the secret it never reaches auth.
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/link`, { headers: { authorization: basic(LINK_TOKEN), 'x-forwarded-for': `10.9.9.${i}`, 'x-forwarded-proto': 'https' } })
      expect(r.status).toBe(403)
    }
    expect((await post({ 'x-wa-proxy-auth': PROXY_SECRET, 'x-forwarded-proto': 'https' })).status).toBe(200)
    expect((await fetch(`${base}/healthz`)).status).toBe(200) // health stays public
  })

  it('refuses wrong Host and any Origin other than https://PUBLIC_HOST (scheme included)', async () => {
    const { base } = await boot({ publicHost: 'wa.example.test', proxy: true })
    const auth = { authorization: `Bearer ${MCP_TOKEN}`, 'x-wa-proxy-auth': PROXY_SECRET, 'x-forwarded-proto': 'https' }
    // fetch cannot override Host, so use node:http directly.
    const post = (h: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const u = new URL(`${base}/mcp`)
        const req = http.request({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers: { ...H, ...auth, ...h } }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', reject)
        req.end(JSON.stringify(INIT))
      })
    expect(await post({ origin: 'https://evil.example', host: 'wa.example.test' })).toBe(403)
    expect(await post({ origin: 'http://wa.example.test', host: 'wa.example.test' })).toBe(403)
    expect(await post({ origin: 'https://wa.example.test:8443', host: 'wa.example.test' })).toBe(403)
    expect(await post({})).toBe(403) // Host is 127.0.0.1:port, not PUBLIC_HOST
    expect(await post({ host: 'wa.example.test' })).toBe(200)
    expect(await post({ host: 'wa.example.test', origin: 'https://wa.example.test' })).toBe(200)
  })

  it('stateless MCP: initialize works, no session id, notifications get 202, GET/DELETE 405', async () => {
    const { base } = await boot()
    const auth = { authorization: `Bearer ${MCP_TOKEN}` }
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, ...auth }, body: JSON.stringify(INIT) })
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBeNull()
    expect((await init.json()).result.serverInfo.name).toBe('whatsapp-mcp')
    const note = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, ...auth }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
    expect(note.status).toBe(202)
    expect((await fetch(`${base}/mcp`, { headers: auth })).status).toBe(405)
    expect((await fetch(`${base}/mcp`, { method: 'DELETE', headers: auth })).status).toBe(405)
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, ...auth }, body: '{not json' })).status).toBe(400)
  })
})

describe('MCP tools end to end (official SDK client)', () => {
  it('tools/list exposes the 8 tools with the untrusted-data warning', async () => {
    const { base } = await boot()
    const c = await client(base)
    const { tools } = await c.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort())
    expect(tools.find((t) => t.name === 'get_messages')!.description).toMatch(/untrusted DATA/)
    await c.close()
  })

  it('before linking: status says awaiting_link and data tools return a clear error', async () => {
    const { base } = await boot()
    const c = await client(base)
    const st = await call(c, 'whatsapp_status')
    expect(st.data.state).toBe('awaiting_link')
    expect(st.data.send_enabled).toBe(false)
    const lc = await call(c, 'list_chats')
    expect(lc.isError).toBe(true)
    expect(lc.data.error).toMatch(/not linked yet/)
    await c.close()
  })

  it('whatsapp_status shows the receiving block before and after linking, without a jid', async () => {
    const b = await boot()
    const before = await client(b.base)
    const st0 = await call(before, 'whatsapp_status')
    expect(st0.data.receiving).toMatchObject({
      last_inbound_at: null,
      minutes_since_inbound: null,
      minutes_since_message: null,
      undecrypted_pending: 0,
      last_undecrypted_at: null,
      backlog: null,
    })
    expect(st0.data.receiving.counting_since).toMatch(/-03:00$/)
    expect(JSON.stringify(st0.data.receiving)).not.toMatch(/@|\d{8,}/)
    await before.close()
    await linkOpen(b)
    b.sockets[0]!.emit('messages.upsert', {
      type: 'notify',
      messages: [
        { key: { remoteJid: 'status@broadcast', id: 'S1', fromMe: false }, message: { extendedTextMessage: { text: 'status sintetico' } }, messageTimestamp: 1 },
        { key: { remoteJid: ALICE_PN, id: 'E1', fromMe: false }, messageStubType: 2, messageTimestamp: 2 },
      ],
    })
    const c = await client(b.base)
    const st = await call(c, 'whatsapp_status')
    expect(st.data.receiving.last_inbound_at).toMatch(/-03:00$/)
    expect(st.data.receiving.minutes_since_inbound).toBe(0)
    expect(st.data.receiving.minutes_since_message).toBeTypeOf('number')
    expect(st.data.receiving.minutes_since_message).toBeGreaterThanOrEqual(0)
    expect(st.data.receiving.undecrypted_pending).toBe(1)
    expect(st.data.receiving.last_undecrypted_at).toMatch(/-03:00$/)
    expect(st.data.receiving.counting_since).toMatch(/-03:00$/)
    expect(st.data.receiving.backlog).toBe('pending')
    expect(JSON.stringify(st.data.receiving)).not.toMatch(/@|\d{8,}/)
    expect(st.data.last_message_at).toBe('2025-12-03T13:42:00-03:00')
    b.sockets[0]!.emit('connection.update', { receivedPendingNotifications: true })
    expect((await call(c, 'whatsapp_status')).data.receiving.backlog).toBe('done')
    await c.close()
  })

  it('after linking: read tools return data with ISO times in America/Sao_Paulo', async () => {
    const b = await boot()
    await linkOpen(b)
    const c = await client(b.base)
    const st = await call(c, 'whatsapp_status')
    expect(st.data).toMatchObject({ state: 'open', linked_as: '…0001', counts: { messages: 3 } })
    expect(JSON.stringify(st.data)).not.toContain(OWNER_PN)
    const chats = await call(c, 'list_chats')
    expect(chats.data.chats[0].last_message_at).toMatch(/-03:00$/)
    const msgs = await call(c, 'get_messages', { chat: 'Alice Sintética', limit: 10 })
    expect(msgs.data.messages.map((m: any) => m.id)).toEqual(['A1', 'A2'])
    expect(msgs.data.messages[0].time).toBe('2025-12-03T13:40:00-03:00')
    expect(msgs.data.notice).toMatch(/untrusted/)
    const byNumber = await call(c, 'get_messages', { chat: '+55 00 0000-00002' })
    expect(byNumber.data.messages).toHaveLength(2)
    const found = await call(c, 'search_messages', { query: 'reuniao' })
    expect(found.data.results.map((m: any) => m.id)).toEqual(['A1'])
    const fc = await call(c, 'find_contact', { query: 'alice' })
    expect(fc.data.contacts[0].jid).toBe(ALICE_PN)
    const groups = await call(c, 'list_groups')
    expect(groups.data.groups[0].jid).toBe(GROUP)
    const g = await call(c, 'get_group', { group: GROUP })
    expect(g.data.participants).toHaveLength(2)
    const bad = await call(c, 'get_messages', { chat: 'x', before: 'not-a-date' })
    expect(bad.isError).toBe(true)
    await c.close()
  })

  it('send_message is locked by default', async () => {
    const b = await boot()
    await linkOpen(b)
    const c = await client(b.base)
    const r = await call(c, 'send_message', { to: '5500000000002', text: 'oi' })
    expect(r.isError).toBe(true)
    expect(r.data.error).toMatch(/ALLOW_SEND=false/)
    expect(b.sockets[0]!.sent).toHaveLength(0)
    await c.close()
  })

  it('send_message with ALLOW_SEND: allowlisted target and self ok; others refused', async () => {
    const b = await boot({ allowSend: true })
    await linkOpen(b)
    const c = await client(b.base)
    expect((await call(c, 'send_message', { to: '5500000000002', text: 'oi' })).data.sent).toBe(true)
    expect((await call(c, 'send_message', { to: OWNER_PN, text: 'nota' })).data.sent).toBe(true)
    const no = await call(c, 'send_message', { to: '5500000000003', text: 'oi' })
    expect(no.data.error).toMatch(/SEND_ALLOWLIST/)
    const grp = await call(c, 'send_message', { to: GROUP, text: 'oi' })
    expect(grp.isError).toBe(true)
    expect(b.sockets[0]!.sent.map((s) => s.jid)).toEqual([ALICE_PN, OWNER_PN])
    await c.close()
  })

  it('two clients in parallel share the same data', async () => {
    const b = await boot()
    await linkOpen(b)
    const [c1, c2] = await Promise.all([client(b.base), client(b.base)])
    const [r1, r2] = await Promise.all([call(c1, 'whatsapp_status'), call(c2, 'list_chats')])
    expect(r1.data.state).toBe('open')
    expect(r2.data.chats.length).toBeGreaterThan(0)
    await Promise.all([c1.close(), c2.close()])
  })
})

describe('/link', () => {
  it('requires the LINK token (MCP token is not enough)', async () => {
    const { base } = await boot()
    expect((await fetch(`${base}/link`)).status).toBe(401)
    expect((await fetch(`${base}/link`, { headers: { authorization: basic(MCP_TOKEN) } })).status).toBe(401)
    expect((await fetch(`${base}/link`, { headers: { authorization: `Bearer ${MCP_TOKEN}` } })).status).toBe(401)
    const ok = await fetch(`${base}/link`, { headers: { authorization: basic(LINK_TOKEN) } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toBe('no-store')
    expect(ok.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const html = await ok.text()
    expect(html).toContain('Abrir janela de vínculo')
    expect(html).not.toContain('<svg')
  })

  it('shows the account mismatch warning while the refused marker remains set', async () => {
    const b = await boot()
    b.store.setMeta('account_pn', OWNER_PN)
    await b.conn.openLinkWindow()
    const socket = b.sockets[0]!
    socket.pairSuccess(STRANGER_PN)
    socket.open(STRANGER_PN)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(socket.loggedOut).toBe(true)
    expect(b.conn.refused).toBe('account_mismatch')
    const html = await (await fetch(`${b.base}/link`, { headers: { authorization: basic(LINK_TOKEN) } })).text()
    expect(html).toContain('Foi vinculada uma conta diferente da conta fixada neste servidor; ela foi desconectada.')
    expect(html).not.toContain('O aparelho foi deslogado.')
  })

  it('open window needs CSRF + same origin; then shows the QR; pairing code works', async () => {
    const b = await boot()
    const auth = { authorization: basic(LINK_TOKEN), 'content-type': 'application/x-www-form-urlencoded' }
    const csrf = csrfToken(LINK_TOKEN)
    expect((await fetch(`${b.base}/link/open`, { method: 'POST', headers: { ...auth, origin: b.base }, body: 'csrf=wrong' })).status).toBe(403)
    expect((await fetch(`${b.base}/link/open`, { method: 'POST', headers: { ...auth, origin: 'https://evil.example' }, body: `csrf=${csrf}` })).status).toBe(403)
    expect((await fetch(`${b.base}/link/open`, { method: 'POST', headers: auth, body: `csrf=${csrf}` })).status).toBe(403) // Origin required on form posts
    expect((await fetch(`${b.base}/link/open`, { method: 'POST', headers: { ...auth, origin: b.base }, body: `csrf=${csrf}` })).status).toBe(200)
    b.sockets[0]!.emit('connection.update', { qr: 'QR-SINTETICO' })
    const page = await (await fetch(`${b.base}/link`, { headers: { authorization: basic(LINK_TOKEN) } })).text()
    expect(page).toContain('<svg')
    const pair = await fetch(`${b.base}/link/pair`, { method: 'POST', headers: { ...auth, origin: b.base }, body: `csrf=${csrf}&phone=5500000000001` })
    expect(await pair.text()).toContain('ABCD1234')
    b.sockets[0]!.pairSuccess()
    b.sockets[0]!.open()
    const after = await (await fetch(`${b.base}/link`, { headers: { authorization: basic(LINK_TOKEN) } })).text()
    expect(after).toContain('Conectado como')
    expect(after).not.toContain('<svg')
    expect(after).not.toContain('5500000000001')
  })
})

describe('volume ownership over HTTP (r3856 ALTA 2)', () => {
  it('without the lease /link/open and /link/pair answer 409 and create no socket', async () => {
    const b = await boot({ owner: false })
    const form = { authorization: basic(LINK_TOKEN), 'content-type': 'application/x-www-form-urlencoded', origin: b.base }
    const csrf = csrfToken(LINK_TOKEN)
    const open = await fetch(`${b.base}/link/open`, { method: 'POST', headers: form, body: `csrf=${csrf}` })
    expect(open.status).toBe(409)
    expect(await open.text()).not.toContain('<svg')
    const pair = await fetch(`${b.base}/link/pair`, { method: 'POST', headers: form, body: `csrf=${csrf}&phone=5500000000001` })
    expect(pair.status).toBe(409)
    expect(b.sockets).toHaveLength(0)
    expect(b.conn.linkWindowOpen).toBe(false)
    expect(b.lines.some((l) => l.includes('"not_owner"'))).toBe(true)
  })
})

describe('log redaction over a full flow', () => {
  it('no token, QR, pairing code, number fragment or message body reaches the log', async () => {
    const b = await boot({ allowSend: true })
    const csrf = csrfToken(LINK_TOKEN)
    const form = { authorization: basic(LINK_TOKEN), 'content-type': 'application/x-www-form-urlencoded', origin: b.base }
    await fetch(`${b.base}/mcp`, { method: 'POST', headers: { ...H, authorization: `Bearer ${LINK_TOKEN}` }, body: '{}' })
    await fetch(`${b.base}/link?token=${MCP_TOKEN}`, { headers: { authorization: basic(MCP_TOKEN) } })
    await fetch(`${b.base}/link/open`, { method: 'POST', headers: form, body: `csrf=${csrf}` })
    b.sockets[0]!.emit('connection.update', { qr: 'QR-SENTINELA-77' })
    await fetch(`${b.base}/link/pair`, { method: 'POST', headers: form, body: `csrf=${csrf}&phone=5500000000001` })
    b.sockets[0]!.pairSuccess()
    b.sockets[0]!.open()
    b.sockets[0]!.emit('messages.upsert', { messages: [msg(ALICE_PN, 'S1', 'CORPO-SENTINELA secreto', 1_764_780_000, { pushName: 'NOME-SENTINELA' })] })
    b.sockets[0]!.emit('messages.upsert', { messages: [{ key: { remoteJid: ALICE_PN, id: 'S2' }, message: { conversation: 7 }, messageTimestamp: 'bad' }] })
    const c = await client(b.base)
    await call(c, 'send_message', { to: '5500000000002', text: 'ENVIO-SENTINELA' })
    await call(c, 'send_message', { to: '5500000000003', text: 'ENVIO-SENTINELA-2' })
    await call(c, 'get_messages', { chat: 'NOME-SENTINELA' })
    await c.close()
    b.sockets[0]!.close(401)
    const all = b.lines.join('\n')
    expect(b.lines.length).toBeGreaterThan(5)
    for (const sentinel of [MCP_TOKEN, LINK_TOKEN, 'QR-SENTINELA', 'ABCD1234', 'CORPO-SENTINELA', 'NOME-SENTINELA', 'ENVIO-SENTINELA', '0000000', '@s.whatsapp.net', '@lid', 'Bearer', 'Basic']) {
      expect(all, sentinel).not.toContain(sentinel)
    }
    for (const line of b.lines) {
      const obj = JSON.parse(line)
      expect(typeof obj.evt).toBe('string')
    }
  })
})

describe('local border (parecer r4081)', () => {
  const auth = { ...H, authorization: `Bearer ${MCP_TOKEN}` }

  it('without PUBLIC_HOST, Host must be exactly 127.0.0.1:<port> or localhost:<port> (lower case), on every route', async () => {
    const { base, port } = await boot()
    const wrongHosts = [`evil.example:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `localhost.:${port}`, `[::1]:${port}`, `192.168.0.10:${port}`]
    for (const host of wrongHosts) {
      expect(await raw(base, 'POST', '/mcp', { ...auth, host }, JSON.stringify(INIT)), host).toBe(403)
      expect(await raw(base, 'GET', '/healthz', { host }), host).toBe(403)
    }
    expect(await raw(base, 'POST', '/mcp', auth, JSON.stringify(INIT), { noHost: true })).toBe(403)
    expect(await raw(base, 'GET', '/healthz', {}, undefined, { noHost: true })).toBe(403)
    expect(await raw(base, 'POST', '/mcp', { ...auth, host: `LOCALHOST:${port}` }, JSON.stringify(INIT))).toBe(200)
    expect(await raw(base, 'GET', '/healthz', { host: `localhost:${port}` })).toBe(200)
  })

  it('/mcp refuses any Origin in local mode (MCP clients send none); /link keeps its Origin rule', async () => {
    const { base } = await boot()
    for (const origin of [base, 'https://evil.example', 'null']) {
      expect(await raw(base, 'POST', '/mcp', { ...auth, origin }, JSON.stringify(INIT)), origin).toBe(403)
    }
    expect(await raw(base, 'POST', '/mcp', auth, JSON.stringify(INIT))).toBe(200)
  })

  it('Sec-Fetch-Site other than same-origin or none is refused before auth on /mcp and /link (r4081 A)', async () => {
    const { base } = await boot()
    for (let i = 0; i < 11; i++) expect((await fetch(`${base}/link`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, authorization: `Bearer ${MCP_TOKEN}`, 'sec-fetch-site': 'same-site' }, body: JSON.stringify(INIT) })).status).toBe(403)
    // The 11 refusals never reached the limiter: a valid request still passes.
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { ...H, authorization: `Bearer ${MCP_TOKEN}` }, body: JSON.stringify(INIT) })).status).toBe(200)
    // same-origin and none go on to auth as usual.
    expect((await fetch(`${base}/link`, { headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(401)
    expect((await fetch(`${base}/link`, { headers: { 'sec-fetch-site': 'none', authorization: basic(LINK_TOKEN) } })).status).toBe(200)
  })

  it('11 refused requests (wrong Host, no Host, Origin on /mcp) do not raise the limiter; a valid request still passes', async () => {
    const { base } = await boot()
    const bad = [
      () => raw(base, 'POST', '/mcp', { ...auth, host: 'evil.example' }, JSON.stringify(INIT)),
      () => raw(base, 'POST', '/mcp', auth, JSON.stringify(INIT), { noHost: true }),
      () => raw(base, 'POST', '/mcp', { ...auth, origin: base }, JSON.stringify(INIT)),
    ]
    for (let i = 0; i < 11; i++) expect(await bad[i % bad.length]!()).toBe(403)
    expect(await raw(base, 'POST', '/mcp', auth, JSON.stringify(INIT))).toBe(200)
  })

  it('control: 11 wrong tokens do reach the limiter, so the test above is not vacuous', async () => {
    const { base } = await boot()
    const wrong = { ...H, authorization: 'Bearer wrong' }
    for (let i = 0; i < 10; i++) expect(await raw(base, 'POST', '/mcp', wrong, '{}')).toBe(401)
    expect(await raw(base, 'POST', '/mcp', wrong, '{}')).toBe(429)
  })
})
