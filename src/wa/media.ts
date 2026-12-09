import type { MessageRow } from '../db.js'
import type { SocketLike, WAContent } from './connection.js'

export type MediaFamily = 'image' | 'video' | 'audio' | 'document'

export type Sniffed = { mimetype: string; family: MediaFamily }

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MPEG_AUDIO: Sniffed = { mimetype: 'audio/mpeg', family: 'audio' }

/**
 * Type of a file by its first bytes, or null when no known format matches. The file name and any
 * mimetype the caller sends are never trusted for this check.
 */
export function sniffMedia(b: Buffer): Sniffed | null {
  const b0 = b[0] ?? 0
  const b1 = b[1] ?? 0
  const b2 = b[2] ?? 0
  if (b.subarray(0, 8).equals(PNG_SIGNATURE)) return { mimetype: 'image/png', family: 'image' }
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return { mimetype: 'image/jpeg', family: 'image' }
  const text = b.subarray(0, 12).toString('latin1')
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return { mimetype: 'image/gif', family: 'image' }
  if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') return { mimetype: 'image/webp', family: 'image' }
  if (text.slice(4, 8) === 'ftyp') {
    const brand = text.slice(8, 12)
    if (/^M4[AB]/.test(brand)) return { mimetype: 'audio/mp4', family: 'audio' }
    if (brand === 'qt  ') return { mimetype: 'video/quicktime', family: 'video' }
    return { mimetype: 'video/mp4', family: 'video' }
  }
  if (text.startsWith('OggS')) {
    const opus = b.subarray(0, 64).includes('OpusHead')
    return { mimetype: opus ? 'audio/ogg; codecs=opus' : 'audio/ogg', family: 'audio' }
  }
  if (text.startsWith('ID3')) return MPEG_AUDIO
  // MPEG audio layer III frame: sync bits set and layer bits 01 (rules out AAC ADTS, which uses layer 00).
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x06) === 0x02) return MPEG_AUDIO
  if (text.startsWith('%PDF-')) return { mimetype: 'application/pdf', family: 'document' }
  return null
}

const DOCUMENT_TYPES = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.ppt', 'application/vnd.ms-powerpoint'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.txt', 'text/plain'],
  ['.csv', 'text/csv'],
  ['.json', 'application/json'],
  ['.zip', 'application/zip'],
])

/** Mimetype of a document from its file extension, or null when the extension is not in the list. */
export function mimeFromName(name: string | undefined): string | null {
  if (!name) return null
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  return DOCUMENT_TYPES.get(name.slice(dot).toLowerCase()) ?? null
}

/** Bytes of a strict base64 string (padding allowed), or null. Node's decoder skips bad characters, so the alphabet is checked first. */
export function decodeBase64(text: string): Buffer | null {
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null
  return Buffer.from(text, 'base64')
}

/**
 * Casts a write payload to WAContent. WAContent (connection.ts) does not model reactions, edits, deletes or
 * mentions on media, which the Baileys socket accepts. writeGuarded still runs assertSafeContent on every payload.
 */
export function asWAContent(content: Record<string, unknown>): WAContent {
  return content as WAContent
}

/** Raised by a download port when WhatsApp no longer serves the media behind its stored location. */
export class MediaExpiredError extends Error {}

/** Raised by a download port when a re-sent message has a location that is not safe. */
export class UnsafeMediaError extends Error {}

/** Downloads one stored media message. `allowReupload` lets the port ask WhatsApp to send expired media again. */
export type DownloadPort = (msg: any, sock: SocketLike, opts: { allowReupload: boolean }) => Promise<Buffer>

/** True when the media host no longer serves the media: HTTP 404 or 410. Baileys raises it on output.statusCode. */
export function isExpiredMediaError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const { output, status } = err as { output?: { statusCode?: unknown }; status?: unknown }
  return [output?.statusCode, status].some((code) => code === 404 || code === 410)
}

/**
 * The download port. `download` reads one message (index.ts wires Baileys). A re-send is asked only when
 * allowReupload is true, and the re-sent message must have a safe location; it is downloaded once.
 * Baileys never asks for the re-send on HTTP 404 or 410: it checks a status field that the HTTP error lacks.
 */
export function downloadPort(download: (msg: any) => Promise<Buffer>): DownloadPort {
  return async (msg, sock, { allowReupload }) => {
    try {
      return await download(msg)
    } catch (err) {
      if (!isExpiredMediaError(err)) throw err
      if (!allowReupload) throw new MediaExpiredError('media has expired')
    }
    const fresh = await resend(sock, msg)
    const inner: Record<string, any> = fresh?.message ?? {}
    const kind = Object.keys(inner)[0]
    if (!kind || !mediaLocationOk(inner[kind] ?? {})) throw new UnsafeMediaError('re-sent media has no safe location')
    try {
      return await download(fresh)
    } catch (err) {
      if (isExpiredMediaError(err)) throw new MediaExpiredError('media expired again after the re-send')
      throw err
    }
  }
}

/** Asks WhatsApp to send the media again. Every failure becomes a MediaExpiredError, so no socket detail leaves here. */
async function resend(sock: SocketLike, msg: unknown): Promise<any> {
  if (!sock.updateMediaMessage) throw new MediaExpiredError('this socket cannot send media again')
  try {
    return await sock.updateMediaMessage(msg)
  } catch {
    throw new MediaExpiredError('WhatsApp did not send the media again')
  }
}

export type WAMessageKey = { remoteJid: string; id: string; fromMe: boolean; participant?: string }

/** Baileys key of a stored message. Chat, id and sender come from the database, never from the caller. */
export function messageKeyOf(row: Pick<MessageRow, 'chat_jid' | 'id' | 'from_me' | 'sender'>): WAMessageKey {
  const key: WAMessageKey = { remoteJid: row.chat_jid, id: row.id, fromMe: !!row.from_me }
  if (row.chat_jid.endsWith('@g.us') && !row.from_me && row.sender) key.participant = row.sender
  return key
}

/** A download path for WhatsApp's media host: one leading slash, and no "//" or "@" anywhere. */
export function isSafeDirectPath(p: string): boolean {
  return p.length <= 2048 && p.startsWith('/') && !p.includes('//') && !p.includes('@')
}

/** A download URL on WhatsApp's media hosts only: https, a host under .whatsapp.net, no credentials, no port. */
export function isSafeMediaUrl(u: string): boolean {
  let url: URL
  try {
    url = new URL(u)
  } catch {
    return false
  }
  return url.protocol === 'https:' && url.hostname.endsWith('.whatsapp.net') && url.username === '' && url.password === '' && url.port === ''
}

/** At least one location is stored, and every stored location is safe. */
export function mediaLocationOk(f: { url?: unknown; directPath?: unknown }): boolean {
  if (f.url === undefined && f.directPath === undefined) return false
  if (f.url !== undefined && (typeof f.url !== 'string' || !isSafeMediaUrl(f.url))) return false
  if (f.directPath !== undefined && (typeof f.directPath !== 'string' || !isSafeDirectPath(f.directPath))) return false
  return true
}
