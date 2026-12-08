import fs from 'node:fs'
import path from 'node:path'

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_CAPTION = 1024

export class OutboxError extends Error {}

export type OutboxImage = { bytes: Buffer; mimetype: 'image/png' | 'image/jpeg' }

/**
 * Reads one image from the outbox folder. Only a plain file name is accepted (no folders, no
 * "..", no hidden files), the file must be a regular file inside the folder (no symlink), at most
 * MAX_IMAGE_BYTES, and PNG or JPEG by its first bytes. Nothing outside the folder is ever read.
 */
export function readOutboxImage(dir: string, file: string): OutboxImage {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(file) || file.includes('..')) {
    throw new OutboxError('file must be a plain file name in the outbox folder (letters, digits, dot, dash, underscore)')
  }
  const base = fs.realpathSync(dir)
  const full = path.join(base, file)
  let st: fs.Stats
  try {
    st = fs.lstatSync(full)
  } catch {
    throw new OutboxError('file not found in the outbox folder')
  }
  if (!st.isFile()) throw new OutboxError('file is not a regular file')
  if (st.size === 0 || st.size > MAX_IMAGE_BYTES) throw new OutboxError(`image must have 1 to ${MAX_IMAGE_BYTES} bytes`)
  const bytes = fs.readFileSync(full)
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { bytes, mimetype: 'image/png' }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { bytes, mimetype: 'image/jpeg' }
  throw new OutboxError('only PNG and JPEG images are accepted')
}
