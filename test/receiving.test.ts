import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { Ingestor, STUB_CIPHERTEXT } from '../src/wa/ingest.js'
import { ALICE_PN, BOB_PN, GROUP, memStore, msg } from './fakes.js'

// Synthetic clock, far from any real event date.
const T0 = 1_700_000_000_000
const MIN = 60_000

function harness() {
  const store = memStore()
  let clock = T0
  const ing = new Ingestor(store, undefined, () => clock)
  const ev = new EventEmitter()
  ing.bind(ev)
  const upsert = (messages: unknown[], type: 'notify' | 'append' = 'notify') => ev.emit('messages.upsert', { messages, type })
  const stub = (key: Record<string, unknown>) => ({
    key: { fromMe: false, ...key },
    messageStubType: STUB_CIPHERTEXT,
    messageTimestamp: 1,
  })
  return { store, ing, ev, upsert, stub, tick: (ms: number) => { clock += ms } }
}

describe('receiving counters (rev 2)', () => {
  it('after start: lastInboundMs is null and sinceMs is set', () => {
    const h = harness()
    expect(h.ing.receiving).toEqual({ sinceMs: T0, lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null })
  })

  it('third-party upsert with content in notify counts at arrival clock time, not messageTimestamp', () => {
    const h = harness()
    h.tick(2 * MIN)
    h.upsert([msg(ALICE_PN, 'N1', 'oi', 5)], 'notify')
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 2 * MIN)
    expect(h.ing.receiving.undecryptedPending).toBe(0)
    expect(h.store.getMessages({ chatJids: [ALICE_PN], limit: 5 }).map((m) => m.id)).toEqual(['N1'])
  })

  it('third-party upsert with content in append (offline queue) counts', () => {
    const h = harness()
    h.tick(1000)
    h.upsert([msg(BOB_PN, 'A1', 'fila', 7)], 'append')
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 1000)
    expect(h.store.getMessages({ chatJids: [BOB_PN], limit: 5 }).map((m) => m.id)).toEqual(['A1'])
  })

  it('status@broadcast upsert with content counts and stores no message', () => {
    const h = harness()
    h.tick(3000)
    h.upsert([
      {
        key: { remoteJid: 'status@broadcast', id: 'S1', fromMe: false },
        message: { extendedTextMessage: { text: 'status sintetico' } },
        messageTimestamp: 1,
      },
    ])
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 3000)
    expect(h.ing.receiving.undecryptedPending).toBe(0)
    expect(h.store.counts().messages).toBe(0)
  })

  it('reaction in messages.upsert counts and stores no message', () => {
    const h = harness()
    h.tick(5000)
    h.upsert([
      {
        key: { remoteJid: ALICE_PN, id: 'R1', fromMe: false },
        message: { reactionMessage: { key: { remoteJid: ALICE_PN, id: 'M0', fromMe: false }, text: '👍' } },
        messageTimestamp: 1,
      },
    ])
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 5000)
    expect(h.store.counts().messages).toBe(0)
  })

  it('protocol message in messages.upsert counts', () => {
    const h = harness()
    h.tick(6000)
    h.upsert([
      {
        key: { remoteJid: ALICE_PN, id: 'P1', fromMe: false },
        message: { protocolMessage: { type: 0, key: { id: 'M0' } } },
        messageTimestamp: 1,
      },
    ])
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 6000)
  })

  it('fromMe notify (owner phone) counts', () => {
    const h = harness()
    h.tick(7000)
    h.upsert([msg(ALICE_PN, 'ME1', 'meu', 1, { fromMe: true })], 'notify')
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 7000)
  })

  it('fromMe append (possible echo of our own send) does not count', () => {
    const h = harness()
    h.tick(8000)
    h.upsert([msg(ALICE_PN, 'ME2', 'eco', 1, { fromMe: true })], 'append')
    expect(h.ing.receiving.lastInboundMs).toBeNull()
    expect(h.ing.receiving.undecryptedPending).toBe(0)
  })

  it('messages.reaction event from a third party counts at arrival clock time, not senderTimestampMs', () => {
    const h = harness()
    h.tick(9000)
    h.ev.emit('messages.reaction', [
      {
        key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN },
        reaction: { text: '❤️', key: { remoteJid: GROUP, id: 'RG1', fromMe: false, participant: ALICE_PN }, senderTimestampMs: 1 },
      },
    ])
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 9000)
  })

  it('messages.reaction event of our own reaction does not count', () => {
    const h = harness()
    h.tick(9000)
    h.ev.emit('messages.reaction', [
      {
        key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: ALICE_PN },
        reaction: { text: '👍', key: { remoteJid: GROUP, id: 'RG2', fromMe: true, participant: null }, senderTimestampMs: 1 },
      },
    ])
    expect(h.ing.receiving.lastInboundMs).toBeNull()
  })

  it('messaging-history.set does not count', () => {
    const h = harness()
    h.ev.emit('messaging-history.set', { messages: [msg(ALICE_PN, 'H1', 'historico', 1)] })
    expect(h.ing.receiving).toMatchObject({ sinceMs: T0, lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null })
  })

  it('other events do not count', () => {
    const h = harness()
    h.ev.emit('messages.update', [{ key: { remoteJid: ALICE_PN, id: 'X1' }, update: { messageStubType: STUB_CIPHERTEXT } }])
    h.ev.emit('messages.delete', { keys: [{ remoteJid: ALICE_PN, id: 'X1' }] })
    h.ev.emit('chats.upsert', [{ id: ALICE_PN }])
    h.ev.emit('contacts.upsert', [{ id: ALICE_PN }])
    expect(h.ing.receiving).toMatchObject({ lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null })
  })

  it('CIPHERTEXT stub (type 2, no content) does not count as inbound and enters pending', () => {
    const h = harness()
    h.tick(10_000)
    h.upsert([h.stub({ remoteJid: ALICE_PN, id: 'E1' })])
    expect(h.ing.receiving).toMatchObject({ lastInboundMs: null, undecryptedPending: 1, lastUndecryptedMs: T0 + 10_000 })
    expect(h.store.counts().messages).toBe(0)
  })

  it('a repeated stub with normalized chat counts once in pending', () => {
    const h = harness()
    h.upsert([h.stub({ remoteJid: ALICE_PN, id: 'E1' })])
    h.tick(1000)
    h.upsert([h.stub({ remoteJid: ALICE_PN.replace('@s.whatsapp.net', ':4@s.whatsapp.net'), id: 'E1' })])
    expect(h.ing.receiving.undecryptedPending).toBe(1)
    expect(h.ing.receiving.lastInboundMs).toBeNull()
  })

  it('a stub does not move last_inbound_at', () => {
    const h = harness()
    h.tick(2000)
    h.upsert([msg(ALICE_PN, 'N1', 'oi', 1)])
    const inbound = h.ing.receiving.lastInboundMs
    expect(inbound).toBe(T0 + 2000)
    h.tick(MIN)
    h.upsert([h.stub({ remoteJid: ALICE_PN, id: 'E1' })])
    expect(h.ing.receiving.lastInboundMs).toBe(inbound)
    expect(h.ing.receiving.undecryptedPending).toBe(1)
    expect(h.ing.receiving.lastUndecryptedMs).toBe(T0 + 2000 + MIN)
  })

  it('status@broadcast stub never enters pending and does not count', () => {
    const h = harness()
    h.tick(4000)
    h.upsert([h.stub({ remoteJid: 'status@broadcast', id: 'SS1' })])
    expect(h.ing.receiving).toMatchObject({ lastInboundMs: null, undecryptedPending: 0, lastUndecryptedMs: null })
    expect(h.store.counts().messages).toBe(0)
  })

  it('a retry with text content clears pending and stores the message later', () => {
    const h = harness()
    h.tick(1000)
    h.upsert([h.stub({ remoteJid: ALICE_PN, id: 'E1' })])
    h.tick(MIN)
    h.upsert([msg(ALICE_PN, 'E1', 'recuperada', 1)], 'notify')
    expect(h.ing.receiving.undecryptedPending).toBe(0)
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 1000 + MIN)
    const stored = h.store.getMessages({ chatJids: [ALICE_PN], limit: 5 })
    expect(stored.map((m) => m.id)).toEqual(['E1'])
    expect(stored[0]?.text).toBe('recuperada')
  })

  it('content that is a reaction clears pending without storing a message', () => {
    const h = harness()
    h.tick(1000)
    h.upsert([h.stub({ remoteJid: ALICE_PN, id: 'E2' })])
    h.tick(2000)
    h.upsert([
      {
        key: { remoteJid: ALICE_PN, id: 'E2', fromMe: false },
        message: { reactionMessage: { key: { remoteJid: ALICE_PN, id: 'M0', fromMe: false }, text: '👍' } },
        messageTimestamp: 1,
      },
    ])
    expect(h.ing.receiving.undecryptedPending).toBe(0)
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 3000)
    expect(h.store.counts().messages).toBe(0)
  })

  it('pending is capped at 1000, evicting the oldest', () => {
    const h = harness()
    h.upsert(Array.from({ length: 1001 }, (_, i) => h.stub({ remoteJid: ALICE_PN, id: `K${i}` })))
    expect(h.ing.receiving.undecryptedPending).toBe(1000)
    h.upsert([msg(ALICE_PN, 'K0', 'conteudo', 1)])
    expect(h.ing.receiving.undecryptedPending).toBe(1000) // K0 was the oldest and left
    h.upsert([msg(ALICE_PN, 'K1', 'conteudo', 1)])
    expect(h.ing.receiving.undecryptedPending).toBe(999)
  })

  it('a malformed entry does not stop the counting and storage of the others', () => {
    const h = harness()
    h.tick(4000)
    h.upsert([
      null,
      undefined,
      7,
      {},
      { key: null, message: { conversation: 'sem chave' } },
      { key: { remoteJid: ALICE_PN }, message: { conversation: 'sem id' } },
      { key: { remoteJid: 123, id: 'BAD', fromMe: false }, message: { conversation: 'jid invalido' } },
      msg(ALICE_PN, 'OK1', 'boa', 1),
    ])
    expect(h.ing.receiving.lastInboundMs).toBe(T0 + 4000)
    expect(h.store.getMessages({ chatJids: [ALICE_PN], limit: 5 }).map((m) => m.id)).toEqual(['OK1'])
  })
})
