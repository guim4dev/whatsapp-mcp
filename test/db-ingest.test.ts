import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Store, ftsQuery } from '../src/db.js'
import { Ingestor, extractContent, normalizeJid } from '../src/wa/ingest.js'
import { ALICE_LID, ALICE_PN, BOB_PN, GROUP, OWNER_PN, memStore, msg, tmpDir } from './fakes.js'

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
    expect(ex).toEqual({
      type: 'image',
      text: 'foto',
      media: { mimetype: 'image/jpeg', size: 1234 },
      raw: { kind: 'imageMessage', url: 'https://x', mediaKey: new Uint8Array(32), fileLength: 1234, mimetype: 'image/jpeg' },
    })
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

const T = 1_700_000_000

describe('messages schema migration', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  /** A database file written before media_raw and quoted_id existed. */
  function oldDatabase(): string {
    const dir = tmpDir()
    dirs.push(dir)
    const file = path.join(dir, 'store.db')
    const db = new DatabaseSync(file)
    db.exec(`
      CREATE TABLE messages (
        chat_jid TEXT NOT NULL, id TEXT NOT NULL, from_me INTEGER NOT NULL DEFAULT 0,
        sender TEXT, sender_name TEXT, ts INTEGER NOT NULL, type TEXT NOT NULL, text TEXT,
        media_json TEXT, edited_ts INTEGER, deleted INTEGER NOT NULL DEFAULT 0,
        UNIQUE (chat_jid, id)
      );
      INSERT INTO messages(chat_jid, id, ts, type, text) VALUES ('${ALICE_PN}', 'OLD1', 100, 'text', 'mensagem antiga');
    `)
    db.close()
    return file
  }

  const columns = (s: Store): string[] => (s.db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name)

  it('adds media_raw and quoted_id to an old database and keeps its rows', () => {
    const s = new Store(oldDatabase())
    expect(columns(s)).toEqual(expect.arrayContaining(['media_raw', 'quoted_id']))
    expect(s.getMessage([ALICE_PN], 'OLD1')).toMatchObject({ text: 'mensagem antiga', quoted_id: null })
    s.close()
  })

  it('opening an old database twice does not fail and adds each column once', () => {
    const file = oldDatabase()
    new Store(file).close()
    const again = new Store(file)
    expect(columns(again).filter((c) => c === 'media_raw')).toHaveLength(1)
    expect(columns(again).filter((c) => c === 'quoted_id')).toHaveLength(1)
    again.close()
  })
})

