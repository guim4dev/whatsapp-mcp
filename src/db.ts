import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { BufferJSON } from '@whiskeysockets/baileys'

export type ChatKind = 'user' | 'group' | 'broadcast' | 'newsletter' | 'other'

export type ChatRow = {
  jid: string
  name: string | null
  kind: ChatKind
  unread: number
  last_ts: number | null
  archived: number
  preview: string | null
  preview_from_me: number | null
}

/** Download fields of a media message (see MEDIA_RAW_FIELDS in ingest.ts), plus `kind`, the submessage key. */
export type MediaRaw = { kind: string } & Record<string, unknown>

export type MessageRecord = {
  chatJid: string
  id: string
  fromMe: boolean
  sender: string | null
  senderName?: string | null
  ts: number
  type: string
  text: string | null
  media?: Record<string, unknown> | null
  mediaRaw?: MediaRaw | null
  quotedId?: string | null
}

export type MessageRow = {
  chat_jid: string
  id: string
  from_me: number
  sender: string | null
  sender_name: string | null
  ts: number
  type: string
  text: string | null
  media_json: string | null
  edited_ts: number | null
  deleted: number
  quoted_id: string | null
}

export type ContactRow = {
  jid: string
  lid: string | null
  pn: string | null
  name: string | null
  notify: string | null
  verified_name: string | null
}

