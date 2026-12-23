import type { Logger } from 'pino'
import { chatKind, type MediaRaw, type Store } from '../db.js'

/**
 * Converts Baileys events into rows in our own store. Pure data mapping: no socket, no network.
 * Kept structurally typed (not importing Baileys types) so tests can feed synthetic events.
 */

type Longish = number | string | { toNumber(): number } | null | undefined

export type WAKeyLike = {
  remoteJid?: string | null
  remoteJidAlt?: string | null
  fromMe?: boolean | null
  id?: string | null
  participant?: string | null
  participantAlt?: string | null
}

export type WAMessageLike = {
  key: WAKeyLike
  message?: Record<string, any> | null
  messageTimestamp?: Longish
  pushName?: string | null
  messageStubType?: number | null
}

export type ChatLike = {
  id?: string | null
  name?: string | null
  unreadCount?: number | null
  conversationTimestamp?: Longish
  lastMessageRecvTimestamp?: number | null
  archived?: boolean | null
}

export type ContactLike = {
  id?: string | null
  lid?: string | null
  phoneNumber?: string | null
  name?: string | null
  notify?: string | null
  verifiedName?: string | null
}

export type LidMappingLike = { lid: string; pn: string }

/** A messages.reaction entry: `key` is the reacted message; `reaction.key` is the key of the reaction message. */
export type ReactionEventLike = {
  key: WAKeyLike
  reaction: { text?: string | null; key?: WAKeyLike | null; senderTimestampMs?: Longish }
}

export const PROTOCOL_REVOKE = 0
export const PROTOCOL_MESSAGE_EDIT = 14
export const STUB_REVOKE = 1
export const STUB_CIPHERTEXT = 2

/** In-memory receipt counters of this process, in ms of the injected clock. */
export type ReceivingState = {
  sinceMs: number
  lastInboundMs: number | null
  undecryptedPending: number
  lastUndecryptedMs: number | null
}

const MAX_PENDING_UNDECRYPTED = 1000

/** True when the message carries something to process (text, media, reaction, protocol, ...); a stub does not. */
function hasContent(message: Record<string, any> | null | undefined): boolean {
  if (!message || typeof message !== 'object') return false
  const m = unwrap(message)
  return !!m && Object.keys(m).some((k) => m[k] !== null && m[k] !== undefined)
}

export function toNum(v: Longish): number | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return v
  if (typeof v === 'string') return Number(v) || null
  if (typeof v === 'object' && typeof v.toNumber === 'function') return v.toNumber()
  return null
}

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
]

/** Unwraps ephemeral/view-once/edited containers until we reach real content. */
export function unwrap(message: Record<string, any> | null | undefined): Record<string, any> | null {
  let m = message ?? null
  for (let i = 0; i < 6 && m; i++) {
    const w = WRAPPERS.find((k) => m?.[k]?.message)
    if (!w) break
    m = m[w].message
  }
  return m
}

const SKIP_TYPES = new Set(['senderKeyDistributionMessage', 'messageContextInfo', 'reactionMessage', 'keepInChatMessage', 'pollUpdateMessage'])

const MEDIA_TYPES: Record<string, string> = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
  ptvMessage: 'video',
}

/** Submessage fields kept for a later download. The thumbnail and every other field are never kept. */
const MEDIA_RAW_FIELDS = ['url', 'directPath', 'mediaKey', 'fileSha256', 'fileEncSha256', 'fileLength', 'mimetype', 'fileName', 'mediaKeyTimestamp'] as const

export type Extracted = { type: string; text: string | null; media: Record<string, unknown> | null; raw?: MediaRaw }

/** The key of the content in an unwrapped message: the first key that is not skipped and not empty. */
function contentKey(m: Record<string, any>): string | undefined {
  return Object.keys(m).find((k) => !SKIP_TYPES.has(k) && m[k] !== null && m[k] !== undefined)
}

