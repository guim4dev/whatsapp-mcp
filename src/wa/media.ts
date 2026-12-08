import type { WAContent } from './connection.js'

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
