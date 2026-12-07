import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Item 6e: a child process that loads baileys-antiban cannot reach the network or start a process.
// The probe refuses modules by name with module.registerHooks. The control run shows the probe sees real imports.
const PROBE = fileURLToPath(new URL('./fixtures/egress-probe.mjs', import.meta.url))
const NET_GUARD = new URL('./net-guard.mjs', import.meta.url).href

/** Network and process modules, bare and with the node: prefix. */
const BUILTINS = ['net', 'http', 'https', 'dns', 'tls', 'dgram', 'child_process', 'worker_threads']
/** Proxy agents that baileys-antiban declares. Only proxyRotator would load them. */
const PROXY_PACKAGES = ['socks-proxy-agent', 'http-proxy-agent', 'https-proxy-agent']
const BLOCKED = [...BUILTINS.flatMap((m) => [m, `node:${m}`]), ...PROXY_PACKAGES]

type Report = { control: boolean; esm: Record<string, string>; cjs: Record<string, string>; fetchCalls: number; exercise: string }

function probe(env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env }
  delete base.NODE_OPTIONS
  const r = spawnSync(process.execPath, ['--import', NET_GUARD, PROBE], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...base, EGRESS_BLOCK: JSON.stringify(BLOCKED), ...env },
  })
  const line = r.stdout.split('\n').find((l) => l.startsWith('EGRESS_REPORT '))
  return { status: r.status, stderr: r.stderr, report: line ? (JSON.parse(line.slice('EGRESS_REPORT '.length)) as Report) : null }
}

describe('antiban egress (item 6e)', () => {
  it('refuses every listed module, by import and by require, with and without node:', () => {
    const r = probe()
    expect(r.status, r.stderr).toBe(0)
    expect(r.report).not.toBeNull()
    for (const name of BLOCKED) {
      expect(r.report!.esm[name], `import ${name}`).toBe('blocked')
      expect(r.report!.cjs[name], `require ${name}`).toBe('blocked')
    }
  })

  it('loads baileys-antiban under the refusals, runs the used classes, and never calls fetch', () => {
    const r = probe()
    expect(r.report).not.toBeNull()
    expect(r.report!.exercise).toBe('ok')
    expect(r.report!.fetchCalls).toBe(0)
  })

  it('control: without the refusals the same probe sees the imports allowed', () => {
    const c = probe({ EGRESS_CONTROL: '1' })
    expect(c.status, c.stderr).toBe(0)
    expect(c.report).not.toBeNull()
    expect(c.report!.esm.net).toBe('allowed')
    expect(c.report!.esm['node:net']).toBe('allowed')
    expect(c.report!.cjs['node:http']).toBe('allowed')
  })
})
