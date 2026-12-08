import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { sniffMedia } from '../src/wa/media.js'
import { OutboxError, readOutboxFile, readOutboxImage } from '../src/wa/outbox.js'
import { tmpDir } from './fakes.js'

// Synthetic file heads: only the first bytes matter for the type check.
const head = (text: string, rest = 24) => Buffer.concat([Buffer.from(text, 'latin1'), Buffer.alloc(rest)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24)])
const OGG_OPUS = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(24), Buffer.from('OpusHead', 'latin1'), Buffer.alloc(24)])

const FORMATS: [string, Buffer, string | null, string | null][] = [
  ['PNG', PNG, 'image/png', 'image'],
  ['JPEG', JPG, 'image/jpeg', 'image'],
  ['GIF', head('GIF89a'), 'image/gif', 'image'],
  ['WEBP', head('RIFF\x00\x00\x00\x00WEBPVP8 '), 'image/webp', 'image'],
  ['MP4', head('\x00\x00\x00\x18ftypisom'), 'video/mp4', 'video'],
  ['MOV', head('\x00\x00\x00\x14ftypqt  '), 'video/quicktime', 'video'],
  ['M4A', head('\x00\x00\x00\x20ftypM4A '), 'audio/mp4', 'audio'],
  ['Ogg Opus', OGG_OPUS, 'audio/ogg; codecs=opus', 'audio'],
  ['Ogg Vorbis', Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(80)]), 'audio/ogg', 'audio'],
  ['MP3 with ID3 tag', head('ID3'), 'audio/mpeg', 'audio'],
  ['MP3 frame sync', Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(24)]), 'audio/mpeg', 'audio'],
  ['PDF', head('%PDF-1.7\n'), 'application/pdf', 'document'],
  ['AAC in ADTS, not MP3', Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(24)]), null, null],
  ['plain text', Buffer.from('texto puro, nao imagem'), null, null],
]

describe('sniffMedia', () => {
  it.each(FORMATS)('detects %s by its first bytes', (_name, buf, mimetype, family) => {
    const s = sniffMedia(buf)
    expect(s?.mimetype ?? null).toBe(mimetype)
    expect(s?.family ?? null).toBe(family)
  })
})

function outbox() {
  const dir = tmpDir()
  const folder = path.join(dir, 'outbox')
  fs.mkdirSync(folder)
  return { dir, folder }
}

describe('readOutboxFile', () => {
  it('reads a regular file and returns its bytes with the type found in them', () => {
    const { folder } = outbox()
    fs.writeFileSync(path.join(folder, 'nota.ogg'), OGG_OPUS)
    const f = readOutboxFile(folder, 'nota.ogg', 1000)
    expect(f.bytes.equals(OGG_OPUS)).toBe(true)
    expect(f.sniffed?.mimetype).toBe('audio/ogg; codecs=opus')
  })

  it('refuses a symlink that points outside the folder', () => {
    const { dir, folder } = outbox()
    const secret = path.join(dir, 'segredo.png')
    fs.writeFileSync(secret, PNG)
    fs.symlinkSync(secret, path.join(folder, 'link.png'))
    expect(() => readOutboxFile(folder, 'link.png', 1000)).toThrow(OutboxError)
  })

  it('refuses a file with a second hard link, because its content can change elsewhere', () => {
    const { folder } = outbox()
    fs.writeFileSync(path.join(folder, 'a.png'), PNG)
    fs.linkSync(path.join(folder, 'a.png'), path.join(folder, 'b.png'))
    expect(() => readOutboxFile(folder, 'a.png', 1000)).toThrow(OutboxError)
    expect(() => readOutboxFile(folder, 'b.png', 1000)).toThrow(OutboxError)
  })

  it('refuses a folder, a missing file, and any name that is not a plain file name', () => {
    const { folder } = outbox()
    fs.mkdirSync(path.join(folder, 'pasta'))
    expect(() => readOutboxFile(folder, 'pasta', 1000)).toThrow(OutboxError)
    expect(() => readOutboxFile(folder, 'nao-existe.png', 1000)).toThrow(/not found/)
    for (const name of ['../x.png', 'a/b.png', '.oculto.png', 'x..png', 'file:///etc/passwd', 'http://h/x.png']) {
      expect(() => readOutboxFile(folder, name, 1000), name).toThrow(OutboxError)
    }
  })

  it('refuses an empty file and a file above the byte limit it is given', () => {
    const { folder } = outbox()
    fs.writeFileSync(path.join(folder, 'vazio.bin'), '')
    fs.writeFileSync(path.join(folder, 'grande.bin'), Buffer.alloc(2000, 1))
    expect(() => readOutboxFile(folder, 'vazio.bin', 1000)).toThrow(/bytes/)
    expect(() => readOutboxFile(folder, 'grande.bin', 1000)).toThrow(/bytes/)
  })
})

describe('readOutboxImage (send_image)', () => {
  it('still accepts only PNG and JPEG', () => {
    const { folder } = outbox()
    fs.writeFileSync(path.join(folder, 'a.png'), PNG)
    fs.writeFileSync(path.join(folder, 'b.webp'), head('RIFF\x00\x00\x00\x00WEBPVP8 '))
    expect(readOutboxImage(folder, 'a.png').mimetype).toBe('image/png')
    expect(() => readOutboxImage(folder, 'b.webp')).toThrow(/PNG and JPEG/)
  })
})
