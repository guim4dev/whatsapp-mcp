import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { csrfToken } from '../src/http/auth.js'
import { TOOL_NAMES } from '../src/mcp/tools.js'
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

function req(method: string, p: string, headers: Record<string, string>, body?: string, onPort = port): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: onPort, path: p, method, headers }, (res) => {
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

type Proc = { child: ChildProcess; port: number; out: () => string; stop: () => Promise<void> }
const extra: Proc[] = []

/** Starts dist/index.js as a real process with the network guard (and optional extra preloads). */
async function spawnServer(dir: string, preloads: string[] = [], env: Record<string, string> = {}, waitFor = '"listening"'): Promise<Proc> {
  const p = await freePort()
  let text = ''
  const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', path.join(ROOT, 'test/net-guard.mjs'), ...preloads.flatMap((x) => ['--import', path.join(ROOT, x)]), path.join(ROOT, 'dist/index.js')], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, MCP_TOKEN, LINK_TOKEN, PROXY_SECRET: PROXY, PUBLIC_HOST: HOST, DATA_DIR: dir, PORT: String(p), TRUST_PROXY: 'true', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  c.stdout!.on('data', (x) => (text += x))
  c.stderr!.on('data', (x) => (text += x))
  const stop = async () => {
    if (c.exitCode === null && c.signalCode === null) {
      c.kill('SIGTERM')
      await new Promise((r) => c.once('exit', r))
    }
  }
  try {
    // Ready = HTTP listening AND the lease state we expect; a child that dies first is an explicit failure.
    for (let i = 0; i < 300 && !(text.includes('"listening"') && text.includes(waitFor)); i++) {
      if (c.exitCode !== null || c.signalCode !== null) throw new Error(`server exited early (code ${c.exitCode})`)
      await new Promise((r) => setTimeout(r, 50))
    }
    if (!(text.includes('"listening"') && text.includes(waitFor))) throw new Error(`server not ready: ${waitFor}`)
    let healthy = false
    const healthDeadline = Date.now() + 10_000
    for (let i = 0; i < 100 && Date.now() < healthDeadline; i++) {
      if (c.exitCode !== null || c.signalCode !== null) throw new Error(`server exited during healthz wait (code ${c.exitCode})`)
      const remaining = healthDeadline - Date.now()
      healthy = await new Promise<boolean>((resolve) => {
        const request = http.get({ host: '127.0.0.1', port: p, path: '/healthz' }, (res) => {
          res.resume()
          resolve(res.statusCode === 200)
        })
        request.setTimeout(Math.min(1_000, remaining), () => request.destroy())
        request.on('error', () => resolve(false))
      })
      if (healthy) break
      await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, healthDeadline - Date.now()))))
    }
    if (!healthy) throw new Error('server not healthy: /healthz never returned 200')
  } catch (error) {
    await stop()
    throw error
  }
  const proc: Proc = {
    child: c,
    port: p,
    out: () => text,
    stop,
  }
  extra.push(proc)
  return proc
}

async function until(cond: () => boolean, ms = 15_000) {
  for (let t = 0; t < ms && !cond(); t += 50) await new Promise((r) => setTimeout(r, 50))
  return cond()
}

/** Patterns of key material: libsignal object dumps, field names, hex (plain or Node <Buffer> spaced) and base64 of 32+ bytes. */
const KEY_PATTERNS: [string, RegExp][] = [
  ['field rootKey', /rootKey/i],
  ['field privKey', /privKey/i],
  ['SessionEntry dump', /SessionEntry|currentRatchet|ephemeralKeyPair|indexInfo|_chains/],
  ['libsignal message', /Closing session|Opening session|Session already|Removing old closed session/],
  ['Node Buffer dump', /<Buffer/],
  ['hex >= 32 bytes', /[0-9a-f]{64}/i],
  ['spaced hex >= 16 bytes', /(?:[0-9a-f]{2} ){15}[0-9a-f]{2}/i],
  ['base64 >= 32 bytes', /[A-Za-z0-9+/]{43}=?/],
]
const ALLOWED_KEYS = ['level', 'time', 'evt', 'state', 'action', 'code', 'status', 'route', 'reason', 'port', 'host', 'count', 'sendEnabled', 'errType', 'mod', 'signal', 'method', 'event']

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
  for (const p of extra) await p.stop()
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
    expect(JSON.parse(list.text).result.tools).toHaveLength(TOOL_NAMES.length)
    for (const [name, args] of [
      ['get_messages', { chat: `${CANARY} ${CANARY_NUM}` }],
      ['search_messages', { query: CANARY }],
      ['find_contact', { query: CANARY_NUM }],
      ['send_message', { to: CANARY_NUM, text: CANARY }],
      ['send_image', { to: CANARY_NUM, file: CANARY, caption: CANARY }],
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
      expect(Object.keys(o).every((k) => ALLOWED_KEYS.includes(k))).toBe(true)
    }
    // data files are private
    const mode = (f: string) => (fs.statSync(path.join(dataDir, f)).mode & 0o777).toString(8)
    expect(mode('whatsapp.db')).toBe('600')
    expect(mode('auth')).toBe('700')
  })
})

