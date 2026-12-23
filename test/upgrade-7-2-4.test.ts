import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { BufferJSON, makeCacheableSignalKeyStore, prepareWAMessageMedia, useMultiFileAuthState } from '@whiskeysockets/baileys'
import { hasOpenSession } from 'libsignal/session-format'
import { baileysLogger } from '../src/log.js'
import { sessionStatus } from '../src/wa/connection.js'
import { ALICE_PN, OWNER_PN, captureLogger, tmpDir } from './fakes.js'

/**
 * Synthetic auth folder written in the shape Baileys 7.0.1 / libsignal 6 left on disk:
 * creds.json and key rows with BufferJSON, legacy session record with base64 keys.
 */
function seedBaileys701Auth(dir: string): void {
  const meId = OWNER_PN.replace('@s.whatsapp.net', ':7@s.whatsapp.net')
  const creds = {
    noiseKey: { private: Buffer.alloc(32, 1), public: Buffer.alloc(32, 2) },
    pairingEphemeralKeyPair: { private: Buffer.alloc(32, 3), public: Buffer.alloc(32, 4) },
    signedIdentityKey: { private: Buffer.alloc(32, 5), public: Buffer.alloc(32, 6) },
    signedPreKey: { keyPair: { private: Buffer.alloc(32, 7), public: Buffer.alloc(32, 8) }, signature: Buffer.alloc(64, 9), keyId: 1 },
    registrationId: 4242,
    advSecretKey: Buffer.alloc(32, 10).toString('base64'),
    processedHistoryMessages: [],
    nextPreKeyId: 8,
    firstUnuploadedPreKeyId: 8,
    accountSyncCounter: 0,
    accountSettings: { unarchiveChats: false },
    registered: true,
    me: { id: meId, name: 'Sintetico' },
    account: { details: Buffer.alloc(32, 11).toString('base64'), accountSignature: Buffer.alloc(64, 12).toString('base64') },
  }
  fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer))

  const signalAddr = `${ALICE_PN.split('@')[0]}.0`
  fs.writeFileSync(
    path.join(dir, 'pre-key-7.json'),
    JSON.stringify({ private: Buffer.alloc(32, 21), public: Buffer.alloc(32, 22) }, BufferJSON.replacer),
  )
  fs.writeFileSync(path.join(dir, `identity-key-${signalAddr}.json`), JSON.stringify(Buffer.alloc(32, 23), BufferJSON.replacer))
  const legacySession = {
    _sessions: {
      syntheticBaseKey: {
        registrationId: 4242,
        currentRatchet: {
          ephemeralKeyPair: { pubKey: Buffer.alloc(32, 31).toString('base64'), privKey: Buffer.alloc(32, 32).toString('base64') },
          lastRemoteEphemeralKey: Buffer.alloc(32, 33).toString('base64'),
          previousCounter: 0,
          rootKey: Buffer.alloc(32, 34).toString('base64'),
        },
        indexInfo: {
          baseKey: Buffer.alloc(32, 35).toString('base64'),
          baseKeyType: 1,
          closed: -1,
          used: 1,
          created: 1,
          remoteIdentityKey: Buffer.alloc(32, 36).toString('base64'),
        },
        _chains: {},
      },
    },
    version: 'v1',
  }
  fs.writeFileSync(path.join(dir, `session-${signalAddr}.json`), JSON.stringify(legacySession))
}

