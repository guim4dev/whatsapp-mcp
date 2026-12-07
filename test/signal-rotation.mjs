// Test preload (r3856 ALTA 3). Loaded with --import BEFORE dist/index.js, so it runs inside the real server
// process. After boot it rotates a SYNTHETIC libsignal session (open, close, prune) with the library Baileys
// uses, and writes synthetic key material through every output channel a dependency could use.
// The bytes below are synthetic test values, not keys of any real session.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const require = createRequire(path.join(ROOT, 'package.json'))
const done = process.env.ROTATION_DONE_FILE

export const KEY_BYTES = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex')

function entry(n) {
  const { SessionRecord } = require('libsignal')
  const e = SessionRecord.createEntry() // a real libsignal SessionEntry
  e.registrationId = 4242 + n
  e.currentRatchet = {
    ephemeralKeyPair: { pubKey: Buffer.concat([Buffer.from([5]), KEY_BYTES]), privKey: KEY_BYTES },
    lastRemoteEphemeralKey: KEY_BYTES,
    previousCounter: 0,
    rootKey: KEY_BYTES,
  }
  e.indexInfo = { baseKey: Buffer.concat([Buffer.from([n]), KEY_BYTES]), baseKeyType: 1, closed: -1, used: Date.now(), created: Date.now(), remoteIdentityKey: KEY_BYTES }
  return e
}

setTimeout(() => {
  const { SessionRecord } = require('libsignal')
  const record = new SessionRecord()
  const e = entry(1)
  record.setSession(e)
  record.closeSession(e) // console.info("Closing session:", session)
  record.closeSession(e) // console.warn("Session already closed", session)
  record.openSession(e) // console.info("Opening session:", session)
  record.openSession(e) // console.warn("Session already open")
  for (let i = 2; i < 45; i++) {
    const x = entry(i)
    x.indexInfo.closed = i
    record.setSession(x)
  }
  record.removeOldSessions() // console.info("Removing old closed session:", oldestSession)
  const hex = KEY_BYTES.toString('hex')
  const b64 = KEY_BYTES.toString('base64')
  console.log('rootKey', hex, e)
  console.error('privKey', b64)
  console.debug(e)
  console.trace('SessionEntry', hex)
  console.dir(e)
  console.table([{ privKey: b64 }])
  process.stdout.write(`stdout rootKey ${hex}\n`)
  process.stderr.write(`stderr privKey ${b64}\n`)
  process.emitWarning(`warning privKey ${b64}`)
  if (done) fs.writeFileSync(done, 'ok')
}, 1500).unref()