/** Returns null for content we do not store (reactions, key distribution, protocol messages). */
export function extractContent(message: Record<string, any> | null | undefined): Extracted | null {
  const m = unwrap(message)
  if (!m) return null
  const key = contentKey(m)
  if (!key || key === 'protocolMessage') return null
  const body = m[key]
  if (key === 'conversation') return { type: 'text', text: String(body), media: null }
  if (key === 'extendedTextMessage') return { type: 'text', text: body?.text ?? null, media: null }
  if (MEDIA_TYPES[key]) {
    const media: Record<string, unknown> = {
      mimetype: body?.mimetype ?? null,
      size: toNum(body?.fileLength) ?? null,
    }
    if (body?.seconds) media.seconds = body.seconds
    if (body?.width) media.width = body.width
    if (body?.height) media.height = body.height
    if (body?.ptt) media.voiceNote = true
    if (body?.fileName) media.fileName = body.fileName
    if (body?.pageCount) media.pages = body.pageCount
    const caption = body?.caption ?? null
    return { type: MEDIA_TYPES[key] as string, text: caption, media, raw: mediaRawOf(key, body) }
  }
  if (key === 'locationMessage' || key === 'liveLocationMessage') {
    return { type: 'location', text: [body?.name, body?.address].filter(Boolean).join(' — ') || null, media: null }
  }
  if (key === 'contactMessage') return { type: 'contact', text: body?.displayName ?? null, media: null }
  if (key === 'contactsArrayMessage') return { type: 'contacts', text: body?.displayName ?? null, media: null }
  if (key.startsWith('pollCreationMessage')) {
    const opts = Array.isArray(body?.options) ? body.options.map((o: any) => o?.optionName).filter(Boolean) : []
    return { type: 'poll', text: [body?.name, ...opts].filter(Boolean).join(' | ') || null, media: null }
  }
  if (key === 'buttonsResponseMessage') return { type: 'text', text: body?.selectedDisplayText ?? null, media: null }
  if (key === 'listResponseMessage') return { type: 'text', text: body?.title ?? null, media: null }
  if (key === 'templateButtonReplyMessage') return { type: 'text', text: body?.selectedDisplayText ?? null, media: null }
  return { type: key.replace(/Message$/, ''), text: null, media: null }
}

/** Download fields of a media submessage, plus its kind. Absent fields are left out; uint64 fields become plain numbers. */
function mediaRawOf(kind: string, body: Record<string, any> | null | undefined): MediaRaw {
  const raw: MediaRaw = { kind }
  for (const f of MEDIA_RAW_FIELDS) {
    const v = body?.[f]
    if (v === undefined || v === null) continue
    raw[f] = f === 'fileLength' || f === 'mediaKeyTimestamp' ? toNum(v) : v
  }
  return raw
}

/** Id of the message this one replies to: contextInfo.stanzaId of a text or media submessage. */
function quotedIdOf(message: Record<string, any> | null | undefined): string | null {
  const m = unwrap(message)
  const key = m ? contentKey(m) : undefined
  if (!m || !key || !(key === 'extendedTextMessage' || MEDIA_TYPES[key])) return null
  const stanza = m[key]?.contextInfo?.stanzaId
  return typeof stanza === 'string' && stanza ? stanza : null
}

function isLid(jid: string | null | undefined): jid is string {
  return !!jid && jid.endsWith('@lid')
}

function isPn(jid: string | null | undefined): jid is string {
  return !!jid && jid.endsWith('@s.whatsapp.net')
}

/** Strips the device part: "123:4@s.whatsapp.net" -> "123@s.whatsapp.net". */
export function normalizeJid(jid: string | null | undefined): string | null {
  if (!jid || typeof jid !== 'string') return null
  const [user = '', server = ''] = jid.split('@')
  const bare = user.split(':')[0]
  return server ? `${bare}@${server}` : bare ?? null
}

export class Ingestor {
  private readonly now: () => number
  private readonly sinceMs: number
  private lastInboundMs: number | null = null
  private readonly pending = new Map<string, number>()
  private lastUndecryptedMs: number | null = null

  constructor(
    private readonly store: Store,
    private readonly log?: Logger,
    now: () => number = Date.now,
  ) {
    this.now = now
    this.sinceMs = now()
  }

  get receiving(): ReceivingState {
    return {
      sinceMs: this.sinceMs,
      lastInboundMs: this.lastInboundMs,
      undecryptedPending: this.pending.size,
      lastUndecryptedMs: this.lastUndecryptedMs,
    }
  }

  /** Key of a message that could not be decrypted: normalized chat, id and normalized participant. */
  private pendingKeyOf(key: WAKeyLike): string | null {
    const chat = normalizeJid(key.remoteJid)
    const id = key.id
    if (!chat || typeof id !== 'string' || !id) return null
    return JSON.stringify([chat, id, normalizeJid(key.participant)])
  }

