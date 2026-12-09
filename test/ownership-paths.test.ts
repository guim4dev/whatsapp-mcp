import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * r3856 ALTA 2: one factory creates sockets and touches the auth state, and it requires the volume lease.
 * This census lists every place in src/ that creates a socket, loads/saves/wipes the auth state, connects,
 * asks for a pairing code or sends. A NEW path (or a moved one) changes the census and fails this test:
 * whoever adds it must route it through the guarded methods and update the list on purpose.
 */
const SRC = path.resolve(__dirname, '../src')

const SINKS: Record<string, RegExp> = {
  makeWASocket: /\bmakeWASocket\(/,
  useMultiFileAuthState: /\buseMultiFileAuthState\(/,
  loadAuth: /\bdeps\.loadAuth\(/,
  createSocket: /\bdeps\.createSocket\(/,
  credsWriter: /atomicWrite\(file, snapshot\)/,
  authPointer: /atomicWrite\(path\.join\(this\.deps\.authDir, 'CURRENT'\)/,
  rmSync: /\brmSync\(|\bunlinkSync\(|\brmdirSync\(/,
  connect: /\bthis\.connect\(\)/,
  openSocket: /\bthis\.openSocket\(/,
  sockPairing: /\bsock\.requestPairingCode\(/,
  sockSend: /\bsock\.sendMessage\(/,
}

/** file :: enclosing method :: sink. index.ts lines sit inside the ConnectionDeps object (the factory's inputs). */
const EXPECTED = [
  'index.ts :: <top> :: makeWASocket',
  'index.ts :: <top> :: useMultiFileAuthState',
  // send_message and send_image both send through writeGuarded (tools-common.ts): one site, inside guard.run
  'mcp/tools-common.ts :: <top> :: sockSend',
  'wa/connection.ts :: doConnect :: openSocket',
  'wa/connection.ts :: ensureEpochDir :: authPointer',
  'wa/connection.ts :: doConnect :: credsWriter',
  'wa/connection.ts :: wipeAuth :: authPointer',
  'wa/connection.ts :: collectOldEpochs :: rmSync',
  'wa/connection.ts :: removeLegacyAuthFiles :: rmSync',
  'wa/connection.ts :: openLinkWindow :: connect',
  'wa/connection.ts :: openSocket :: createSocket',
  'wa/connection.ts :: openSocket :: loadAuth',
  'wa/connection.ts :: requestPairingCode :: sockPairing',
  'wa/connection.ts :: schedule :: connect',
  'wa/connection.ts :: start :: connect',
].sort()

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []))
}

const METHOD = /^ {2}(?:(?:private|public|protected|static|async|get)\s+)*([A-Za-z_]\w*)\s*\(.*\)(?:\s*:.*)?\s*\{\s*$/

function census(): string[] {
  const out: string[] = []
  for (const f of files(SRC)) {
    const rel = path.relative(SRC, f).split(path.sep).join('/')
    let method = '<top>'
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = METHOD.exec(line)
      if (m) method = m[1]!
      if (/^\S/.test(line) && !line.startsWith('}')) method = '<top>'
      if (/^\s*(\/\/|\*|\/\*)/.test(line) || /^import /.test(line)) continue
      for (const [name, re] of Object.entries(SINKS)) if (re.test(line)) out.push(`${rel} :: ${method} :: ${name}`)
    }
  }
  return out.sort()
}

function body(file: string, name: string): string {
  const lines = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n')
  const start = lines.findIndex((l) => METHOD.exec(l)?.[1] === name)
  expect(start, name).toBeGreaterThanOrEqual(0)
  const end = lines.findIndex((l, i) => i > start && /^ {2}\}\s*$/.test(l))
  return lines.slice(start, end + 1).join('\n')
}

describe('volume ownership census (r3856 ALTA 2)', () => {
  it('every socket / auth / pairing / send path is one of the known, guarded ones', () => {
    expect(census()).toEqual(EXPECTED)
  })

  it('the socket factory checks the lease before loading the auth state and again after each await', () => {
    const b = body('wa/connection.ts', 'openSocket')
    const guard = b.indexOf('if (!this.deps.ownsVolume()) throw new NotOwnerError()')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(b.indexOf('deps.loadAuth('))
    expect(b).toMatch(/const current = \(\) => [^\n]*this\.deps\.ownsVolume\(\)/)
    expect(b.match(/if \(!current\(\)\)/g)).toHaveLength(2)
  })

  it('the socket gets the auth state ONLY through guardAuth (key reads/writes need the lease and the generation)', () => {
    const b = body('wa/connection.ts', 'openSocket')
    expect(b).toMatch(/this\.deps\.createSocket\(guardAuth\(auth, current,/)
    expect(b).not.toMatch(/createSocket\(auth\.state\)/)
    const src = fs.readFileSync(path.join(SRC, 'wa/connection.ts'), 'utf8')
    const g = src.slice(src.indexOf('export function guardAuth'), src.indexOf('export const LINK_WINDOW_MS'))
    for (const op of ['get', 'set', 'clear']) expect(g, op).toMatch(new RegExp(`${op}[^\\n]*=> \\{\\s*check\\(\\)`))
    // index.ts wraps the guarded keys in Baileys' cache; it never passes the raw adapter
    expect(fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')).toContain('makeCacheableSignalKeyStore(auth.keys, waLog)')
  })

  it('entry points refuse without the lease before any state change', () => {
    for (const m of ['start', 'openLinkWindow', 'requestPairingCode', 'wipeAuth']) {
      const b = body('wa/connection.ts', m)
      const firstStatement = b.split('\n').slice(1).find((l) => l.trim() && !l.trim().startsWith('//'))!
      expect(/ownsVolume\(\)/.test(firstStatement) || (m === 'start' && /this\.stopped = false/.test(firstStatement)), `${m}: ${firstStatement}`).toBe(true)
      expect(b, m).toContain('this.deps.ownsVolume()')
    }
  })

  it('creds are saved only while this instance owns the volume', () => {
    const b = body('wa/connection.ts', 'doConnect')
    const writer = b.slice(b.indexOf('writeTask = writes.then'), b.indexOf("sock.ev.on('connection.update'"))
    const ownershipGuard = writer.indexOf('if (!this.deps.ownsVolume()) return')
    const credsWrite = writer.indexOf('atomicWrite(file, snapshot)')
    expect(ownershipGuard).toBeGreaterThanOrEqual(0)
    expect(ownershipGuard).toBeLessThan(credsWrite)
    expect(writer).toMatch(/if \(pending !== authorizedSave \|\| !pending \|\| pending\.revoked \|\| pending\.failed \|\| this\.authorizedGen !== gen\) return/)
    expect(writer).toMatch(/else \{\s*if \(!live\(\) \|\| !this\.linkWindowOpen\) return/)
  })

  it('a send runs only inside SendGuard.run, which re-checks the lease', () => {
    const tools = fs.readFileSync(path.join(SRC, 'mcp/tools-common.ts'), 'utf8')
    const i = tools.indexOf('sock.sendMessage(')
    expect(tools.slice(Math.max(0, i - 600), i)).toContain('guard.run(')
    const send = fs.readFileSync(path.join(SRC, 'wa/send.ts'), 'utf8')
    expect(send.match(/isOwner\(\)/g)!.length).toBeGreaterThanOrEqual(2) // before admission and after the delay
  })

  it('index.ts wires ONE ownership function into both the connection and the send guard', () => {
    const idx = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    expect(idx).toMatch(/const owns = \(\) => ownsVolume && store\.holdsLease\(/)
    expect(idx).toContain('isOwner: owns,')
    expect(idx).toContain('ownsVolume: owns,')
  })
})