describe('media raw and quoted id', () => {
  it('extractContent keeps the download fields and the kind, never the thumbnail', () => {
    const ex = extractContent({
      imageMessage: {
        url: 'https://example.invalid/media',
        directPath: '/synthetic/path',
        mediaKey: new Uint8Array([1, 2, 3, 4]),
        fileSha256: new Uint8Array([5]),
        fileEncSha256: new Uint8Array([6]),
        fileLength: 1234,
        mimetype: 'image/jpeg',
        mediaKeyTimestamp: T,
        jpegThumbnail: new Uint8Array([9, 9, 9]),
        contextInfo: { stanzaId: 'Q1' },
        caption: 'foto',
      },
    })
    expect(ex?.raw).toEqual({
      kind: 'imageMessage',
      url: 'https://example.invalid/media',
      directPath: '/synthetic/path',
      mediaKey: new Uint8Array([1, 2, 3, 4]),
      fileSha256: new Uint8Array([5]),
      fileEncSha256: new Uint8Array([6]),
      fileLength: 1234,
      mimetype: 'image/jpeg',
      mediaKeyTimestamp: T,
    })
  })

  it('stores uint64 fields as numbers even when they arrive as protobuf Long objects', () => {
    const long = (n: number) => ({ low: n, high: 0, unsigned: true, toNumber: () => n })
    const ex = extractContent({
      imageMessage: { url: 'https://example.invalid/m', mediaKey: new Uint8Array([1]), fileLength: long(1234), mediaKeyTimestamp: long(T) },
    })
    expect(ex?.raw).toMatchObject({ fileLength: 1234, mediaKeyTimestamp: T })
  })

  it('text messages have no raw', () => {
    expect(extractContent({ extendedTextMessage: { text: 'oi' } })).not.toHaveProperty('raw')
  })

  it('stores the raw without the thumbnail and reads back a Buffer with the same bytes', () => {
    const s = memStore()
    const mediaKey = Uint8Array.from({ length: 32 }, (_, i) => i)
    new Ingestor(s).onMessages([
      {
        key: { remoteJid: ALICE_PN, id: 'I1', fromMe: false },
        message: { imageMessage: { url: 'https://example.invalid/m', directPath: '/d', mediaKey, jpegThumbnail: new Uint8Array(200).fill(7), mimetype: 'image/jpeg', fileLength: 9 } },
        messageTimestamp: T,
      },
    ])
    const got = s.getMediaRaw([ALICE_PN], 'I1')
    expect(got?.kind).toBe('imageMessage')
    expect(Buffer.isBuffer(got?.fields.mediaKey)).toBe(true)
    expect(Buffer.from(got!.fields.mediaKey).equals(Buffer.from(mediaKey))).toBe(true)
    expect(got?.fields).not.toHaveProperty('jpegThumbnail')
    const stored = s.db.prepare("SELECT media_raw FROM messages WHERE id = 'I1'").get() as { media_raw: string }
    expect(stored.media_raw).not.toContain('jpegThumbnail')
    expect(s.counts().messages).toBe(1)
  })

  it('a re-delivery of a revoked media message does not bring back media_json', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    const image = { key: { remoteJid: ALICE_PN, id: 'I5', fromMe: false }, message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 9 } }, messageTimestamp: T }
    ing.onMessages([image])
    ing.onMessages([{ key: { remoteJid: ALICE_PN, id: 'P3', fromMe: false }, message: { protocolMessage: { type: 0, key: { id: 'I5' } } }, messageTimestamp: T + 5 }])
    ing.onMessages([image])
    expect(s.getMessage([ALICE_PN], 'I5')).toMatchObject({ deleted: 1, media_json: null })
  })

  it('an upsert without raw keeps the stored raw', () => {
    const s = memStore()
    new Ingestor(s).onMessages([
      { key: { remoteJid: ALICE_PN, id: 'I3', fromMe: false }, message: { imageMessage: { url: 'https://example.invalid/m', mediaKey: new Uint8Array([3]) } }, messageTimestamp: T },
    ])
    s.upsertMessage({ chatJid: ALICE_PN, id: 'I3', fromMe: false, sender: ALICE_PN, ts: T, type: 'image', text: null })
    expect(s.getMediaRaw([ALICE_PN], 'I3')?.kind).toBe('imageMessage')
  })

  it('quoted_id comes from contextInfo.stanzaId of text and media, and a later upsert without it keeps it', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([
      { key: { remoteJid: ALICE_PN, id: 'T1', fromMe: false }, message: { extendedTextMessage: { text: 'resposta', contextInfo: { stanzaId: 'A1' } } }, messageTimestamp: T },
      { key: { remoteJid: ALICE_PN, id: 'M1', fromMe: false }, message: { imageMessage: { mimetype: 'image/jpeg', caption: 'foto', contextInfo: { stanzaId: 'A2' } } }, messageTimestamp: T + 1 },
      msg(ALICE_PN, 'C1', 'sem resposta', T + 2),
    ])
    expect(s.getMessage([ALICE_PN], 'T1')?.quoted_id).toBe('A1')
    expect(s.getMessage([ALICE_PN], 'M1')?.quoted_id).toBe('A2')
    expect(s.getMessage([ALICE_PN], 'C1')?.quoted_id).toBeNull()
    s.upsertMessage({ chatJid: ALICE_PN, id: 'T1', fromMe: false, sender: ALICE_PN, ts: T, type: 'text', text: 'resposta' })
    expect(s.getMessage([ALICE_PN], 'T1')?.quoted_id).toBe('A1')
  })

  it('revoke clears media_raw and quoted_id, and a re-delivery does not bring them back', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    const image = {
      key: { remoteJid: ALICE_PN, id: 'I2', fromMe: false },
      message: { imageMessage: { url: 'https://example.invalid/m', mediaKey: new Uint8Array([1]), mimetype: 'image/jpeg', contextInfo: { stanzaId: 'A1' } } },
      messageTimestamp: T,
    }
    ing.onMessages([image])
    expect(s.getMediaRaw([ALICE_PN], 'I2')).not.toBeNull()
    ing.onMessages([{ key: { remoteJid: ALICE_PN, id: 'P1', fromMe: false }, message: { protocolMessage: { type: 0, key: { id: 'I2' } } }, messageTimestamp: T + 5 }])
    expect(s.getMediaRaw([ALICE_PN], 'I2')).toBeNull()
    expect(s.getMessage([ALICE_PN], 'I2')).toMatchObject({ deleted: 1, quoted_id: null })
    ing.onMessages([image])
    expect(s.getMediaRaw([ALICE_PN], 'I2')).toBeNull()
    expect(s.getMessage([ALICE_PN], 'I2')).toMatchObject({ deleted: 1, quoted_id: null })
  })

  it('getMessage and getMediaRaw search the aliases in the order given, and MessageRow has no media_raw', () => {
    const s = memStore()
    s.setLidMapping(ALICE_LID, ALICE_PN)
    new Ingestor(s).onMessages([
      { key: { remoteJid: ALICE_LID, id: 'L1', fromMe: false }, message: { imageMessage: { url: 'https://example.invalid/m', mediaKey: new Uint8Array([2]) } }, messageTimestamp: T },
    ])
    const row = s.getMessage(s.aliases(ALICE_PN), 'L1')
    expect(row).toMatchObject({ chat_jid: ALICE_LID, id: 'L1', type: 'image' })
    expect(row).not.toHaveProperty('media_raw')
    expect(s.getMessage([ALICE_PN], 'L1')).toBeNull()
    expect(s.getMessage(s.aliases(ALICE_PN), 'ID-SEM-DONO')).toBeNull()
    expect(s.getMediaRaw(s.aliases(ALICE_PN), 'L1')?.kind).toBe('imageMessage')
  })
})

