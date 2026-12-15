import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tmpDir } from './fakes.js'

/**
 * Scripts of the local install. Here they run with the fake curl and systemctl in test/fixtures/bin: nothing
 * touches the network, a real service or a WhatsApp account. The number and the password are synthetic.
 */
const ROOT = path.resolve(__dirname, '..')
const SCRIPT = {
  instalar: path.join(ROOT, 'scripts/instalar_local.sh'),
  status: path.join(ROOT, 'scripts/status_local.sh'),
  parear: path.join(ROOT, 'scripts/parear_local.sh'),
  politicaEnvio: path.join(ROOT, 'scripts/politica_envio.sh'),
}
const FAKE_BIN = path.join(ROOT, 'test/fixtures/bin')
const PHONE = '5500000000000'
const LINK = 'SENHA-SINTETICA-do-link-0123456789abcdef'

const hasShellcheck = spawnSync('shellcheck', ['--version']).status === 0

describe('scripts: syntax and lint', () => {
  for (const file of Object.values(SCRIPT)) {
    it(`bash -n accepts ${path.basename(file)}`, () => {
      expect(spawnSync('bash', ['-n', file]).status).toBe(0)
    })
  }
  it.skipIf(!hasShellcheck)('shellcheck reports nothing on the three scripts', () => {
    const r = spawnSync('shellcheck', Object.values(SCRIPT), { encoding: 'utf8' })
    expect(r.stdout, r.stdout).toBe('')
    expect(r.status).toBe(0)
  })
})

describe('politica_envio.sh', () => {
  function run(envText = '', vars: Record<string, string> = {}, homeEnv = false) {
    const temp = fs.mkdtempSync(path.join(tmpDir(), 'politica-envio-'))
    const conf = path.join(temp, 'conf')
    const home = path.join(temp, 'home')
    fs.mkdirSync(conf)
    fs.mkdirSync(home)
    if (envText) fs.writeFileSync(path.join(conf, 'env'), envText)
    if (homeEnv) {
      const other = path.join(home, '.config/whatsapp-mcp')
      fs.mkdirSync(other, { recursive: true })
      fs.writeFileSync(path.join(other, 'env'), 'ALLOW_SEND=true\n')
    }
    const args = ['-i', 'PATH=/usr/bin:/bin', `HOME=${home}`, ...Object.entries(vars).map(([key, value]) => `${key}=${value}`), 'bash', '-c', `source '${SCRIPT.politicaEnvio}'; politica_envio "$1"`, '_', conf]
    const result = spawnSync('env', args, { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }

  it('uses safe defaults for a new install', () => {
    expect(run()).toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self\n')
  })

  it.each([
    ['keeps a numeric allowlist', 'ALLOW_SEND=true\nSEND_ALLOWLIST=self,5500000000001\n', 'ALLOW_SEND=true\nSEND_ALLOWLIST=self,5500000000001\n'],
    ['keeps wildcard allowlist', 'ALLOW_SEND=true\nSEND_ALLOWLIST=*\n', 'ALLOW_SEND=true\nSEND_ALLOWLIST=*\n'],
    ['keeps wildcard and synthetic group jid in order', 'NODE_ENV=production\nSEND_ALLOWLIST=*,120363000000000000@g.us\nALLOW_SEND=true\nALLOW_GROUP_ADMIN=false\n', 'ALLOW_SEND=true\nSEND_ALLOWLIST=*,120363000000000000@g.us\nALLOW_GROUP_ADMIN=false\n'],
    ['keeps quotes and spaces exactly', 'ALLOW_SEND="true"\nSEND_ALLOWLIST="self, 5500000000001"\n', 'ALLOW_SEND="true"\nSEND_ALLOWLIST="self, 5500000000001"\n'],
  ])('%s', (_name, saved, expected) => {
    expect(run(saved)).toBe(expected)
  })

  it('lets environment values override saved values', () => {
    expect(run('ALLOW_SEND=true\nSEND_ALLOWLIST=self,5500000000001\n', { ALLOW_SEND: 'false' }))
      .toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self,5500000000001\n')
  })

  it('keeps group admin when saved and omits it when absent', () => {
    expect(run('ALLOW_GROUP_ADMIN=true\n')).toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self\nALLOW_GROUP_ADMIN=true\n')
    expect(run()).toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self\n')
  })

  it('defaults a missing saved allowlist to self', () => {
    expect(run('ALLOW_SEND=true\n')).toBe('ALLOW_SEND=true\nSEND_ALLOWLIST=self\n')
  })

  it('does not read configuration under HOME', () => {
    expect(run('', {}, true)).toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self\n')
  })

  it('does not mention HOME or the home-directory character', () => {
    const source = fs.readFileSync(SCRIPT.politicaEnvio, 'utf8')
    expect(source).not.toContain('HOME')
    expect(source).not.toContain('~')
  })

  it('ignores process environment values when env -i has no policy variables', () => {
    const oldAllowSend = process.env.ALLOW_SEND
    const oldAllowlist = process.env.SEND_ALLOWLIST
    try {
      process.env.ALLOW_SEND = 'true'
      process.env.SEND_ALLOWLIST = '*'
      expect(run()).toBe('ALLOW_SEND=false\nSEND_ALLOWLIST=self\n')
    } finally {
      if (oldAllowSend === undefined) delete process.env.ALLOW_SEND
      else process.env.ALLOW_SEND = oldAllowSend
      if (oldAllowlist === undefined) delete process.env.SEND_ALLOWLIST
      else process.env.SEND_ALLOWLIST = oldAllowlist
    }
  })
})

type Pairing = { status: number | null; stdout: string; stderr: string; calls: string }

/** Runs parear_local.sh against the fake curl and systemctl. The number goes in on stdin, as at the keyboard. */
function pair(env: Record<string, string> = {}): Pairing {
  const root = tmpDir()
  const home = path.join(root, 'home')
  const rt = path.join(root, 'rt')
  const calls = path.join(root, 'calls')
  fs.mkdirSync(path.join(home, '.config/whatsapp-mcp'), { recursive: true })
  fs.writeFileSync(path.join(home, '.config/whatsapp-mcp/link-token'), `${LINK}\n`, { mode: 0o600 })
  fs.mkdirSync(rt, { mode: 0o700 })
  fs.mkdirSync(calls)
  const res = spawnSync('bash', [SCRIPT.parear], {
    input: `${PHONE}\n`,
    encoding: 'utf8',
    env: { PATH: `${FAKE_BIN}:${process.env.PATH ?? ''}`, HOME: home, XDG_RUNTIME_DIR: rt, CALLS_DIR: calls, ...env },
  })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls }
}

/** Every curl call the fake recorded: its argv and its environment. */
function recorded(calls: string) {
  const countFile = path.join(calls, 'count')
  const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1
    const argv = fs.readFileSync(path.join(calls, `${n}.argv`), 'utf8').split('\0').slice(0, -1)
    const env = fs.readFileSync(path.join(calls, `${n}.env`), 'utf8')
    return { n, argv, env }
  })
}

