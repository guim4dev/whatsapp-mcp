import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { EVENTS, baileysLogger, strictFields } from '../src/log.js'
import { isoInZone } from '../src/time.js'
import { LINK_TOKEN, MCP_TOKEN, OWNER_PN, captureLogger } from './fakes.js'

describe('log contract', () => {
  it('keeps only allowlisted fields with safe values', () => {
    const out = strictFields({ evt: 'unauthorized', state: 'open', jid: OWNER_PN, text: 'corpo', headers: { authorization: 'Bearer abc' }, code: 401, route: '5500000000001', err: new TypeError('5500000000001 failed') })
    expect(out).toEqual({ evt: 'unauthorized', state: 'open', code: 401, route: 'other', errType: 'TypeError' })
    expect(strictFields({ evt: 'refused_cleanup_failed', err: new Error('synthetic') })).toEqual({ evt: 'refused_cleanup_failed', errType: 'Error' })
    // short "token-like" strings are not enough: values must be in the field's closed set
    expect(strictFields({ evt: 'SENT1', state: 'abc', action: 'x', errType: 'Sentinela', code: '401' })).toEqual({ evt: 'other', state: 'other', action: 'other', errType: 'other', code: null })
  })

  it('free-text messages and interpolation never reach the output', () => {
    const { log, lines } = captureLogger()
    log.info('mensagem livre 5500000000001 %s', 'segredo')
    log.warn({ jid: OWNER_PN }, 'evento')
    log.error(new Error(`falha com ${OWNER_PN}`))
    const all = lines.join('\n')
    expect(all).not.toContain('5500000000001')
    expect(all).not.toContain('segredo')
    expect(all).not.toContain('falha com')
  })

  it('the bind address reaches the log only from a closed set; any other address becomes "other"', () => {
    expect(strictFields({ evt: 'listening', host: '127.0.0.1', port: 3210 })).toEqual({ evt: 'listening', host: '127.0.0.1', port: 3210 })
    expect(strictFields({ evt: 'listening', host: '100.98.172.5' })).toEqual({ evt: 'listening', host: 'other' })
  })

  it('Baileys logger forwards only level + error class, never content', () => {
    const { log, lines } = captureLogger()
    const bl = baileysLogger(log)
    bl.debug({ msg: { conversation: 'DEBUG-SENTINELA' } }, 'recv')
    bl.info({ node: { attrs: { from: OWNER_PN } } }, 'node')
    bl.warn({ key: { remoteJid: OWNER_PN }, text: 'WARN-SENTINELA' }, 'failed to decrypt')
    bl.child({ class: 'x' }).error({ err: new RangeError('ERR-SENTINELA') }, 'boom')
    const custom = new Error('x')
    custom.name = 'NOMESENT'
    class SentinelError extends Error {}
    bl.error(custom)
    bl.error({ err: new SentinelError('y') })
    expect(lines).toHaveLength(4)
    const all = lines.join('\n')
    for (const s of ['DEBUG-SENTINELA', 'WARN-SENTINELA', 'ERR-SENTINELA', '5500000000001', 'decrypt', 'NOMESENT', 'SentinelError']) expect(all).not.toContain(s)
    expect(JSON.parse(lines[1]!)).toMatchObject({ mod: 'baileys', level: 50, errType: 'RangeError', evt: 'baileys_log' })
    expect(JSON.parse(lines[3]!)).toMatchObject({ errType: 'other' })
  })
})

/** Index of the `)` that closes the `(` at `open`. String literals are skipped. -1 when unbalanced. */
function closingParen(text: string, open: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
    } else if (c === "'" || c === '"' || c === '`') {
      quote = c
    } else if (c === '(') {
      depth++
    } else if (c === ')' && --depth === 0) {
      return i
    }
  }
  return -1
}

/** Event literal of every log call in src/ (`log.warn({...}, 'evt')`, `this.log?.info(...)`, `log[level](...)`), with its files. */
function eventLiterals(): Map<string, Set<string>> {
  const srcDir = path.resolve(__dirname, '../src')
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []))
  const found = new Map<string, Set<string>>()
  for (const file of files(srcDir)) {
    const text = fs.readFileSync(file, 'utf8')
    for (const call of text.matchAll(/\blog(?:\??\.(?:trace|debug|info|warn|error|fatal)|\[level\])\(/g)) {
      const open = call.index! + call[0].length - 1
      const close = closingParen(text, open)
      if (close < 0) throw new Error(`unbalanced log call in ${path.relative(srcDir, file)}`)
      const evt = /'([^'\\\n]+)'\s*,?\s*$/.exec(text.slice(open + 1, close))?.[1]
      if (!evt) continue
      const where = found.get(evt) ?? new Set<string>()
      found.set(evt, where.add(path.relative(srcDir, file)))
    }
  }
  return found
}

