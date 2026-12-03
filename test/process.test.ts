import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LINK_TOKEN, MCP_TOKEN, tmpDir } from './fakes.js'

/**
 * Runs the BUILT server (dist/index.js) as a real process, behind a simulated proxy, and checks that its
 * stdout+stderr never contain any synthetic canary we push through headers, URL, body and tool arguments.
 * The child runs with the same network guard; without a saved session it never opens a WhatsApp socket.
 */
const ROOT = path.resolve(__dirname, '..')
const PROXY = 'proc-proxy-secret-0000111122223333444455556666'
const HOST = 'wa.canary.test'
const CANARY = 'CANARIO7788'
const CANARY_NUM = '5599911122233'

let child: ChildProcess
let port = 0
let out = ''
const dataDir = tmpDir()

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port
      s.close(() => resolve(p))
    })
  })
}

function req(method: string, p: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let t = ''
      res.on('data', (c) => (t += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t }))
    })
    r.on('error', reject)
    r.end(body)
  })
}

const viaProxy = (extra: Record<string, string> = {}) => ({ host: HOST, 'x-wa-proxy-auth': PROXY, 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.9', ...extra })
const J = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

beforeAll(async () => {
  execFileSync(path.join(ROOT, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.build.json'], { cwd: ROOT })
  port = await freePort()
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', path.join(ROOT, 'test/net-guard.mjs'), path.join(ROOT, 'dist/index.js')], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, MCP_TOKEN, LINK_TOKEN, PROXY_SECRET: PROXY, PUBLIC_HOST: HOST, DATA_DIR: dataDir, PORT: String(port), TRUST_PROXY: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout!.on('data', (c) => (out += c))
  child.stderr!.on('data', (c) => (out += c))
  for (let i = 0; i < 100 && !out.includes('"listening"'); i++) await new Promise((r) => setTimeout(r, 50))
}, 60_000)

afterAll(async () => {
  if (child.exitCode === null) {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
  }
})

describe('built server as a process', () => {
  it('boots without a session, owns the lease and does not connect to WhatsApp', async () => {
    expect(out).toContain('"listening"')
    expect(out).toContain('"lease_acquired"')
    expect(out).toContain('"waiting_for_link_window"')
    const h = await req('GET', '/healthz', {})
    expect(JSON.parse(h.text)).toEqual({ ok: true, state: 'awaiting_link' })
  })

  it('pushes canaries through every input; none reaches stdout/stderr', async () => {
    const canaryHeaders = { 'user-agent': CANARY, 'x-canary': CANARY_NUM, cookie: `c=${CANARY}` }
    // wrong / missing proxy secret, plain http, bad origin
    await req('POST', `/mcp?q=${CANARY}`, { ...J, ...canaryHeaders, host: HOST, authorization: `Bearer ${MCP_TOKEN}` }, CANARY)
    await req('POST', '/mcp', { ...J, ...viaProxy({ 'x-wa-proxy-auth': `x${CANARY}x${CANARY}x${CANARY}x` }) }, CANARY)
    await req('POST', '/mcp', { ...J, ...viaProxy({ 'x-forwarded-proto': 'http', authorization: `Bearer ${MCP_TOKEN}` }) }, CANARY)
    await req('POST', '/mcp', { ...J, ...viaProxy({ origin: `https://${CANARY}.example`, authorization: `Bearer ${MCP_TOKEN}` }) }, CANARY)
    // wrong tokens
    expect((await req('POST', '/mcp', { ...J, ...viaProxy({ authorization: `Bearer ${CANARY}${CANARY_NUM}` }) }, '{}')).status).toBe(401)
    expect((await req('GET', `/link/${CANARY}`, viaProxy({ authorization: `Basic ${Buffer.from(`${CANARY}:${MCP_TOKEN}`).toString('base64')}` }))).status).toBe(401)
    // valid MCP with canary arguments and broken JSON
    const auth = { ...J, ...viaProxy({ authorization: `Bearer ${MCP_TOKEN}` }) }
    expect((await req('POST', '/mcp', auth, `{"broken": "${CANARY}`)).status).toBe(400)
    const list = await req('POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    expect(JSON.parse(list.text).result.tools).toHaveLength(8)
    for (const [name, args] of [
      ['get_messages', { chat: `${CANARY} ${CANARY_NUM}` }],
      ['search_messages', { query: CANARY }],
      ['find_contact', { query: CANARY_NUM }],
      ['send_message', { to: CANARY_NUM, text: CANARY }],
      ['no_such_tool', { x: CANARY }],
    ] as const) {
      const r = await req('POST', '/mcp', auth, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }))
      expect(r.status).toBe(200)
    }
    // /link with the right credential, form posts with canaries
    const link = { ...viaProxy({ authorization: `Basic ${Buffer.from(`u:${LINK_TOKEN}`).toString('base64')}`, origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded' }) }
    expect((await req('GET', '/link', link)).status).toBe(200)
    expect((await req('POST', '/link/pair', link, `csrf=${CANARY}&phone=${CANARY_NUM}`)).status).toBe(403)

    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    expect(out).toContain('"shutting_down"')
    for (const s of [CANARY, CANARY_NUM, MCP_TOKEN, LINK_TOKEN, PROXY, HOST, '198.51.100.9', 'Bearer', 'Basic']) {
      expect(out, s).not.toContain(s)
    }
    for (const line of out.trim().split('\n')) {
      const o = JSON.parse(line) // every line is structured JSON (no stray stderr text)
      expect(Object.keys(o).every((k) => ['level', 'time', 'evt', 'state', 'action', 'code', 'status', 'route', 'reason', 'port', 'count', 'sendEnabled', 'errType', 'mod', 'signal', 'method', 'event'].includes(k))).toBe(true)
    }
    // data files are private
    const mode = (f: string) => (fs.statSync(path.join(dataDir, f)).mode & 0o777).toString(8)
    expect(mode('whatsapp.db')).toBe('600')
    expect(mode('auth')).toBe('700')
  })
})
