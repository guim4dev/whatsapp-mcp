// Test preload (r3856 ALTA 3). Loaded with --import BEFORE dist/index.js, so it runs inside the real server
// process. After boot it rotates a SYNTHETIC libsignal 7 session (open, exchange, close, reopen, sender key)
// with the library Baileys 7.2.4 uses, and writes synthetic key material through every output channel a
// dependency could use. The bytes below are synthetic test values, not keys of any real session.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const require = createRequire(path.join(ROOT, 'package.json'))
const done = process.env.ROTATION_DONE_FILE

export const KEY_BYTES = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex')

/** In-memory libsignal 7 store for one synthetic party. */
function makeStore(identity) {
  const sessions = new Map()
  const identities = new Map()
  const preKeys = new Map()
  const signedPreKeys = new Map()
  const senderKeys = new Map()
  return {
    preKeys,
    signedPreKeys,
    getLocalIdentity: () => identity,
    loadSession: (id) => sessions.get(id) ?? null,
    loadIdentity: (id) => identities.get(id) ?? null,
    loadPreKey: (id) => preKeys.get(id) ?? null,
    loadSignedPreKey: (id) => signedPreKeys.get(id) ?? null,
    loadSenderKey: (id) => senderKeys.get(id) ?? null,
    commit(writes) {
      for (const [id, session] of Object.entries(writes.sessions ?? {})) {
        if (session === null) sessions.delete(id)
        else sessions.set(id, session)
      }
      Object.assign(identities, writes.identities ?? {})
      for (const id of Object.keys(writes.preKeys ?? {})) preKeys.delete(Number(id))
      for (const [id, key] of Object.entries(writes.senderKeys ?? {})) senderKeys.set(id, key)
    },
  }
}

async function rotate() {
  const {
    createAddress,
    decrypt,
    deleteSession,
    encrypt,
    generateIdentityKeyPair,
    generatePreKey,
    generateRegistrationId,
    generateSignedPreKey,
    groupDecrypt,
    groupEncrypt,
    hasSession,
    processPreKeyBundle,
    processSenderKeyDistribution,
  } = require('libsignal')
  const aliceIdentity = { identityKeyPair: generateIdentityKeyPair(), registrationId: generateRegistrationId() }
  const bobIdentity = { identityKeyPair: generateIdentityKeyPair(), registrationId: generateRegistrationId() }
  const alice = makeStore(aliceIdentity)
  const bob = makeStore(bobIdentity)
  const aliceAddr = createAddress('alice-synthetic', 1)
  const bobAddr = createAddress('bob-synthetic', 1)
  const text = (s) => new TextEncoder().encode(s)

  const preKey = generatePreKey(7)
  const signed = generateSignedPreKey(bobIdentity.identityKeyPair, 9)
  bob.preKeys.set(preKey.keyId, preKey.keyPair)
  bob.signedPreKeys.set(signed.keyId, { keyPair: signed.keyPair, signature: signed.signature })
  const bundle = {
    registrationId: bobIdentity.registrationId,
    identityKey: bobIdentity.identityKeyPair.public,
    signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.public, signature: signed.signature },
    preKey: { keyId: preKey.keyId, publicKey: preKey.keyPair.public },
  }

  await processPreKeyBundle(alice, bobAddr, bundle)
  for (let i = 0; i < 3; i++) {
    const forward = await encrypt(alice, bobAddr, text(`synthetic a->b ${i}`))
    await decrypt(bob, aliceAddr, forward)
    const back = await encrypt(bob, aliceAddr, text(`synthetic b->a ${i}`))
    await decrypt(alice, bobAddr, back)
  }
  if (!(await hasSession(alice, bobAddr))) throw new Error('synthetic session did not open')

  await deleteSession(alice, bobAddr)
  if (await hasSession(alice, bobAddr)) throw new Error('synthetic session did not close')

  const preKey2 = generatePreKey(8)
  const signed2 = generateSignedPreKey(bobIdentity.identityKeyPair, 10)
  bob.preKeys.set(preKey2.keyId, preKey2.keyPair)
  bob.signedPreKeys.set(signed2.keyId, { keyPair: signed2.keyPair, signature: signed2.signature })
  await processPreKeyBundle(alice, bobAddr, {
    ...bundle,
    signedPreKey: { keyId: signed2.keyId, publicKey: signed2.keyPair.public, signature: signed2.signature },
    preKey: { keyId: preKey2.keyId, publicKey: preKey2.keyPair.public },
  })
  await decrypt(bob, aliceAddr, await encrypt(alice, bobAddr, text('synthetic reopen')))

  const group = '120363000000000001@g.us'
  const groupMessage = await groupEncrypt(alice, group, aliceAddr, text('synthetic group'))
  await processSenderKeyDistribution(bob, group, aliceAddr, groupMessage.senderKeyDistributionMessage)
  const clear = await groupDecrypt(bob, group, aliceAddr, groupMessage.ciphertext)
  if (new TextDecoder().decode(clear) !== 'synthetic group') throw new Error('synthetic group decrypt failed')
}

setTimeout(async () => {
  try {
    await rotate()
    const hex = KEY_BYTES.toString('hex')
    const b64 = KEY_BYTES.toString('base64')
    const syntheticRecord = {
      rootKey: KEY_BYTES,
      privKey: b64,
      currentRatchet: { ephemeralKeyPair: { privKey: b64 }, rootKey: KEY_BYTES },
      indexInfo: { baseKey: KEY_BYTES, registrationId: 4242 },
      _chains: { synthetic: b64 },
    }
    // Every channel a dependency could write to carries synthetic key material here; the guard counts each.
    console.log('rootKey', hex, syntheticRecord)
    console.info('SessionEntry', hex)
    console.warn('privKey', b64)
    console.error('privKey', b64)
    console.debug(syntheticRecord)
    console.trace('SessionEntry', hex)
    console.dir(syntheticRecord)
    console.table([{ privKey: b64, rootKey: hex }])
    process.stdout.write(`stdout rootKey ${hex}\n`)
    process.stderr.write(`stderr privKey ${b64}\n`)
    process.emitWarning(`warning privKey ${b64}`)
    if (done) fs.writeFileSync(done, 'ok')
  } catch {
    /* leave the done file unwritten so the test fails instead of leaking an error with key material */
  }
}, 1500).unref()