describe('Baileys 7.2.4', () => {
  it('opens a synthetic 7.0.1 auth state from a temp folder without a new pairing', async () => {
    const dir = tmpDir()
    seedBaileys701Auth(dir)
    const auth = await useMultiFileAuthState(dir)
    expect(sessionStatus(auth.state.creds)).toBe('confirmed')
    expect(auth.state.creds.me?.id).toBe(OWNER_PN.replace('@s.whatsapp.net', ':7@s.whatsapp.net'))
    expect(Buffer.isBuffer(auth.state.creds.signedIdentityKey.private)).toBe(true)

    const { log } = captureLogger()
    const keys = makeCacheableSignalKeyStore(auth.state.keys, baileysLogger(log))
    const pre = await keys.get('pre-key', ['7'])
    expect(pre['7']).toMatchObject({ private: Buffer.alloc(32, 21), public: Buffer.alloc(32, 22) })
    expect(Buffer.isBuffer(pre['7']!.private)).toBe(true)
    const signalAddr = `${ALICE_PN.split('@')[0]}.0`
    const identity = await keys.get('identity-key', [signalAddr])
    expect(Buffer.isBuffer(identity[signalAddr])).toBe(true)
    expect(Buffer.from(identity[signalAddr]!).equals(Buffer.alloc(32, 23))).toBe(true)
    const sessions = await keys.get('session', [signalAddr])
    expect(hasOpenSession(sessions[signalAddr])).toBe(true)

    // Saving again keeps the confirmed session readable after another open.
    await auth.saveCreds()
    const reopened = await useMultiFileAuthState(dir)
    expect(sessionStatus(reopened.state.creds)).toBe('confirmed')
  })

  it('prepares image, video and voice with sharp and without jimp, music-metadata or audio-decode, only through the logger', async () => {
    const req = createRequire(import.meta.url)
    expect(req.resolve('sharp')).toContain('sharp')
    expect(JSON.parse(fs.readFileSync(path.join(__dirname, '../node_modules/sharp/package.json'), 'utf8')).version).toBe('0.35.6')
    for (const pkg of ['jimp', 'music-metadata', 'audio-decode']) {
      expect(() => req.resolve(pkg), pkg).toThrow()
    }
    const { log, lines } = captureLogger()
    const logger = baileysLogger(log)
    let uploads = 0
    const upload = async () => {
      uploads += 1
      return { mediaUrl: 'https://mmg.whatsapp.net/synthetic', directPath: '/synthetic/media' }
    }
    const consoleCalls: string[] = []
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const).map((method) => {
      const spy = vi.spyOn(console, method).mockImplementation(() => {
        consoleCalls.push(method)
      })
      return spy
    })
    const outWrites: string[] = []
    const errWrites: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      outWrites.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      errWrites.push(String(chunk))
      return true
    }) as typeof process.stderr.write)
    const warningSpy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { buffer: validImage, width: width, height: height } = syntheticPng(4, 3)
      const preparedImage = await prepareWAMessageMedia(
        { image: validImage, mimetype: 'image/png', caption: 'imagem sintetica' },
        { logger, upload },
      )
      expect(preparedImage.imageMessage?.mimetype).toBe('image/png')
      expect(preparedImage.imageMessage?.caption).toBe('imagem sintetica')
      // With sharp the PNG gets a JPEG thumbnail and its dimensions.
      expect(preparedImage.imageMessage?.width).toBe(width)
      expect(preparedImage.imageMessage?.height).toBe(height)
      expect(preparedImage.imageMessage?.jpegThumbnail?.length).toBeGreaterThan(0)

      const invalidImage = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)])
      const preparedInvalid = await prepareWAMessageMedia(
        { image: invalidImage, mimetype: 'image/png', caption: 'imagem invalida' },
        { logger, upload },
      )
      // A corrupt image still goes out; only its thumbnail/dimensions are absent.
      expect(preparedInvalid.imageMessage?.mimetype).toBe('image/png')
      expect(preparedInvalid.imageMessage?.jpegThumbnail ?? null).toBeNull()
      expect(preparedInvalid.imageMessage?.width ?? null).toBeNull()
      expect(preparedInvalid.imageMessage?.height ?? null).toBeNull()

      const preparedVideo = await prepareWAMessageMedia(
        { video: syntheticMp4(), mimetype: 'video/mp4', caption: 'video sintetico' },
        { logger, upload },
      )
      expect(preparedVideo.videoMessage?.mimetype).toBe('video/mp4')
      // The built-in MP4 parser reads duration and dimensions without music-metadata or sharp.
      expect(preparedVideo.videoMessage?.seconds).toBe(3)
      expect(preparedVideo.videoMessage?.width).toBe(640)
      expect(preparedVideo.videoMessage?.height).toBe(360)

      const preparedVoice = await prepareWAMessageMedia(
        { audio: syntheticOggOpus(2), mimetype: 'audio/ogg; codecs=opus', ptt: true },
        { logger, upload },
      )
      expect(preparedVoice.audioMessage?.ptt).toBe(true)
      expect(preparedVoice.audioMessage?.mimetype).toBe('audio/ogg; codecs=opus')
      // Duration still comes from the built-in Ogg/Opus reader; waveform needs audio-decode and is lost.
      expect(preparedVoice.audioMessage?.seconds).toBe(2)
      expect(preparedVoice.audioMessage?.waveform ?? null).toBeNull()
      expect(uploads).toBe(4)
    } finally {
      for (const spy of consoleSpies) spy.mockRestore()
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
      warningSpy.mockRestore()
    }
    expect(consoleCalls).toEqual([])
    expect(outWrites).toEqual([])
    expect(errWrites).toEqual([])
    expect(warningSpy).not.toHaveBeenCalled()
    for (const line of lines) expect(JSON.parse(line)).toMatchObject({ mod: 'baileys', evt: 'baileys_log' })
  })
})