  private addPending(pk: string, at: number): void {
    if (!this.pending.has(pk)) {
      this.pending.set(pk, at)
      if (this.pending.size > MAX_PENDING_UNDECRYPTED) {
        const oldest = this.pending.keys().next().value
        if (oldest !== undefined) this.pending.delete(oldest)
      }
    }
    this.lastUndecryptedMs = at
  }

  /**
   * Receives a messages.upsert batch. A message with content counts as inbound (third-party notify or append,
   * fromMe notify) and clears a pending undecrypted entry with the same key; fromMe append is the echo of our
   * own send and does not count. A CIPHERTEXT stub (stub type 2, no content) never counts as inbound and only
   * enters the pending map once; status@broadcast stubs never enter it. Malformed entries are skipped.
   */
  private noteInbound(messages: unknown, type: unknown): void {
    if (!Array.isArray(messages)) return
    for (const raw of messages) {
      try {
        if (!raw || typeof raw !== 'object') continue
        const m = raw as Partial<WAMessageLike>
        const key = m.key && typeof m.key === 'object' ? m.key : null
        if (!key) continue
        const chat = normalizeJid(key.remoteJid)
        const id = key.id
        if (!chat || typeof id !== 'string' || !id) continue
        const pk = this.pendingKeyOf(key)
        if (!pk) continue
        const at = this.now()
        if (hasContent(m.message)) {
          this.pending.delete(pk)
          if (key.fromMe && type === 'append') continue
          this.lastInboundMs = at
        } else if (m.messageStubType === STUB_CIPHERTEXT && chat !== 'status@broadcast') {
          this.addPending(pk, at)
        }
      } catch {
        /* a malformed entry is ignored; onMessages still gets the whole event */
      }
    }
  }

  /**
   * messages.reaction counts as inbound; the receipt time is the clock, never the message timestamp.
   * Our own reaction (reaction.key.fromMe) also emits this event and does not count as received.
   */
  private noteReactions(items: unknown): void {
    if (!Array.isArray(items)) return
    for (const raw of items) {
      try {
        if (!raw || typeof raw !== 'object') continue
        const item = raw as Partial<ReactionEventLike>
        if (!item.key || typeof item.key !== 'object' || !item.reaction || typeof item.reaction !== 'object') continue
        const reactionKey = item.reaction.key
        if (!reactionKey || typeof reactionKey !== 'object' || reactionKey.fromMe) continue
        this.lastInboundMs = this.now()
      } catch {
        /* a malformed entry is ignored; onReactions still gets the whole event */
      }
    }
  }

  private mapPair(a: string | null | undefined, b: string | null | undefined): void {
    const x = normalizeJid(a)
    const y = normalizeJid(b)
    if (isLid(x) && isPn(y)) this.store.setLidMapping(x, y)
    else if (isPn(x) && isLid(y)) this.store.setLidMapping(y, x)
  }

  onLidMapping(maps: LidMappingLike[]): void {
    this.store.transaction(() => {
      for (const m of maps) this.mapPair(m.lid, m.pn)
    })
  }

  onChats(chats: ChatLike[]): void {
    this.store.transaction(() => {
      for (const c of chats) this.chat(c)
    })
  }

  private chat(c: ChatLike): void {
    const jid = normalizeJid(c.id)
    if (!jid || jid === 'status@broadcast') return
    const lastTs = toNum(c.conversationTimestamp) ?? c.lastMessageRecvTimestamp ?? null
    this.store.upsertChat({
      jid,
      name: chatKind(jid) === 'group' ? c.name ?? null : c.name ?? null,
      unread: c.unreadCount ?? null,
      lastTs,
      archived: c.archived ?? null,
    })
  }

  onChatsDelete(jids: string[]): void {
    for (const j of jids) {
      const jid = normalizeJid(j)
      if (jid) this.store.deleteChat(jid)
    }
  }

