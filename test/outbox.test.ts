import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readOutboxImage } from '../src/wa/outbox.js'

// 1x1 PNG válido (magic + IHDR/IEND)
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

describe('outbox do send_image', () => {
  let tmp: string
  let outbox: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'))
    outbox = path.join(tmp, 'outbox')
    fs.mkdirSync(outbox, { mode: 0o700 })
    fs.writeFileSync(path.join(outbox, 'ok.png'), PNG)
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('lê imagem normal', () => {
    const img = readOutboxImage(outbox, 'ok.png')
    expect(img.mimetype).toBe('image/png')
    expect(img.bytes.equals(PNG)).toBe(true)
  })

  it('recusa hardlink (nlink > 1)', () => {
    const outside = path.join(tmp, 'outside.png')
    fs.writeFileSync(outside, PNG)
    fs.linkSync(outside, path.join(outbox, 'hard.png'))
    expect(() => readOutboxImage(outbox, 'hard.png')).toThrow(/single-link/)
  })

  it('recusa FIFO sem travar', () => {
    execFileSync('mkfifo', [path.join(outbox, 'pipe.png')])
    expect(() => readOutboxImage(outbox, 'pipe.png')).toThrow(/regular file/)
  })

  it('recusa outbox que é symlink', () => {
    const alias = path.join(tmp, 'alias')
    fs.symlinkSync(outbox, alias)
    expect(() => readOutboxImage(alias, 'ok.png')).toThrow(/not a directory/)
  })

  it('recusa symlink de arquivo', () => {
    fs.symlinkSync(path.join(outbox, 'ok.png'), path.join(outbox, 'link.png'))
    expect(() => readOutboxImage(outbox, 'link.png')).toThrow(/symlink|regular/)
  })
})