/** The two temporary files a call received: the curl config (-K) and the file that carries the number. */
function tempFiles(call: { argv: string[] }): string[] {
  const config = call.argv[call.argv.indexOf('-K') + 1]!
  const phoneArg = call.argv.find((a) => a.startsWith('phone@'))!
  return [config, phoneArg.slice('phone@'.length)]
}

describe('parear_local.sh with fake curl and systemctl', () => {
  it('prints only the code; the number and the password never reach argv or the curl environment', () => {
    const r = pair()
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('ABCD1234\n')
    expect(r.stderr).not.toContain(PHONE)
    expect(r.stderr).not.toContain(LINK)
    const calls = recorded(r.calls)
    expect(calls).toHaveLength(4) // healthz, GET /link, POST /link/open, POST /link/pair
    for (const c of calls) {
      const argv = c.argv.join('\n')
      expect(argv).not.toContain(PHONE)
      expect(argv).not.toContain(LINK)
      expect(c.env).not.toContain(PHONE)
      expect(c.env).not.toContain(LINK)
    }
    const pairCall = calls.find((c) => c.argv.some((a) => a.endsWith('/link/pair')))!
    // Positive control: the number did reach the server, through its file, and both files were 600.
    expect(fs.readFileSync(path.join(r.calls, `${pairCall.n}.phone`), 'utf8')).toBe(PHONE)
    expect(fs.readFileSync(path.join(r.calls, `${pairCall.n}.nmode`), 'utf8').trim()).toBe('600')
    expect(fs.readFileSync(path.join(r.calls, `${pairCall.n}.kmode`), 'utf8').trim()).toBe('600')
    for (const file of tempFiles(pairCall)) expect(fs.existsSync(file), file).toBe(false)
  })

  it('curl fails: exit 1, nothing on stdout, both temporary files removed, number kept out of the curl environment (r4081 C)', () => {
    const r = pair({ FAKE_PAIR_FAIL: '1' })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('parear_local: o pedido de código foi recusado')
    for (const text of [r.stdout, r.stderr]) {
      expect(text).not.toContain(PHONE)
      expect(text).not.toContain(LINK)
      expect(text).not.toContain('<') // no HTML from the failed response
    }
    const pairCall = recorded(r.calls).find((c) => c.argv.some((a) => a.endsWith('/link/pair')))!
    expect(pairCall.env).not.toContain(PHONE)
    for (const file of tempFiles(pairCall)) expect(fs.existsSync(file), file).toBe(false)
  })

  it('inactive service: exits 1 before reading the number or calling curl', () => {
    const r = pair({ FAKE_ACTIVE_RC: '3' })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('não está ativo')
    expect(recorded(r.calls)).toHaveLength(0)
  })
})

describe('proxy-tailnet.py: the listen address comes only from PROXY_BIND', () => {
  const PROXY = path.join(ROOT, 'scripts/proxy-tailnet.py')
  /** Refused cases exit before any socket opens. The timeout stops a wrong build from listening forever. */
  const run = (bind?: string) =>
    spawnSync('python3', [PROXY], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...(bind === undefined ? {} : { PROXY_BIND: bind }) }, timeout: 5000 })

  it('exits 2 with a message that names PROXY_BIND when it is not set', () => {
    const r = run()
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('PROXY_BIND')
  })

  it('exits 2 for the wildcard addresses 0.0.0.0 and :: (all interfaces)', () => {
    expect(run('0.0.0.0:1').status).toBe(2)
    expect(run('[::]:1').status).toBe(2)
  })
})