  onContacts(contacts: ContactLike[]): void {
    this.store.transaction(() => {
      for (const c of contacts) {
        const jid = normalizeJid(c.id)
        if (!jid) continue
        const lid = normalizeJid(c.lid) ?? (isLid(jid) ? jid : null)
        const pn = normalizeJid(c.phoneNumber) ?? (isPn(jid) ? jid : null)
        if (lid && pn) this.store.setLidMapping(lid, pn)
        this.store.upsertContact({ jid, lid, pn, name: c.name ?? null, notify: c.notify ?? null, verifiedName: c.verifiedName ?? null })
      }
    })
  }

  onHistorySet(ev: { chats?: ChatLike[]; contacts?: ContactLike[]; messages?: WAMessageLike[]; lidPnMappings?: LidMappingLike[] }): void {
    if (ev.lidPnMappings?.length) this.onLidMapping(ev.lidPnMappings)
    if (ev.contacts?.length) this.onContacts(ev.contacts)
    if (ev.chats?.length) this.onChats(ev.chats)
    if (ev.messages?.length) this.onMessages(ev.messages)
    this.log?.info(
      { chats: ev.chats?.length ?? 0, contacts: ev.contacts?.length ?? 0, messages: ev.messages?.length ?? 0 },
      'history_chunk_stored',
    )
  }

  onMessages(messages: WAMessageLike[]): void {
    this.store.transaction(() => {
      for (const m of messages) {
        if (!m || typeof m !== 'object') continue
        this.message(m)
      }
    })
  }

  private message(m: WAMessageLike): void {
    const chatJid = normalizeJid(m.key?.remoteJid)
    const id = m.key?.id
    if (!chatJid || typeof id !== 'string' || !id || chatJid === 'status@broadcast') return
    this.mapPair(m.key.remoteJid, m.key.remoteJidAlt)
    this.mapPair(m.key.participant, m.key.participantAlt)

    const content = unwrap(m.message)
    const proto = content?.protocolMessage
    if (proto) {
      this.protocol(chatJid, proto, toNum(m.messageTimestamp) ?? 0)
      return
    }
    if (content?.reactionMessage) {
      const r = content.reactionMessage
      if (r.key?.id) this.storeReaction(m.key, r.key.id, r, toNum(m.messageTimestamp))
      return
    }
    if (m.messageStubType === STUB_REVOKE) {
      this.store.markDeleted(chatJid, id)
      return
    }
    const ex = extractContent(m.message)
    if (!ex) return
    const fromMe = !!m.key.fromMe
    const sender = fromMe ? null : normalizeJid(m.key.participant) ?? chatJid
    const ts = toNum(m.messageTimestamp) ?? Math.floor(Date.now() / 1000)
    this.store.upsertMessage({
      chatJid,
      id,
      fromMe,
      sender,
      senderName: fromMe ? null : m.pushName ?? null,
      ts,
      type: ex.type,
      text: ex.text,
      media: ex.media,
      mediaRaw: ex.raw ?? null,
      quotedId: quotedIdOf(m.message),
    })
    if (!fromMe && sender && m.pushName && chatKind(sender) === 'user') {
      this.store.upsertContact({ jid: sender, notify: m.pushName })
    }
  }

  private protocol(chatJid: string, proto: Record<string, any>, ts: number): void {
    const target = proto.key?.id
    if (!target) return
    const type = toNum(proto.type)
    if (type === PROTOCOL_REVOKE) {
      this.store.markDeleted(chatJid, target)
    } else if (type === PROTOCOL_MESSAGE_EDIT) {
      const ex = extractContent(proto.editedMessage)
      this.store.markEdited(chatJid, target, ex?.text ?? null, toNum(proto.timestampMs) ? Math.floor((toNum(proto.timestampMs) as number) / 1000) : ts)
    }
  }

  /** Stores one reaction. `ownKey` is the key of the reaction message; `targetId` is the id of the message it reacts to. */
  private storeReaction(ownKey: WAKeyLike, targetId: string, reaction: { text?: string | null; senderTimestampMs?: Longish }, fallbackTs?: number | null): void {
    const chatJid = normalizeJid(ownKey.remoteJid)
    if (!chatJid || chatJid === 'status@broadcast') return
    const sender = ownKey.fromMe ? 'me' : normalizeJid(ownKey.participant) ?? chatJid
    const sentMs = toNum(reaction.senderTimestampMs)
    const ts = sentMs !== null ? Math.floor(sentMs / 1000) : fallbackTs ?? Math.floor(Date.now() / 1000)
    this.store.upsertReaction({ chatJid, msgId: targetId, sender, emoji: reaction.text || null, ts })
  }

