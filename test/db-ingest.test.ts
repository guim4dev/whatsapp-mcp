import { describe, expect, it } from 'vitest'
import { ftsQuery } from '../src/db.js'
import { Ingestor, extractContent, normalizeJid } from '../src/wa/ingest.js'
import { ALICE_LID, ALICE_PN, BOB_PN, GROUP, OWNER_PN, memStore, msg } from './fakes.js'

describe('store + FTS', () => {
  it('stores messages and finds them with accent-insensitive full-text search', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'A1', 'Reunião amanhã às 10h', 1_700_000_000), msg(ALICE_PN, 'A2', 'ok combinado', 1_700_000_100, { fromMe: true })])
    const r = s.searchMessages({ query: 'reuniao', limit: 10 })
    expect(r.map((m) => m.id)).toEqual(['A1'])
    expect(s.counts().messages).toBe(2)
  })

  it('edits update the FTS index and deletions remove text from results', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'A1', 'texto original', 1_700_000_000)])
    ing.onMessageUpdates([{ key: { remoteJid: ALICE_PN, id: 'A1' }, update: { message: { editedMessage: { message: { conversation: 'texto corrigido' } } }, messageTimestamp: 1_700_000_050 } }])
    expect(s.searchMessages({ query: 'original', limit: 5 })).toHaveLength(0)
    const edited = s.searchMessages({ query: 'corrigido', limit: 5 })
    expect(edited[0]?.edited_ts).toBe(1_700_000_050)
    // revoke via protocol message in upsert
    ing.onMessages([{ key: { remoteJid: ALICE_PN, id: 'P1' }, message: { protocolMessage: { type: 0, key: { id: 'A1' } } }, messageTimestamp: 1_700_000_060 }])
    expect(s.searchMessages({ query: 'corrigido', limit: 5 })).toHaveLength(0)
    const all = s.getMessages({ chatJids: [ALICE_PN], limit: 10 })
    expect(all[0]?.deleted).toBe(1)
    expect(all[0]?.text).toBeNull()
  })

  it('a re-delivered message does not resurrect deleted or edited text', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'A1', 'v1', 1_700_000_000)])
    ing.onMessageUpdates([{ key: { remoteJid: ALICE_PN, id: 'A1' }, update: { message: null, messageStubType: 1 } as any }])
    ing.onMessages([msg(ALICE_PN, 'A1', 'v1', 1_700_000_000)])
    expect(s.getMessages({ chatJids: [ALICE_PN], limit: 1 })[0]?.deleted).toBe(1)
    expect(s.searchMessages({ query: 'v1', limit: 1 })).toHaveLength(0)
  })

  it('search supports chat and period filters and never treats input as FTS syntax', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'A1', 'boleto vence hoje', 100), msg(BOB_PN, 'B1', 'boleto pago', 200), msg(BOB_PN, 'B2', 'boleto novo', 300)])
    expect(s.searchMessages({ query: 'boleto', chatJids: [BOB_PN], limit: 10 }).map((m) => m.id)).toEqual(['B2', 'B1'])
    expect(s.searchMessages({ query: 'boleto', since: 150, until: 250, limit: 10 }).map((m) => m.id)).toEqual(['B1'])
    expect(() => s.searchMessages({ query: 'boleto" OR NEAR(x', limit: 5 })).not.toThrow()
    expect(ftsQuery('a "b"')).toBe('"a" """b"""')
  })

  it('history sync stores chats, contacts, LID mappings and messages; LID chats join their PN alias', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onHistorySet({
      chats: [{ id: ALICE_LID, unreadCount: 2, conversationTimestamp: 500 }],
      contacts: [{ id: ALICE_PN, lid: ALICE_LID, name: 'Alice Sintética' }],
      lidPnMappings: [{ lid: ALICE_LID, pn: ALICE_PN }],
      messages: [msg(ALICE_LID, 'L1', 'mensagem pelo lid', 500), msg(ALICE_PN, 'P1', 'mensagem pelo pn', 400)],
    })
    expect(new Set(s.aliases(ALICE_PN))).toEqual(new Set([ALICE_PN, ALICE_LID]))
    const msgs = s.getMessages({ chatJids: s.aliases(ALICE_PN), limit: 10 })
    expect(msgs.map((m) => m.id)).toEqual(['P1', 'L1'])
    const chats = s.listChats({ query: 'alice', limit: 10 })
    expect(chats[0]?.name).toBe('Alice Sintética')
    expect(chats[0]?.unread).toBe(2)
  })

  it('pagination: before returns older messages in chronological order', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages(Array.from({ length: 10 }, (_, i) => msg(ALICE_PN, `M${i}`, `n${i}`, 1000 + i)))
    const page1 = s.getMessages({ chatJids: [ALICE_PN], limit: 3 })
    expect(page1.map((m) => m.id)).toEqual(['M7', 'M8', 'M9'])
    const page2 = s.getMessages({ chatJids: [ALICE_PN], limit: 3, before: page1[0]!.ts })
    expect(page2.map((m) => m.id)).toEqual(['M4', 'M5', 'M6'])
    const fwd = s.getMessages({ chatJids: [ALICE_PN], limit: 2, after: 1004 })
    expect(fwd.map((m) => m.id)).toEqual(['M5', 'M6'])
  })

  it('group messages keep the participant as sender; groups are stored with participants', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(GROUP, 'G1', 'oi grupo', 10, { participant: ALICE_PN, pushName: 'Alice' })])
    ing.onGroups([{ id: GROUP, subject: 'Grupo Teste', participants: [{ id: OWNER_PN, admin: 'admin' }, { id: ALICE_PN }] }])
    expect(s.getMessages({ chatJids: [GROUP], limit: 1 })[0]?.sender).toBe(ALICE_PN)
    expect(s.listGroups(undefined, 10)[0]?.size).toBe(2)
    expect(s.listChats({ kind: 'group', limit: 5 })[0]?.name).toBe('Grupo Teste')
  })

  it('retention prunes old messages', () => {
    const s = memStore()
    new Ingestor(s).onMessages([msg(ALICE_PN, 'old', 'velha', 100), msg(ALICE_PN, 'new', 'nova', 1000)])
    expect(s.pruneOlderThan(500)).toBe(1)
    expect(s.counts().messages).toBe(1)
  })
})

describe('content extraction', () => {
  it('media keeps only metadata plus caption', () => {
    const ex = extractContent({ imageMessage: { mimetype: 'image/jpeg', fileLength: 1234, caption: 'foto', url: 'https://x', mediaKey: new Uint8Array(32) } })
    expect(ex).toEqual({ type: 'image', text: 'foto', media: { mimetype: 'image/jpeg', size: 1234 } })
  })
  it('unwraps ephemeral and skips reactions/protocol', () => {
    expect(extractContent({ ephemeralMessage: { message: { extendedTextMessage: { text: 'efemera' } } } })?.text).toBe('efemera')
    expect(extractContent({ reactionMessage: { text: '👍' } })).toBeNull()
    expect(extractContent({ protocolMessage: { type: 0 } })).toBeNull()
  })
  it('normalizes device suffixes', () => {
    expect(normalizeJid('5500000000001:12@s.whatsapp.net')).toBe(OWNER_PN)
  })
})
