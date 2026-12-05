import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { baileysLogger, strictFields } from '../src/log.js'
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