describe('process output (r3856 ALTA 3): no key material on stdout/stderr', () => {
  it('a synthetic libsignal session rotating inside the real server never reaches the output', async () => {
    const dir = tmpDir()
    const doneFile = path.join(dir, 'rotation.done')
    const p = await spawnServer(dir, ['test/signal-rotation.mjs'], { ROTATION_DONE_FILE: doneFile })
    expect(await until(() => fs.existsSync(doneFile))).toBe(true) // the rotation really ran (open, close, prune)
    await until(() => p.out().includes('"stray_output"'), 3_000)
    await p.stop()
    const out = p.out()
    expect(out).toContain('"shutting_down"')
    // the interception happened and was counted, without content
    const stray = out.trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.evt === 'stray_output')
    for (const kind of ['console', 'stdout', 'stderr', 'warning']) expect(stray.some((o) => o.mod === kind && o.count > 0), kind).toBe(true)
    // 8 direct console calls in signal-rotation.mjs; libsignal 7 itself no longer logs session state to console.
    const consoleTotal = stray.filter((o) => o.mod === 'console').reduce((n, o) => n + o.count, 0)
    expect(consoleTotal).toBeGreaterThanOrEqual(8)
    for (const [name, re] of KEY_PATTERNS) expect(re.test(out), `${name}: ${re}`).toBe(false)
    for (const line of out.trim().split('\n')) {
      const o = JSON.parse(line) // nothing but our structured lines
      expect(Object.keys(o).every((k) => ALLOWED_KEYS.includes(k)), line).toBe(true)
    }
  }, 40_000)
})

describe('deploy hand-over (r3856 ALTA 2): two instances on the same volume', () => {
  it('the instance without the lease opens no socket and answers 409 to /link/open; it takes over after the owner stops', async () => {
    const dir = tmpDir()
    const a = await spawnServer(dir, [], {}, '"lease_acquired"')
    expect(a.out()).toContain('"lease_acquired"')
    const b = await spawnServer(dir, [], {}, '"lease_waiting"')
    expect(b.out()).toContain('"lease_waiting"')
    expect(b.out()).not.toContain('"lease_acquired"')
    const form = { ...viaProxy({ authorization: `Basic ${Buffer.from(`u:${LINK_TOKEN}`).toString('base64')}`, origin: `https://${HOST}`, 'content-type': 'application/x-www-form-urlencoded' }) }
    const csrf = csrfToken(LINK_TOKEN)
    const open = await req('POST', '/link/open', form, `csrf=${csrf}`, b.port)
    expect(open.status).toBe(409)
    expect(open.text).not.toContain('<svg')
    expect(b.out()).toContain('"not_owner"')
    expect(b.out()).not.toContain('"link_window_opened"')
    // the lease row still names instance A
    const db = new DatabaseSync(path.join(dir, 'whatsapp.db'))
    const owner1 = (db.prepare('SELECT owner FROM lease WHERE id = 1').get() as { owner: string }).owner
    await a.stop()
    expect(await until(() => b.out().includes('"lease_acquired"'), 20_000)).toBe(true)
    const owner2 = (db.prepare('SELECT owner FROM lease WHERE id = 1').get() as { owner: string }).owner
    db.close()
    expect(owner2).not.toBe(owner1)
    await b.stop()
  }, 40_000)
})

