import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import { Store } from '../src/db.js'
import { createLogger } from '../src/log.js'
import type { AuthStateLike, SocketLike, WAContent } from '../src/wa/connection.js'

// Synthetic identities only. None of these numbers belong to real people.
export const OWNER_PN = '5500000000001@s.whatsapp.net'
export const OWNER_LID = '900000000000001@lid'
export const ALICE_PN = '5500000000002@s.whatsapp.net'
export const ALICE_LID = '900000000000002@lid'
export const BOB_PN = '5500000000003@s.whatsapp.net'
export const GROUP = '120363000000000001@g.us'
export const STRANGER_PN = '5500000000099@s.whatsapp.net'

export const MCP_TOKEN = 'test-mcp-token-0123456789abcdef0123456789abcdef'
export const LINK_TOKEN = 'test-link-token-fedcba9876543210fedcba9876543210'

export class FakeSocket implements SocketLike {
  static pairingRequests: { socket: FakeSocket; phone: string }[] = []
  ev = new EventEmitter()
  user: SocketLike['user'] = undefined
  ended = false
  loggedOut = false
  logoutImpl: () => Promise<void> = async () => {}
  sent: { jid: string; text: string; mentions?: string[] }[] = []
  sentImages: { jid: string; bytes: number; mimetype: string; caption?: string }[] = []
  /** Every sendMessage call, in order: jid, content and options as the code passed them. */
  sendCalls: { jid: string; content: WAContent; options?: { quoted?: any } }[] = []
  /** Every optional socket call, in order. The fake only records it. */
  optionalCalls: { method: string; args: unknown[] }[] = []
  pairingCalls: string[] = []
  /** The auth creds this socket was created with (set by the test factory), mutated like Baileys does. */
  creds: Record<string, any> | null = null
  /** The key store this socket was created with (set by the test factory). */
  keys: { get(type: string, ids: string[]): Promise<any>; set(data: any): Promise<void> } | null = null
  sendImpl: (jid: string, text: string) => Promise<{ key: { id: string } }> = async () => ({ key: { id: `SENT${this.sent.length}` } })