/** A tiny synthetic valid RGB PNG made by hand (zlib stream + CRC), so the test does not depend on sharp to build it. */
function syntheticPng(width: number, height: number): { buffer: Buffer; width: number; height: number } {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const name = Buffer.from(type, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0)
    return Buffer.concat([len, name, data, crc])
  }
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const off = y * (width * 3 + 1)
    raw[off] = 0
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = x * 40
      raw[off + 2 + x * 3] = y * 60
      raw[off + 3 + x * 3] = 90
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return {
    buffer: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
    width,
    height,
  }
}

/** A tiny synthetic MP4: ftyp + moov(mvhd 3 s, trak/tkhd 640x360, trak/mdia/hdlr vide). */
function syntheticMp4(): Buffer {
  const box = (type: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + payload.length, 0)
    head.write(type, 4, 4, 'latin1')
    return Buffer.concat([head, payload])
  }
  const mvhd = Buffer.alloc(20)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(2500, 16)
  const hdlr = Buffer.alloc(12)
  hdlr.write('vide', 8, 4, 'latin1')
  const tkhd = Buffer.alloc(84)
  tkhd.writeInt32BE(0x00010000, 40)
  tkhd.writeInt32BE(0x00010000, 56)
  tkhd.writeUInt32BE(640 * 65536, 76)
  tkhd.writeUInt32BE(360 * 65536, 80)
  const trak = box('trak', Buffer.concat([box('tkhd', tkhd), box('mdia', box('hdlr', hdlr))]))
  const moov = box('moov', Buffer.concat([box('mvhd', mvhd), trak]))
  return Buffer.concat([box('ftyp', Buffer.from('isom', 'latin1')), moov])
}

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let value = i << 24
    for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1
    table[i] = value >>> 0
  }
  return table
})()

function oggCrc(page: Buffer): number {
  let crc = 0
  for (let i = 0; i < page.length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : page[i]!
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0
  }
  return crc
}

function oggPage(serial: number, seq: number, granule: number, flags: number, payload: Buffer): Buffer {
  const lacing: number[] = []
  let remaining = payload.length
  while (remaining >= 255) {
    lacing.push(255)
    remaining -= 255
  }
  lacing.push(remaining)
  const head = Buffer.alloc(27)
  head.write('OggS', 0, 4, 'latin1')
  head[5] = flags
  head.writeUInt32LE(granule >>> 0, 6)
  head.writeUInt32LE(Math.floor(granule / 0x100000000) >>> 0, 10)
  head.writeUInt32LE(serial, 14)
  head.writeUInt32LE(seq, 18)
  head[26] = lacing.length
  const page = Buffer.concat([head, Buffer.from(lacing), payload])
  page.writeUInt32LE(oggCrc(page), 22)
  return page
}

/** Synthetic Ogg/Opus: one OpusHead page and one end page whose granule gives the duration. */
function syntheticOggOpus(seconds: number): Buffer {
  const opusHead = Buffer.alloc(19)
  opusHead.write('OpusHead', 0, 8, 'latin1')
  opusHead[8] = 1
  opusHead[9] = 1
  opusHead.writeUInt32LE(48000, 12)
  const serial = 0x12345678
  return Buffer.concat([
    oggPage(serial, 0, 0, 0x02, opusHead),
    oggPage(serial, 1, seconds * 48000, 0x04, Buffer.alloc(0)),
  ])
}
