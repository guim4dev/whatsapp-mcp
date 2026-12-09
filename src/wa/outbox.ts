import fs from 'node:fs'
import path from 'node:path'
import { sniffMedia, type Sniffed } from './media.js'

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export class OutboxError extends Error {}

export type OutboxFile = { bytes: Buffer; sniffed: Sniffed | null }

export type OutboxImage = { bytes: Buffer; mimetype: 'image/png' | 'image/jpeg' }

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

/**
 * Reads one file from the outbox folder. Only a plain file name is accepted (no folders, no "..",
 * no hidden files). The file must be a regular file with one link, opened without following a
 * symlink, and at most `maxBytes`. Its type comes from its first bytes (see sniffMedia). Nothing
 * outside the folder is ever read.
 */
export function readOutboxFile(dir: string, file: string, maxBytes: number): OutboxFile {
  if (!PLAIN_NAME.test(file) || file.includes('..')) {
    throw new OutboxError('file must be a plain file name in the outbox folder (letters, digits, dot, dash, underscore)')
  }
  let base: string
  try {
    const dirStat = fs.lstatSync(dir)
    if (!dirStat.isDirectory()) throw new OutboxError('outbox is not a directory')
    base = fs.realpathSync(dir)
  } catch (err) {
    if (err instanceof OutboxError) throw err
    throw new OutboxError('outbox is not a directory')
  }
  const full = path.join(base, file)
  let fd: number
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw new OutboxError('file is not a regular file (symlink)')
    throw new OutboxError('file not found in the outbox folder')
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new OutboxError('file is not a regular file')
    if (st.nlink !== 1) throw new OutboxError('file must be a single-link regular file')
    if (st.size === 0 || st.size > maxBytes) throw new OutboxError(`file must have 1 to ${maxBytes} bytes`)
    const bytes = Buffer.alloc(st.size)
    let read = 0
    while (read < st.size) {
      const n = fs.readSync(fd, bytes, read, st.size - read, read)
      if (n === 0) break
      read += n
    }
    if (read !== st.size) throw new OutboxError('file changed while it was read')
    return { bytes, sniffed: sniffMedia(bytes) }
  } finally {
    fs.closeSync(fd)
  }
}

/** send_image: a PNG or JPEG of at most MAX_IMAGE_BYTES, checked by its bytes. */
export function readOutboxImage(dir: string, file: string): OutboxImage {
  const { bytes, sniffed } = readOutboxFile(dir, file, MAX_IMAGE_BYTES)
  if (sniffed?.mimetype !== 'image/png' && sniffed?.mimetype !== 'image/jpeg') throw new OutboxError('only PNG and JPEG images are accepted')
  return { bytes, mimetype: sniffed.mimetype }
}