export type GroupRow = {
  jid: string
  subject: string | null
  owner: string | null
  description: string | null
  size: number | null
  participants_json: string | null
  updated_ts: number | null
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, heartbeat INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  name TEXT,
  kind TEXT NOT NULL DEFAULT 'other',
  unread INTEGER NOT NULL DEFAULT 0,
  last_ts INTEGER,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  lid TEXT,
  pn TEXT,
  name TEXT,
  notify TEXT,
  verified_name TEXT
);
CREATE INDEX IF NOT EXISTS contacts_lid ON contacts(lid);
CREATE INDEX IF NOT EXISTS contacts_pn ON contacts(pn);
CREATE TABLE IF NOT EXISTS lid_map (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS lid_map_pn ON lid_map(pn);
CREATE TABLE IF NOT EXISTS messages (
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  from_me INTEGER NOT NULL DEFAULT 0,
  sender TEXT,
  sender_name TEXT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  media_json TEXT,
  edited_ts INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0,
  media_raw TEXT,
  quoted_id TEXT,
  UNIQUE (chat_jid, id)
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_jid, ts);
CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TABLE IF NOT EXISTS groups (
  jid TEXT PRIMARY KEY,
  subject TEXT,
  owner TEXT,
  description TEXT,
  size INTEGER,
  participants_json TEXT,
  updated_ts INTEGER
);
CREATE TABLE IF NOT EXISTS reactions (
  chat_jid TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  emoji TEXT NOT NULL,
  ts INTEGER,
  PRIMARY KEY (chat_jid, msg_id, sender)
);
CREATE TABLE IF NOT EXISTS send_log (ts INTEGER NOT NULL, target TEXT NOT NULL);
`

/** Builds a safe FTS5 query: every term is quoted, so user input never becomes FTS syntax. */
export function ftsQuery(input: string): string {
  const terms = input
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 16)
  if (terms.length === 0) throw new Error('empty search query')
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ')
}

export function chatKind(jid: string): ChatKind {
  if (jid.endsWith('@g.us')) return 'group'
  if (jid.endsWith('@broadcast')) return 'broadcast'
  if (jid.endsWith('@newsletter')) return 'newsletter'
  if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return 'user'
  return 'other'
}

export class Store {
  readonly db: DatabaseSync

  constructor(file: string) {
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(file)
    this.db.exec(SCHEMA)
    this.migrate()
    if (file !== ':memory:') {
      for (const f of [file, `${file}-wal`, `${file}-shm`]) {
        if (fs.existsSync(f)) fs.chmodSync(f, 0o600)
      }
    }
  }

  /** Adds media_raw and quoted_id to databases created before them. The write lock is taken only when a column is missing. */
  private migrate(): void {
    const missing = (): string[] => {
      const have = new Set(this.all<{ name: string }>('PRAGMA table_info(messages)').map((c) => c.name))
      return ['media_raw', 'quoted_id'].filter((c) => !have.has(c))
    }
    if (missing().length === 0) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const col of missing()) this.db.exec(`ALTER TABLE messages ADD COLUMN ${col} TEXT`)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  close(): void {
    this.db.close()
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private run(sql: string, params: Record<string, SQLInputValue> = {}) {
    return this.db.prepare(sql).run(params)
  }

  private all<T>(sql: string, params: Record<string, SQLInputValue> = {}): T[] {
    return this.db.prepare(sql).all(params) as T[]
  }

  private get<T>(sql: string, params: Record<string, SQLInputValue> = {}): T | undefined {
    return this.db.prepare(sql).get(params) as T | undefined
  }

  // ---------- meta ----------
  setMeta(k: string, v: string): void {
    this.run('INSERT INTO meta(k, v) VALUES ($k, $v) ON CONFLICT(k) DO UPDATE SET v = excluded.v', { $k: k, $v: v })
  }

  getMeta(k: string): string | null {
    return this.get<{ v: string }>('SELECT v FROM meta WHERE k = $k', { $k: k })?.v ?? null
  }

  // ---------- lid map ----------
  setLidMapping(lid: string, pn: string): void {
    if (!lid || !pn) return
    this.run('INSERT INTO lid_map(lid, pn) VALUES ($lid, $pn) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn', {
      $lid: lid,
      $pn: pn,
    })
  }

  /** Returns the jid plus every known alias (LID <-> phone-number jid). */
  aliases(jid: string): string[] {
    const out = new Set<string>([jid])
    for (const r of this.all<{ lid: string; pn: string }>(
      'SELECT lid, pn FROM lid_map WHERE lid = $j OR pn = $j',
      { $j: jid },
    )) {
      out.add(r.lid)
      out.add(r.pn)
    }
    for (const r of this.all<{ lid: string | null; pn: string | null; jid: string }>(
      'SELECT jid, lid, pn FROM contacts WHERE jid = $j OR lid = $j OR pn = $j',
      { $j: jid },
    )) {
      out.add(r.jid)
      if (r.lid) out.add(r.lid)
      if (r.pn) out.add(r.pn)
    }
    return [...out]
  }

  // ---------- chats ----------
  upsertChat(c: { jid: string; name?: string | null; unread?: number | null; lastTs?: number | null; archived?: boolean | null }): void {
    this.run(
      `INSERT INTO chats(jid, name, kind, unread, last_ts, archived)
       VALUES ($jid, $name, $kind, COALESCE($unread, 0), $last_ts, COALESCE($archived, 0))
       ON CONFLICT(jid) DO UPDATE SET
         name = COALESCE(excluded.name, chats.name),
         unread = COALESCE($unread, chats.unread),
         last_ts = MAX(COALESCE(chats.last_ts, 0), COALESCE(excluded.last_ts, 0)),
         archived = COALESCE($archived, chats.archived)`,
      {
        $jid: c.jid,
        $name: c.name ?? null,
        $kind: chatKind(c.jid),
        $unread: c.unread ?? null,
        $last_ts: c.lastTs ?? null,
        $archived: c.archived === undefined || c.archived === null ? null : c.archived ? 1 : 0,
      },
    )
  }

  deleteChat(jid: string): void {
    this.run('DELETE FROM chats WHERE jid = $jid', { $jid: jid })
  }

  listChats(opts: { query?: string; kind?: ChatKind; unreadOnly?: boolean; limit: number }): ChatRow[] {
    const where: string[] = []
    const p: Record<string, SQLInputValue> = { $limit: opts.limit }
    if (opts.kind) {
      where.push('c.kind = $kind')
      p.$kind = opts.kind
    }
    if (opts.unreadOnly) where.push('c.unread > 0')
    if (opts.query) {
      where.push(`(c.name LIKE $q ESCAPE '\\' OR c.jid LIKE $q ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM contacts k WHERE (k.jid = c.jid OR k.lid = c.jid OR k.pn = c.jid)
          AND (k.name LIKE $q ESCAPE '\\' OR k.notify LIKE $q ESCAPE '\\' OR k.verified_name LIKE $q ESCAPE '\\')))`)
      p.$q = `%${likeEscape(opts.query)}%`
    }
    return this.all<ChatRow>(
      `SELECT c.jid,
         COALESCE(c.name, (SELECT COALESCE(k.name, k.verified_name, k.notify) FROM contacts k
                           WHERE k.jid = c.jid OR k.lid = c.jid OR k.pn = c.jid LIMIT 1)) AS name,
         c.kind, c.unread, c.last_ts, c.archived,
         (SELECT CASE WHEN m.deleted = 1 THEN NULL ELSE COALESCE(m.text, '[' || m.type || ']') END
            FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.ts DESC LIMIT 1) AS preview,
         (SELECT m.from_me FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.ts DESC LIMIT 1) AS preview_from_me
       FROM chats c
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY COALESCE(c.last_ts, 0) DESC
       LIMIT $limit`,
      p,
    )
  }

  getChat(jid: string): ChatRow | undefined {
    return this.listChatsByJids([jid])[0]
  }

  private listChatsByJids(jids: string[]): ChatRow[] {
    const rows: ChatRow[] = []
    for (const jid of jids) {
      const r = this.get<ChatRow>(
        `SELECT c.jid, c.name, c.kind, c.unread, c.last_ts, c.archived, NULL AS preview, NULL AS preview_from_me
         FROM chats c WHERE c.jid = $jid`,
        { $jid: jid },
      )
      if (r) rows.push(r)
    }
    return rows
  }

  markChatRead(jid: string): void {
    this.run('UPDATE chats SET unread = 0 WHERE jid = $jid', { $jid: jid })
  }

  // ---------- contacts ----------
  upsertContact(c: { jid: string; lid?: string | null; pn?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null }): void {
    this.run(
      `INSERT INTO contacts(jid, lid, pn, name, notify, verified_name)
       VALUES ($jid, $lid, $pn, $name, $notify, $verified)
       ON CONFLICT(jid) DO UPDATE SET
         lid = COALESCE(excluded.lid, contacts.lid),
         pn = COALESCE(excluded.pn, contacts.pn),
         name = COALESCE(excluded.name, contacts.name),
         notify = COALESCE(excluded.notify, contacts.notify),
         verified_name = COALESCE(excluded.verified_name, contacts.verified_name)`,
      {
        $jid: c.jid,
        $lid: c.lid ?? null,
        $pn: c.pn ?? null,
        $name: c.name ?? null,
        $notify: c.notify ?? null,
        $verified: c.verifiedName ?? null,
      },
    )
  }

  findContacts(query: string, limit: number): ContactRow[] {
    const digits = query.replace(/\D/g, '')
    const p: Record<string, SQLInputValue> = { $q: `%${likeEscape(query)}%`, $limit: limit }
    let digitClause = ''
    if (digits.length >= 4) {
      p.$d = `%${digits}%`
      digitClause = 'OR jid LIKE $d OR pn LIKE $d OR lid LIKE $d'
    }
    return this.all<ContactRow>(
      `SELECT jid, lid, pn, name, notify, verified_name FROM contacts
       WHERE name LIKE $q ESCAPE '\\' OR notify LIKE $q ESCAPE '\\' OR verified_name LIKE $q ESCAPE '\\' ${digitClause}
       ORDER BY (name IS NULL), name
       LIMIT $limit`,
      p,
    )
  }

  getContact(jid: string): ContactRow | undefined {
    return this.get<ContactRow>(
      'SELECT jid, lid, pn, name, notify, verified_name FROM contacts WHERE jid = $j OR lid = $j OR pn = $j LIMIT 1',
      { $j: jid },
    )
  }

  // ---------- messages ----------
  upsertMessage(m: MessageRecord): void {
    this.run(
      `INSERT INTO messages(chat_jid, id, from_me, sender, sender_name, ts, type, text, media_json, media_raw, quoted_id)
       VALUES ($chat, $id, $from_me, $sender, $sender_name, $ts, $type, $text, $media, $raw, $quoted)
       ON CONFLICT(chat_jid, id) DO UPDATE SET
         sender = COALESCE(excluded.sender, messages.sender),
         sender_name = COALESCE(excluded.sender_name, messages.sender_name),
         type = CASE WHEN messages.deleted = 1 THEN messages.type ELSE excluded.type END,
         text = CASE WHEN messages.deleted = 1 OR messages.edited_ts IS NOT NULL THEN messages.text
                     ELSE COALESCE(excluded.text, messages.text) END,
         media_json = CASE WHEN messages.deleted = 1 THEN messages.media_json ELSE COALESCE(excluded.media_json, messages.media_json) END,
         media_raw = CASE WHEN messages.deleted = 1 THEN messages.media_raw ELSE COALESCE(excluded.media_raw, messages.media_raw) END,
         quoted_id = CASE WHEN messages.deleted = 1 THEN messages.quoted_id ELSE COALESCE(excluded.quoted_id, messages.quoted_id) END`,
      {
        $chat: m.chatJid,
        $id: m.id,
        $from_me: m.fromMe ? 1 : 0,
        $sender: m.sender,
        $sender_name: m.senderName ?? null,
        $ts: m.ts,
        $type: m.type,
        $text: m.text,
        $media: m.media ? JSON.stringify(m.media) : null,
        $raw: m.mediaRaw ? JSON.stringify(m.mediaRaw, BufferJSON.replacer) : null,
        $quoted: m.quotedId ?? null,
      },
    )
    this.upsertChat({ jid: m.chatJid, lastTs: m.ts })
  }

  markEdited(chatJid: string, id: string, text: string | null, ts: number): boolean {
    const r = this.run('UPDATE messages SET text = $text, edited_ts = $ts WHERE chat_jid = $chat AND id = $id AND deleted = 0', {
      $text: text,
      $ts: ts,
      $chat: chatJid,
      $id: id,
    })
    return Number(r.changes) > 0
  }

  markDeleted(chatJid: string, id: string): boolean {
    const r = this.run("UPDATE messages SET deleted = 1, text = NULL, media_json = NULL, media_raw = NULL, quoted_id = NULL, type = 'deleted' WHERE chat_jid = $chat AND id = $id", {
      $chat: chatJid,
      $id: id,
    })
    return Number(r.changes) > 0
  }

  deleteChatMessages(chatJid: string): void {
    this.run('DELETE FROM messages WHERE chat_jid = $chat', { $chat: chatJid })
  }

  getMessages(opts: { chatJids: string[]; limit: number; before?: number; after?: number }): MessageRow[] {
    const p: Record<string, SQLInputValue> = { $limit: opts.limit }
    const inList = opts.chatJids.map((j, i) => {
      p[`$c${i}`] = j
      return `$c${i}`
    })
    const where = [`chat_jid IN (${inList.join(', ')})`]
    if (opts.before !== undefined) {
      where.push('ts < $before')
      p.$before = opts.before
    }
    if (opts.after !== undefined) {
      where.push('ts > $after')
      p.$after = opts.after
    }
    // after-only queries read forward from the cursor; everything else reads the newest first.
    const order = opts.after !== undefined && opts.before === undefined ? 'ASC' : 'DESC'
    const rows = this.all<MessageRow>(
      `SELECT chat_jid, id, from_me, sender, sender_name, ts, type, text, media_json, edited_ts, deleted, quoted_id
       FROM messages WHERE ${where.join(' AND ')} ORDER BY ts ${order}, rowid ${order} LIMIT $limit`,
      p,
    )
    return order === 'DESC' ? rows.reverse() : rows
  }

  searchMessages(opts: { query: string; chatJids?: string[]; since?: number; until?: number; limit: number }): MessageRow[] {
    const p: Record<string, SQLInputValue> = { $q: ftsQuery(opts.query), $limit: opts.limit }
    const where = ['messages_fts MATCH $q', 'm.deleted = 0']
    if (opts.chatJids?.length) {
      const inList = opts.chatJids.map((j, i) => {
        p[`$c${i}`] = j
        return `$c${i}`
      })
      where.push(`m.chat_jid IN (${inList.join(', ')})`)
    }
    if (opts.since !== undefined) {
      where.push('m.ts >= $since')
      p.$since = opts.since
    }
    if (opts.until !== undefined) {
      where.push('m.ts <= $until')
      p.$until = opts.until
    }
    return this.all<MessageRow>(
      `SELECT m.chat_jid, m.id, m.from_me, m.sender, m.sender_name, m.ts, m.type, m.text, m.media_json, m.edited_ts, m.deleted, m.quoted_id
       FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
       WHERE ${where.join(' AND ')}
       ORDER BY m.ts DESC LIMIT $limit`,
      p,
    )
  }

  /** The row with this id under the first chat jid that has it. Deleted rows are returned too. */
  getMessage(chatJids: string[], id: string): MessageRow | null {
    for (const chat of chatJids) {
      const row = this.get<MessageRow>(
        `SELECT chat_jid, id, from_me, sender, sender_name, ts, type, text, media_json, edited_ts, deleted, quoted_id
         FROM messages WHERE chat_jid = $chat AND id = $id`,
        { $chat: chat, $id: id },
      )
      if (row) return row
    }
    return null
  }

  /** Raw media of a message under the first chat jid that has it. Buffers are restored. */
  getMediaRaw(chatJids: string[], id: string): { kind: string; fields: Record<string, any> } | null {
    for (const chat of chatJids) {
      const row = this.get<{ media_raw: string }>(
        'SELECT media_raw FROM messages WHERE chat_jid = $chat AND id = $id AND media_raw IS NOT NULL',
        { $chat: chat, $id: id },
      )
      if (row) {
        const { kind, ...fields } = JSON.parse(row.media_raw, BufferJSON.reviver) as { kind: string } & Record<string, any>
        return { kind, fields }
      }
    }
    return null
  }

  /** Retention: deletes messages and reactions older than `ts` in one transaction. Returns the number of messages removed. */
  pruneOlderThan(ts: number): number {
    return this.transaction(() => {
      const r = this.run('DELETE FROM messages WHERE ts < $ts', { $ts: ts })
      this.run('DELETE FROM reactions WHERE ts < $ts', { $ts: ts })
      return Number(r.changes)
    })
  }

  // ---------- reactions ----------
  /** One reaction per reactor and target message. An empty emoji removes the reactor's reaction. */
  upsertReaction(r: { chatJid: string; msgId: string; sender: string; emoji: string | null; ts: number }): void {
    if (!r.emoji) {
      this.run('DELETE FROM reactions WHERE chat_jid = $chat AND msg_id = $msg AND sender = $sender', {
        $chat: r.chatJid,
        $msg: r.msgId,
        $sender: r.sender,
      })
      return
    }
    this.run(
      `INSERT INTO reactions(chat_jid, msg_id, sender, emoji, ts) VALUES ($chat, $msg, $sender, $emoji, $ts)
       ON CONFLICT(chat_jid, msg_id, sender) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts`,
      { $chat: r.chatJid, $msg: r.msgId, $sender: r.sender, $emoji: r.emoji, $ts: r.ts },
    )
  }

  getReactions(chatJids: string[], ids: string[]): { msg_id: string; sender: string; emoji: string }[] {
    if (!chatJids.length || !ids.length) return []
    const p: Record<string, SQLInputValue> = {}
    const chats = bindList('c', chatJids, p)
    const msgs = bindList('i', ids, p)
    return this.all<{ msg_id: string; sender: string; emoji: string }>(
      `SELECT msg_id, sender, emoji FROM reactions WHERE chat_jid IN (${chats}) AND msg_id IN (${msgs})`,
      p,
    )
  }

  // ---------- groups ----------
  upsertGroup(g: { jid: string; subject?: string | null; owner?: string | null; description?: string | null; size?: number | null; participants?: unknown[] | null; updatedTs: number }): void {
    this.run(
      `INSERT INTO groups(jid, subject, owner, description, size, participants_json, updated_ts)
       VALUES ($jid, $subject, $owner, $desc, $size, $participants, $ts)
       ON CONFLICT(jid) DO UPDATE SET
         subject = COALESCE(excluded.subject, groups.subject),
         owner = COALESCE(excluded.owner, groups.owner),
         description = COALESCE(excluded.description, groups.description),
         size = COALESCE(excluded.size, groups.size),
         participants_json = COALESCE(excluded.participants_json, groups.participants_json),
         updated_ts = excluded.updated_ts`,
      {
        $jid: g.jid,
        $subject: g.subject ?? null,
        $owner: g.owner ?? null,
        $desc: g.description ?? null,
        $size: g.size ?? null,
        $participants: g.participants ? JSON.stringify(g.participants) : null,
        $ts: g.updatedTs,
      },
    )
    if (g.subject) this.upsertChat({ jid: g.jid, name: g.subject })
  }

  listGroups(query: string | undefined, limit: number): GroupRow[] {
    const p: Record<string, SQLInputValue> = { $limit: limit }
    let where = ''
    if (query) {
      where = "WHERE subject LIKE $q ESCAPE '\\'"
      p.$q = `%${likeEscape(query)}%`
    }
    return this.all<GroupRow>(
      `SELECT jid, subject, owner, description, size, NULL AS participants_json, updated_ts FROM groups ${where}
       ORDER BY subject LIMIT $limit`,
      p,
    )
  }

  getGroup(jid: string): GroupRow | undefined {
    return this.get<GroupRow>('SELECT * FROM groups WHERE jid = $jid', { $jid: jid })
  }

  // ---------- send log ----------
  recordSend(target: string, ts: number): void {
    this.run('INSERT INTO send_log(ts, target) VALUES ($ts, $target)', { $ts: ts, $target: target })
  }

  /**
   * Quota admission as ONE write transaction (BEGIN IMMEDIATE takes the database write lock first),
   * so two connections or two processes on the same file can never both pass the same last slot.
   * Returns null when admitted (the send is recorded), or the limit that refused it.
   */
  admitSend(target: string, now: number, limits: { perMinute: number; perHour: number; perDay: number }): 'rate_minute' | 'rate_hour' | 'rate_day' | null {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const count = (since: number) => this.get<{ n: number }>('SELECT COUNT(*) AS n FROM send_log WHERE ts >= $ts', { $ts: since })?.n ?? 0
      let refused: 'rate_minute' | 'rate_hour' | 'rate_day' | null = null
      if (count(now - 60) >= limits.perMinute) refused = 'rate_minute'
      else if (count(now - 3600) >= limits.perHour) refused = 'rate_hour'
      else if (count(now - 86_400) >= limits.perDay) refused = 'rate_day'
      if (!refused) this.recordSend(target, now)
      this.db.exec('COMMIT')
      return refused
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  // ---------- single-owner lease ----------
  /** Takes the lease when it is free, ours, or stale. One write transaction. */
  acquireLease(owner: string, nowMs: number, staleMs: number): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const cur = this.get<{ owner: string; heartbeat: number }>('SELECT owner, heartbeat FROM lease WHERE id = 1')
      const free = !cur || cur.owner === owner || cur.heartbeat < nowMs - staleMs
      if (free) {
        this.run('INSERT INTO lease(id, owner, heartbeat) VALUES (1, $o, $h) ON CONFLICT(id) DO UPDATE SET owner = $o, heartbeat = $h', { $o: owner, $h: nowMs })
      }
      this.db.exec('COMMIT')
      return free
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  renewLease(owner: string, nowMs: number): boolean {
    return Number(this.run('UPDATE lease SET heartbeat = $h WHERE id = 1 AND owner = $o', { $o: owner, $h: nowMs }).changes) > 0
  }

  holdsLease(owner: string, nowMs: number, staleMs: number): boolean {
    const cur = this.get<{ owner: string; heartbeat: number }>('SELECT owner, heartbeat FROM lease WHERE id = 1')
    return !!cur && cur.owner === owner && cur.heartbeat >= nowMs - staleMs
  }

  releaseLease(owner: string): void {
    this.run('DELETE FROM lease WHERE id = 1 AND owner = $o', { $o: owner })
  }

  sendsSince(ts: number): number {
    return this.get<{ n: number }>('SELECT COUNT(*) AS n FROM send_log WHERE ts >= $ts', { $ts: ts })?.n ?? 0
  }

  // ---------- stats ----------
  counts(): { chats: number; contacts: number; groups: number; messages: number; lastMessageTs: number | null } {
    const n = (sql: string) => this.get<{ n: number }>(sql)?.n ?? 0
    return {
      chats: n('SELECT COUNT(*) AS n FROM chats'),
      contacts: n('SELECT COUNT(*) AS n FROM contacts'),
      groups: n('SELECT COUNT(*) AS n FROM groups'),
      messages: n('SELECT COUNT(*) AS n FROM messages'),
      lastMessageTs: this.get<{ t: number | null }>('SELECT MAX(ts) AS t FROM messages')?.t ?? null,
    }
  }
}

/** Binds each value to a named parameter ($<prefix>0, $<prefix>1, ...) and returns the SQL list. */
function bindList(prefix: string, values: string[], p: Record<string, SQLInputValue>): string {
  return values
    .map((v, i) => {
      p[`$${prefix}${i}`] = v
      return `$${prefix}${i}`
    })
    .join(', ')
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}
