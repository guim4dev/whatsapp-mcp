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
  // O_NOFOLLOW + fstat no descritor: fecha a corrida entre o lstat e o read (r4170 ALTA 1). Um symlink
  // plantado depois da checagem não é seguido; o tamanho/tipo vêm do arquivo aberto, não do caminho.
  let fd: number
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ELOOP') throw new OutboxError('file is not a regular file (symlink)')
    throw new OutboxError('file not found in the outbox folder')
  }
  let bytes: Buffer
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw new OutboxError('file is not a regular file')
    if (st.nlink !== 1) throw new OutboxError('file must be a single-link regular file')
    if (st.size === 0 || st.size > MAX_IMAGE_BYTES) throw new OutboxError(`image must have 1 to ${MAX_IMAGE_BYTES} bytes`)
    bytes = Buffer.alloc(st.size)
    let off = 0
    while (off < st.size) {
      const n = fs.readSync(fd, bytes, off, st.size - off, off)
      if (n <= 0) break
      off += n
    }
    if (off !== st.size) throw new OutboxError('could not read the whole image')
  } finally {
    fs.closeSync(fd)
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { bytes, mimetype: 'image/png' }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { bytes, mimetype: 'image/jpeg' }
  throw new OutboxError('only PNG and JPEG images are accepted')
}