describe('reactions', () => {
  /** Shape of a messages.upsert entry for a reaction: the outer key is the key of the reaction message itself. */
  const reactionUpsert = (chat: string, id: string, target: string, text: string, opts: { fromMe?: boolean; participant?: string; ts?: number } = {}) => ({
    key: { remoteJid: chat, id, fromMe: !!opts.fromMe, participant: opts.participant },
    message: { reactionMessage: { key: { remoteJid: chat, id: target, fromMe: false }, text } },
    messageTimestamp: opts.ts ?? T,
  })

  it('stores one reaction per reactor, replaces its emoji, and removes it on an empty emoji', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([reactionUpsert(ALICE_PN, 'R1', 'A1', '👍')])
    expect(s.getReactions([ALICE_PN], ['A1'])).toEqual([{ msg_id: 'A1', sender: ALICE_PN, emoji: '👍' }])
    ing.onMessages([reactionUpsert(ALICE_PN, 'R2', 'A1', '❤️', { ts: T + 1 })])
    expect(s.getReactions([ALICE_PN], ['A1'])).toEqual([{ msg_id: 'A1', sender: ALICE_PN, emoji: '❤️' }])
    ing.onMessages([reactionUpsert(ALICE_PN, 'R3', 'A1', '', { ts: T + 2 })])
    expect(s.getReactions([ALICE_PN], ['A1'])).toEqual([])
  })

  it('a reaction is not stored as a message', () => {
    const s = memStore()
    new Ingestor(s).onMessages([reactionUpsert(ALICE_PN, 'R1', 'A1', '👍')])
    expect(s.counts().messages).toBe(0)
    expect(s.getMessage([ALICE_PN], 'R1')).toBeNull()
  })

  it("own reactions are stored with sender 'me'; group reactions use the participant as sender", () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([reactionUpsert(ALICE_PN, 'R1', 'A1', '😂', { fromMe: true })])
    ing.onMessages([reactionUpsert(GROUP, 'R2', 'G1', '🔥', { participant: ALICE_PN })])
    expect(s.getReactions([ALICE_PN], ['A1'])).toEqual([{ msg_id: 'A1', sender: 'me', emoji: '😂' }])
    expect(s.getReactions([GROUP], ['G1'])).toEqual([{ msg_id: 'G1', sender: ALICE_PN, emoji: '🔥' }])
  })

  it('messages.reaction event writes the same row as messages.upsert does', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    const ev = new EventEmitter()
    ing.bind(ev)
    ing.onMessages([reactionUpsert(GROUP, 'R1', 'G1', '👍', { participant: ALICE_PN })])
    // Baileys 7.0.1 (process-message.js): key = target message; reaction = reaction message (its own key, text, senderTimestampMs).
    ev.emit('messages.reaction', [
      { key: { remoteJid: GROUP, id: 'G1', fromMe: false, participant: OWNER_PN }, reaction: { text: '❤️', key: { remoteJid: GROUP, id: 'R2', fromMe: false, participant: ALICE_PN }, senderTimestampMs: (T + 7) * 1000 } },
    ])
    expect(s.getReactions([GROUP], ['G1'])).toEqual([{ msg_id: 'G1', sender: ALICE_PN, emoji: '❤️' }])
    expect((s.db.prepare("SELECT ts FROM reactions WHERE msg_id = 'G1'").get() as { ts: number }).ts).toBe(T + 7)
  })

  it('reads reactions through the LID alias of the chat', () => {
    const s = memStore()
    s.setLidMapping(ALICE_LID, ALICE_PN)
    new Ingestor(s).onMessages([reactionUpsert(ALICE_LID, 'R1', 'L1', '👏')])
    expect(s.getReactions(s.aliases(ALICE_PN), ['L1'])).toEqual([{ msg_id: 'L1', sender: ALICE_LID, emoji: '👏' }])
    expect(s.getReactions([ALICE_PN], ['L1'])).toEqual([])
  })

  it('retention deletes reactions older than the cut', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'old', 'velha', 100), msg(ALICE_PN, 'new', 'nova', 1000)])
    ing.onMessages([reactionUpsert(ALICE_PN, 'R1', 'old', '👍', { ts: 100 }), reactionUpsert(ALICE_PN, 'R2', 'new', '❤️', { ts: 1000 })])
    expect(s.pruneOlderThan(500)).toBe(1)
    expect(s.getReactions([ALICE_PN], ['old'])).toEqual([])
    expect(s.getReactions([ALICE_PN], ['new'])).toEqual([{ msg_id: 'new', sender: ALICE_PN, emoji: '❤️' }])
  })

  it('retention rolls back the message delete when the reaction delete fails', () => {
    const s = memStore()
    const ing = new Ingestor(s)
    ing.onMessages([msg(ALICE_PN, 'old', 'velha', 100)])
    ing.onMessages([reactionUpsert(ALICE_PN, 'R1', 'old', '👍', { ts: 100 })])
    s.db.exec("CREATE TRIGGER block_reaction_prune BEFORE DELETE ON reactions BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
    expect(() => s.pruneOlderThan(500)).toThrow()
    expect(s.counts().messages).toBe(1)
    expect(s.getReactions([ALICE_PN], ['old'])).toHaveLength(1)
  })
})