  end(): void {
    this.ended = true
  }
  async logout(): Promise<void> {
    this.loggedOut = true
    await this.logoutImpl()
  }
  /** Like Baileys 7.0.1 (lib/Socket/socket.js:596-606): writes a PROVISIONAL creds.me before the user confirms. */
  async requestPairingCode(phone: string): Promise<string> {
    FakeSocket.pairingRequests.push({ socket: this, phone })
    this.pairingCalls.push(phone)
    if (this.creds) {
      this.creds.pairingCode = 'ABCD1234'
      this.creds.me = { id: `${phone}@s.whatsapp.net`, name: '~' }
      this.emit('creds.update', this.creds)
    }
    return 'ABCD1234'
  }
  /** Like Baileys pair-success (configureSuccessfulPairing): the confirmed device identity arrives in creds.account. */
  pairSuccess(pn = OWNER_PN) {
    if (this.creds) {
      this.creds.account = { details: 'c2ludGV0aWNv', accountSignature: 'c2ludGV0aWNv' }
      this.creds.me = { id: pn.replace('@', ':7@'), name: 'Dono' }
      this.emit('creds.update', this.creds)
    }
  }
  async sendMessage(jid: string, content: WAContent, options?: { quoted?: any }) {
    this.sendCalls.push({ jid, content, options })
    if ('image' in content) {
      this.sentImages.push({ jid, bytes: content.image.length, mimetype: content.mimetype, caption: content.caption })
      return this.sendImpl(jid, content.caption ?? '')
    }
    if ('text' in content) {
      this.sent.push(content.mentions ? { jid, text: content.text, mentions: content.mentions } : { jid, text: content.text })
      return this.sendImpl(jid, content.text)
    }
    return this.sendImpl(jid, '')
  }
  async groupMetadata(jid: string) {
    return { id: jid, subject: 'Grupo Teste', desc: 'descricao sintetica', participants: [{ id: OWNER_PN, admin: 'admin' }, { id: ALICE_PN }] }
  }
  async groupFetchAllParticipating() {
    return { [GROUP]: { id: GROUP, subject: 'Grupo Teste', size: 2, participants: [{ id: OWNER_PN, admin: 'admin' }, { id: ALICE_PN }] } }
  }
  readMessages(keys: any[]) {
    return this.note('readMessages', [keys])
  }
  chatModify(mod: any, jid: string) {
    return this.note('chatModify', [mod, jid])
  }
  profilePictureUrl(jid: string, type?: 'image' | 'preview') {
    return this.note('profilePictureUrl', [jid, type])
  }
  fetchStatus(...jids: string[]) {
    return this.note('fetchStatus', jids)
  }
  getBusinessProfile(jid: string) {
    return this.note('getBusinessProfile', [jid])
  }
  sendPresenceUpdate(type: string, jid?: string) {
    return this.note('sendPresenceUpdate', [type, jid])
  }
  groupCreate(subject: string, participants: string[]) {
    return this.note('groupCreate', [subject, participants])
  }
  groupParticipantsUpdate(jid: string, participants: string[], action: 'add' | 'remove' | 'promote' | 'demote') {
    return this.note('groupParticipantsUpdate', [jid, participants, action])
  }
  updateMediaMessage(msg: any) {
    return this.note('updateMediaMessage', [msg])
  }
  private note(method: string, args: unknown[]): Promise<undefined> {
    this.optionalCalls.push({ method, args })
    return Promise.resolve(undefined)
  }
  emit(event: string, arg: unknown) {
    this.ev.emit(event, arg)
  }
  open(pn = OWNER_PN, lid = OWNER_LID) {
    this.user = { id: pn.replace('@', ':7@'), lid, name: 'Dono' }
    this.emit('connection.update', { connection: 'open' })
  }
  close(code: number) {
    this.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } })
  }
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Fake auth loader: stores creds in <dir>/creds.json like useMultiFileAuthState does. */
export function fakeAuth(registered: boolean, beforeKeyWrite?: () => Promise<void>) {
  return async (dir: string): Promise<AuthStateLike> => {
    const file = path.join(dir, 'creds.json')
    const creds: any = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { registered }
    // Like Baileys useMultiFileAuthState: one file per key; set(null) removes the file.
    const keyFile = (type: string, id: string) => path.join(dir, `${type}-${id}.json`)
    const keys = {
      get: async (type: string, ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, fs.existsSync(keyFile(type, id)) ? JSON.parse(fs.readFileSync(keyFile(type, id), 'utf8')) : undefined])),
      set: async (data: Record<string, Record<string, unknown>>) => {
        if (beforeKeyWrite) await beforeKeyWrite()
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries)) {
            if (value === null || value === undefined) fs.rmSync(keyFile(type, id), { force: true })
            else fs.writeFileSync(keyFile(type, id), JSON.stringify(value), { mode: 0o600 })
          }
        }
      },
    }
    return {
      state: { creds, keys },
      saveCreds: async () => {
        fs.writeFileSync(file, JSON.stringify(creds), { mode: 0o600 })
      },
    }
  }
}

/** creds.json of a CONFIRMED session (pair-success happened): me + account. */
export const CONFIRMED_CREDS = { registered: true, me: { id: OWNER_PN }, account: { details: 'c2ludGV0aWNv', accountSignature: 'c2ludGV0aWNv' } }
/** creds.json after a pairing code was requested but never confirmed: me without account. */
export const PROVISIONAL_CREDS = { registered: false, pairingCode: 'ABCD1234', me: { id: OWNER_PN, name: '~' } }

/** Writes a confirmed session under authDir, in the layout the connection reads (CURRENT and epochs/<id>). */
export function seedConfirmedSession(authDir: string): void {
  const epoch = '1700000000000-abcdef0123456789'
  const dir = path.join(authDir, 'epochs', epoch)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(authDir, 'CURRENT'), epoch)
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify(CONFIRMED_CREDS))
  const accountHash = createHash('sha256').update(JSON.stringify(CONFIRMED_CREDS.account)).digest('hex')
  fs.writeFileSync(path.join(dir, 'confirmed.json'), JSON.stringify({ id: CONFIRMED_CREDS.me.id, accountHash }))
}

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wamcp-'))
}

export function memStore(): Store {
  return new Store(':memory:')
}

/** Logger that captures every line as a string. */
export function captureLogger(level = 'trace') {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString())
      cb()
    },
  })
  return { log: createLogger(level, stream), lines }
}

export function msg(chat: string, id: string, text: string, ts: number, opts: { fromMe?: boolean; participant?: string; pushName?: string; remoteJidAlt?: string } = {}) {
  return {
    key: { remoteJid: chat, id, fromMe: !!opts.fromMe, participant: opts.participant, remoteJidAlt: opts.remoteJidAlt },
    message: { conversation: text },
    messageTimestamp: ts,
    pushName: opts.pushName,
  }
}