describe('event names', () => {
  it('every event literal src/ passes to a log call is in EVENTS, or the logger writes it as "other"', () => {
    const found = eventLiterals()
    expect(found.size).toBeGreaterThan(20) // the scan must see the real calls, not match nothing
    const unknown = [...found].filter(([evt]) => !EVENTS.has(evt)).map(([evt, where]) => `${evt} <- ${[...where].join(', ')}`).sort()
    expect(unknown).toEqual([])
  })

  it('an auth event keeps its name through the real logger', () => {
    const { log, lines } = captureLogger()
    log.error({ err: new Error('x') }, 'auth_revoke_failed')
    expect(JSON.parse(lines[0]!)).toMatchObject({ evt: 'auth_revoke_failed', errType: 'Error' })
  })
})

describe('config', () => {
  const base = { MCP_TOKEN, LINK_TOKEN, TRUST_PROXY: 'false' }
  it('refuses to start without strong, distinct tokens', () => {
    expect(() => loadConfig({})).toThrow(/MCP_TOKEN/)
    expect(() => loadConfig({ MCP_TOKEN: 'short', LINK_TOKEN })).toThrow(/MCP_TOKEN/)
    expect(() => loadConfig({ MCP_TOKEN })).toThrow(/LINK_TOKEN/)
    expect(() => loadConfig({ MCP_TOKEN, LINK_TOKEN: MCP_TOKEN })).toThrow(/differ/)
    // proxy mode (the default) needs the proxy secret and the public host
    expect(() => loadConfig({ MCP_TOKEN, LINK_TOKEN })).toThrow(/PROXY_SECRET/)
    expect(() => loadConfig({ MCP_TOKEN, LINK_TOKEN, PROXY_SECRET: MCP_TOKEN, PUBLIC_HOST: 'h' })).toThrow(/differ/)
    expect(() => loadConfig({ MCP_TOKEN, LINK_TOKEN, PROXY_SECRET: 'p'.repeat(40) })).toThrow(/PUBLIC_HOST/)
    expect(loadConfig({ MCP_TOKEN, LINK_TOKEN, PROXY_SECRET: 'p'.repeat(40), PUBLIC_HOST: 'wa.example.test' }).proxySecret).toHaveLength(40)
  })
  it('listens on 127.0.0.1 unless HOST says otherwise (blank HOST means the default)', () => {
    expect(loadConfig(base).host).toBe('127.0.0.1')
    expect(loadConfig({ ...base, HOST: '0.0.0.0' }).host).toBe('0.0.0.0')
    expect(loadConfig({ ...base, HOST: '  ' }).host).toBe('127.0.0.1')
  })
  it('sending is off by default; allowlist defaults to self; error messages never echo the token', () => {
    const c = loadConfig(base)
    expect(c.allowSend).toBe(false)
    expect(c.sendAllowlist).toEqual(['self'])
    expect(c.dataDir).toBe('/data')
    try {
      loadConfig({ MCP_TOKEN: 'abc' })
    } catch (e) {
      expect(String(e)).not.toContain('abc')
    }
    expect(loadConfig({ ...base, SEND_ALLOWLIST: '+55 00 0000-00002, self' }).sendAllowlist).toEqual(['+55 00 0000-00002', 'self'])
  })
})

describe('time', () => {
  it('ISO with the São Paulo offset', () => {
    expect(isoInZone(1_764_780_000, 'America/Sao_Paulo')).toBe('2025-12-03T13:40:00-03:00')
    expect(isoInZone(null, 'America/Sao_Paulo')).toBeNull()
  })
})

describe('network guard of the suite', () => {
  it('blocks DNS and non-loopback connections', async () => {
    const dns = await import('node:dns')
    await expect(dns.promises.lookup('web.whatsapp.com')).rejects.toThrow(/blocked/)
    expect(() => net.connect(443, '157.240.0.1')).toThrow(/blocked/)
    await expect(fetch('https://example.com')).rejects.toThrow(/blocked/)
  })
})