  /** messages.reaction: `key` is the reacted message; `reaction.key` is the key of the reaction message. */
  onReactions(items: ReactionEventLike[]): void {
    this.store.transaction(() => {
      for (const { key, reaction } of items) {
        if (key?.id && reaction?.key) this.storeReaction(reaction.key, key.id, reaction)
      }
    })
  }

  /** messages.update: edits and revokes arrive here as partial updates. */
  onMessageUpdates(updates: { key: WAKeyLike; update: Partial<WAMessageLike> & Record<string, any> }[]): void {
    this.store.transaction(() => {
      for (const { key, update } of updates) {
        const chatJid = normalizeJid(key?.remoteJid)
        const id = key?.id
        if (!chatJid || !id) continue
        if (update.messageStubType === STUB_REVOKE || (update.message === null && 'message' in update)) {
          this.store.markDeleted(chatJid, id)
          continue
        }
        const edited = update.message?.editedMessage?.message ?? update.message?.protocolMessage?.editedMessage
        if (edited) {
          const ex = extractContent(edited)
          this.store.markEdited(chatJid, id, ex?.text ?? null, toNum(update.messageTimestamp) ?? Math.floor(Date.now() / 1000))
        }
      }
    })
  }

  onMessagesDelete(ev: { keys: WAKeyLike[] } | { jid: string; all: true }): void {
    if ('all' in ev) {
      const jid = normalizeJid(ev.jid)
      if (jid) this.store.deleteChatMessages(jid)
      return
    }
    for (const k of ev.keys) {
      const jid = normalizeJid(k.remoteJid)
      if (jid && k.id) this.store.markDeleted(jid, k.id)
    }
  }

  /** Subscribes to a Baileys event emitter. */
  bind(ev: { on(event: string, fn: (arg: any) => void): void }): void {
    const safe = (name: string, fn: (arg: any) => void) => (arg: any) => {
      try {
        fn(arg)
      } catch (err) {
        this.log?.error({ err, event: name }, 'ingest_failed')
      }
    }
    ev.on('messaging-history.set', safe('history', (a) => this.onHistorySet(a)))
    ev.on('messages.upsert', safe('upsert', (a) => {
      const messages = a?.messages
      this.noteInbound(messages, a?.type)
      this.onMessages(Array.isArray(messages) ? messages : [])
    }))
    ev.on('messages.update', safe('update', (a) => this.onMessageUpdates(a)))
    ev.on('messages.delete', safe('delete', (a) => this.onMessagesDelete(a)))
    ev.on('chats.upsert', safe('chats.upsert', (a) => this.onChats(a)))
    ev.on('chats.update', safe('chats.update', (a) => this.onChats(a)))
    ev.on('chats.delete', safe('chats.delete', (a) => this.onChatsDelete(a)))
    ev.on('contacts.upsert', safe('contacts.upsert', (a) => this.onContacts(a)))
    ev.on('contacts.update', safe('contacts.update', (a) => this.onContacts(a)))
    ev.on('lid-mapping.update', safe('lid', (a) => this.onLidMapping(Array.isArray(a) ? a : [a])))
    ev.on('groups.upsert', safe('groups.upsert', (a) => this.onGroups(a)))
    ev.on('groups.update', safe('groups.update', (a) => this.onGroups(a)))
    ev.on('messages.reaction', safe('messages.reaction', (a) => {
      this.noteReactions(a)
      this.onReactions(a)
    }))
  }

  onGroups(groups: { id?: string | null; subject?: string | null; owner?: string | null; desc?: string | null; size?: number | null; participants?: { id: string; admin?: string | null }[] }[]): void {
    const now = Math.floor(Date.now() / 1000)
    this.store.transaction(() => {
      for (const g of groups) {
        const jid = normalizeJid(g.id)
        if (!jid) continue
        this.store.upsertGroup({
          jid,
          subject: g.subject ?? null,
          owner: normalizeJid(g.owner),
          description: g.desc ?? null,
          size: g.size ?? g.participants?.length ?? null,
          participants: g.participants?.map((p) => ({ jid: normalizeJid(p.id), admin: p.admin ?? null })) ?? null,
          updatedTs: now,
        })
      }
    })
  }
}
