import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Store } from '../src/db.js'
import { createMcpServer } from '../src/mcp/tools.js'
import { ToolError, UNTRUSTED, readLimiter, type ToolContext } from '../src/mcp/tools-common.js'
import { AntiBanGuard } from '../src/wa/antiban.js'
import { WhatsAppConnection } from '../src/wa/connection.js'
import { Ingestor } from '../src/wa/ingest.js'
import { MediaExpiredError, downloadPort, isExpiredMediaError, sniffMedia, type DownloadPort } from '../src/wa/media.js'
import { OutboxError, readOutboxFile, readOutboxImage } from '../src/wa/outbox.js'
import { SendGuard } from '../src/wa/send.js'
import { ALICE_PN, BOB_PN, FakeSocket, GROUP, STRANGER_PN, captureLogger, fakeAuth, memStore, msg, seedConfirmedSession, tmpDir } from './fakes.js'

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

// ---------- send_media over the MCP server, with the same fake socket as the other tool tests ----------

const T0 = 1_700_000_000_000
const ALICE = '5500000000002'
const MP4 = head('\x00\x00\x00\x18ftypisom')
const MOV = head('\x00\x00\x00\x14ftypqt  ')
const MP3 = head('ID3')
const PDF = head('%PDF-1.7\n')
const TXT = Buffer.from('texto puro, nao imagem')
const OGG_VORBIS = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(80)])
const PNG_LARGE = Buffer.concat([PNG, Buffer.alloc(2000)])

const flush = () => new Promise((r) => setImmediate(r))
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
})

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type SetupOpts = {
  allowSend?: boolean
  perDay?: number
  mediaMaxBytes?: number
  mediaInlineMaxBytes?: number
  downloadMedia?: ToolContext['downloadMedia']
}

/** An open, confirmed link behind the real MCP tools, over an in-memory transport. */
async function setup(opts: SetupOpts = {}) {
  const dir = tmpDir()
  const authDir = path.join(dir, 'auth')
  seedConfirmedSession(authDir)
  const store = memStore()
  const { log, lines } = captureLogger()
  const sockets: FakeSocket[] = []
  const conn = new WhatsAppConnection({
    authDir,
    store,
    log,
    ownsVolume: () => true,
    loadAuth: fakeAuth(false),
    createSocket: (auth) => {
      const s = new FakeSocket()
      s.creds = auth.creds
      s.keys = auth.keys
      sockets.push(s)
      return s
    },
  })
  await conn.start()
  sockets[0]!.open()
  for (let i = 0; i < 10 && conn.state !== 'open'; i++) await flush()
  if (conn.state !== 'open') throw new Error(`expected an open link, got ${conn.state}`)
  const antiban = new AntiBanGuard({ statePath: path.join(dir, 'antiban.json'), isOwner: () => true, log })
  const guard = new SendGuard(store, {
    allowSend: opts.allowSend ?? true,
    allowlist: [ALICE_PN, BOB_PN, GROUP],
    perMinute: 50,
    perHour: 500,
    perDay: opts.perDay ?? 500,
  })
  const outboxDir = path.join(dir, 'outbox')
  fs.mkdirSync(outboxDir)
  const server = createMcpServer({
    store,
    conn,
    guard,
    antiban,
    timeZone: 'America/Sao_Paulo',
    outboxDir,
    sleep: async () => {},
    mediaMaxBytes: opts.mediaMaxBytes,
    mediaInlineMaxBytes: opts.mediaInlineMaxBytes,
    downloadMedia: opts.downloadMedia,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'test', version: '1.0.0' })
  await client.connect(clientTransport)
  cleanups.push(async () => {
    await client.close()
    conn.stop()
  })
  return { store, conn, client, sock: sockets[0]!, dir, outboxDir, lines }
}

/** Calls a tool. A schema refusal from the SDK is plain text, not JSON: it comes back as { error }. */
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[]; isError?: boolean }
  const text = r.content[0]?.text ?? ''
  let data: Record<string, any>
  try {
    data = JSON.parse(text)
  } catch {
    data = { error: text }
  }
  return { isError: !!r.isError, data, content: r.content }
}

const errorOf = (r: { data: Record<string, any> }) => String(r.data.error ?? '')

describe('send_media sends the type that the bytes show', () => {
  it('keeps the caption and the base64 out of the log', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', data_base64: PNG.toString('base64'), caption: 'legenda-sigilosa-321' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.lines.length).toBeGreaterThan(0)
    const log = t.lines.join('\n')
    expect(log).not.toContain('legenda-sigilosa-321')
    expect(log).not.toContain(PNG.toString('base64'))
  })

  it('sends an image from the outbox with its caption, and only the Buffer and the fields of that message', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', caption: 'a agenda' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.data).toMatchObject({ sent: true, to: ALICE_PN, kind: 'image', mimetype: 'image/png', size: PNG.length })
    const content = t.sock.sendCalls[0]!.content as Record<string, unknown>
    expect(Object.keys(content).sort()).toEqual(['caption', 'image', 'mimetype'])
    expect((content.image as Buffer).equals(PNG)).toBe(true)
  })

  it('sends MP4 and MOV as video, with the caption on the first one', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'clip.mp4'), MP4)
    fs.writeFileSync(path.join(t.outboxDir, 'clip.mov'), MOV)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'video', file: 'clip.mp4', caption: 'veja' })).isError).toBe(false)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'video', file: 'clip.mov' })).isError).toBe(false)
    const [first, second] = t.sock.sendCalls.map((c) => c.content as Record<string, any>)
    expect(first).toMatchObject({ mimetype: 'video/mp4', caption: 'veja' })
    expect((first!.video as Buffer).equals(MP4)).toBe(true)
    expect(second).toMatchObject({ mimetype: 'video/quicktime' })
    expect(second).not.toHaveProperty('caption')
  })

  it('sends MP3 as audio without the push-to-talk flag, and OGG/Opus as a voice note with the Opus type', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'som.mp3'), MP3)
    fs.writeFileSync(path.join(t.outboxDir, 'nota.ogg'), OGG_OPUS)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'audio', file: 'som.mp3' })).isError).toBe(false)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'voice', file: 'nota.ogg' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ mimetype: 'audio/mpeg' })
    expect(t.sock.sendCalls[0]!.content).not.toHaveProperty('ptt')
    expect(t.sock.sendCalls[1]!.content).toMatchObject({ ptt: true, mimetype: 'audio/ogg; codecs=opus' })
    expect(((t.sock.sendCalls[1]!.content as any).audio as Buffer).equals(OGG_OPUS)).toBe(true)
  })

  it('sends a PDF from the outbox as a document named after the file', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'contrato.pdf'), PDF)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'document', file: 'contrato.pdf' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ mimetype: 'application/pdf', fileName: 'contrato.pdf' })
  })

  it('sends base64 data as a document when the file_name extension is known', async () => {
    const t = await setup()
    const data = Buffer.from('linha um\nlinha dois')
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: data.toString('base64'), file_name: 'relatorio.docx' })
    expect(r.isError, errorOf(r)).toBe(false)
    const content = t.sock.sendCalls[0]!.content as Record<string, any>
    expect(content).toMatchObject({ mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', fileName: 'relatorio.docx' })
    expect((content.document as Buffer).equals(data)).toBe(true)
  })

  it('sends base64 image data inline, with its type taken from the bytes', async () => {
    const t = await setup()
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', data_base64: PNG.toString('base64') })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(((t.sock.sendCalls[0]!.content as any).image as Buffer).equals(PNG)).toBe(true)
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ mimetype: 'image/png' })
  })

  it('sends to an allowlisted group with mentions when the caption contains each @number', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    const r = await call(t.client, 'send_media', { to: GROUP, kind: 'image', file: 'tela.png', caption: `@${ALICE} olha`, mentions: [ALICE_PN] })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ caption: `@${ALICE} olha`, mentions: [ALICE_PN] })
  })

  it('ignores a url or path key sent by the caller: the content never carries one', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', url: '/etc/passwd', path: '/etc/passwd' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(Object.keys(t.sock.sendCalls[0]!.content)).not.toContain('url')
    expect(t.sock.sendCalls[0]!.content).toMatchObject({ mimetype: 'image/png' })
  })
})

describe('send_media refuses what the bytes do not show, and what it cannot read', () => {
  it('refuses a kind that the bytes do not match', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    fs.writeFileSync(path.join(t.outboxDir, 'som.mp3'), MP3)
    fs.writeFileSync(path.join(t.outboxDir, 'vorbis.ogg'), OGG_VORBIS)
    fs.writeFileSync(path.join(t.outboxDir, 'nota.txt'), TXT)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'video', file: 'tela.png' }))).toMatch(/not video/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'voice', file: 'som.mp3' }))).toMatch(/OGG\/Opus/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'voice', file: 'vorbis.ogg' }))).toMatch(/OGG\/Opus/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'nota.txt' }))).toMatch(/not a known format/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a document with no mimetype and no known extension', async () => {
    const t = await setup()
    const data = Buffer.from('xyz').toString('base64')
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: data }))).toMatch(/mimetype/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: data, file_name: 'dados.xyz' }))).toMatch(/mimetype/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a mimetype that disagrees with the bytes, and a mimetype that is not type/subtype', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', mimetype: 'image/jpeg' }))).toMatch(/does not match/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', file: 'tela.png', mimetype: 'pdf' }))).toMatch(/type\/subtype/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses when there is no source, or when there are two', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    const none = await call(t.client, 'send_media', { to: ALICE, kind: 'image' })
    expect(errorOf(none)).toMatch(/exactly one source/)
    const both = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', data_base64: PNG.toString('base64') })
    expect(errorOf(both)).toMatch(/exactly one source/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('never reads outside the outbox: paths, dot-dot, URLs, hidden names and symlinks are refused', async () => {
    const t = await setup()
    const secret = path.join(t.dir, 'segredo.png')
    fs.writeFileSync(secret, PNG)
    fs.symlinkSync(secret, path.join(t.outboxDir, 'link.png'))
    for (const file of ['../segredo.png', '/etc/passwd', 'file:///etc/passwd', 'http://example.invalid/a.png', 'a/b.png', '.oculto.png', 'link.png']) {
      const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file })
      expect(r.isError, file).toBe(true)
    }
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a file above MEDIA_MAX_BYTES and says the limit', async () => {
    const t = await setup({ mediaMaxBytes: 1000 })
    fs.writeFileSync(path.join(t.outboxDir, 'grande.png'), PNG_LARGE)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'grande.png' }))).toMatch(/1 to 1000 bytes/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses inline data above MEDIA_INLINE_MAX_BYTES, and data that is not base64', async () => {
    const t = await setup({ mediaInlineMaxBytes: 1000 })
    const big = Buffer.alloc(1001, 7).toString('base64')
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: big, file_name: 'a.txt' }))).toMatch(/1 to 1000 bytes/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: 'nao e base64!', file_name: 'a.txt' }))).toMatch(/not valid base64/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', data_base64: 'abc', file_name: 'a.txt' }))).toMatch(/not valid base64/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a caption on audio or voice, mentions on audio, file_name on a non-document, and a slash in file_name', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'som.mp3'), MP3)
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'audio', file: 'som.mp3', caption: 'oi' }))).toMatch(/no caption/)
    expect(errorOf(await call(t.client, 'send_media', { to: GROUP, kind: 'audio', file: 'som.mp3', mentions: [ALICE_PN] }))).toMatch(/no mentions/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', file_name: 'x.png' }))).toMatch(/documents only/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'document', file: 'tela.png', file_name: '../x.pdf' }))).toMatch(/slashes/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses a caption above 1024 characters', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', caption: 'x'.repeat(1025) })).isError).toBe(true)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('refuses mentions in a message to one person', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', caption: `@${ALICE} oi`, mentions: [ALICE_PN] })
    expect(errorOf(r)).toMatch(/only in a group/)
    expect(t.sock.sendCalls).toEqual([])
  })

  it('applies the send policy first: a locked server and a number off the allowlist send nothing', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect(errorOf(await call(t.client, 'send_media', { to: '5500000000099', kind: 'image', file: 'tela.png' }))).toMatch(/SEND_ALLOWLIST/)
    const locked = await setup({ allowSend: false })
    fs.writeFileSync(path.join(locked.outboxDir, 'tela.png'), PNG)
    expect(errorOf(await call(locked.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png' }))).toMatch(/disabled/)
    expect(t.sock.sendCalls).toEqual([])
    expect(locked.sock.sendCalls).toEqual([])
  })

  it('spends the same send quota as send_message', async () => {
    const t = await setup({ perDay: 1 })
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png' })).isError).toBe(false)
    expect(errorOf(await call(t.client, 'send_message', { to: ALICE, text: 'oi' }))).toMatch(/at most 1 per day/)
  })
})

// ---------- get_media ----------

const MEDIA_KEY = Buffer.alloc(32, 9)
const DIRECT = '/v/t62.7118-24/SYNTH-PATH.enc'
const image = { mimetype: 'image/png', fileLength: PNG.length, directPath: DIRECT, mediaKey: MEDIA_KEY }

/** Stores one received media message the way the ingest does, with its raw download fields. */
function seed(store: Store, id: string, type: string, body: Record<string, unknown>, opts: { chat?: string } = {}) {
  new Ingestor(store).onMessages([{ key: { remoteJid: opts.chat ?? ALICE_PN, id, fromMe: false }, message: { [type]: body }, messageTimestamp: Math.floor(T0 / 1000), pushName: 'Alice' }])
}

const getMedia = (t: { client: Client }, message_id: string, extra: Record<string, unknown> = {}) => call(t.client, 'get_media', { chat: ALICE, message_id, ...extra })
const textOf = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content[0]!.text ?? '{}') as Record<string, any>

/** Expired media: WhatsApp answers 410 for the old link. A re-send needs ALLOW_SEND, one read token and a safe new link. */
const FRESH = '/v/t62.7118-24/SYNTH-FRESH.enc'
const gone = () => Object.assign(new Error('Gone'), { output: { statusCode: 410 } })
/** A download port that serves the bytes from the fresh link only. Every link it is asked for is recorded. */
const serving = (asked: string[], bytes: Buffer = PNG) =>
  downloadPort(async (m) => {
    const link = m.message.imageMessage.directPath as string
    asked.push(link)
    if (link === DIRECT) throw gone()
    return bytes
  })
/** A re-send that answers with the same media at the link `directPath`. */
const reSend = (directPath: string = FRESH) => vi.fn(async (m: any): Promise<any> => ({ ...m, message: { imageMessage: { ...image, directPath } } }))

describe('get_media returns received media, read only', () => {
  it('keeps the bytes, the caption and the base64 out of the log', async () => {
    const t = await setup({ downloadMedia: async () => PNG })
    seed(t.store, 'LG1', 'imageMessage', { ...image, caption: 'legenda-recebida-654' })
    const r = await getMedia(t, 'LG1')
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.lines.length).toBeGreaterThan(0)
    const log = t.lines.join('\n')
    expect(log).not.toContain('legenda-recebida-654')
    expect(log).not.toContain(PNG.toString('base64'))
  })

  it('returns an image as an image block after its metadata, and downloads with the stored key and location', async () => {
    const seen: any[] = []
    const t = await setup({
      downloadMedia: async (m) => {
        seen.push(m)
        return PNG
      },
    })
    seed(t.store, 'IMG1', 'imageMessage', { ...image, caption: 'a legenda' })
    const r = await getMedia(t, 'IMG1')
    expect(r.isError, errorOf(r)).toBe(false)
    expect(textOf(r)).toMatchObject({ notice: UNTRUSTED, chat: ALICE_PN, id: 'IMG1', type: 'image', mimetype: 'image/png', size: PNG.length, file_name: null, caption: 'a legenda' })
    expect(r.content[1]).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' })
    expect(seen[0].key).toEqual({ remoteJid: ALICE_PN, id: 'IMG1', fromMe: false })
    expect(seen[0].message.imageMessage.directPath).toBe(DIRECT)
    expect((seen[0].message.imageMessage.mediaKey as Buffer).equals(MEDIA_KEY)).toBe(true)
    expect(JSON.stringify(r.content)).not.toMatch(/mediaKey|directPath|SYNTH/)
  })

  it('returns audio as an audio block with the mimetype stored with the message', async () => {
    const t = await setup({ downloadMedia: async () => OGG_OPUS })
    seed(t.store, 'AUD1', 'audioMessage', { mimetype: 'audio/ogg; codecs=opus', fileLength: OGG_OPUS.length, ptt: true, seconds: 3, directPath: DIRECT, mediaKey: MEDIA_KEY })
    const r = await getMedia(t, 'AUD1')
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.content[1]).toEqual({ type: 'audio', data: OGG_OPUS.toString('base64'), mimeType: 'audio/ogg; codecs=opus' })
  })

  it('returns video and documents as an embedded resource with a blob and a whatsapp-media uri', async () => {
    const t = await setup({ downloadMedia: async (m) => (m.key.id === 'VID1' ? MP4 : PDF) })
    seed(t.store, 'VID1', 'videoMessage', { mimetype: 'video/mp4', fileLength: MP4.length, caption: 'veja', directPath: DIRECT, mediaKey: MEDIA_KEY })
    seed(t.store, 'DOC1', 'documentMessage', { mimetype: 'application/pdf', fileName: 'contrato.pdf', fileLength: PDF.length, directPath: DIRECT, mediaKey: MEDIA_KEY })
    const video = await getMedia(t, 'VID1')
    expect(video.content[1]).toEqual({ type: 'resource', resource: { uri: `whatsapp-media://${ALICE_PN}/VID1`, mimeType: 'video/mp4', blob: MP4.toString('base64') } })
    const doc = await getMedia(t, 'DOC1')
    expect(textOf(doc)).toMatchObject({ type: 'document', file_name: 'contrato.pdf' })
    expect(doc.content[1]).toEqual({ type: 'resource', resource: { uri: `whatsapp-media://${ALICE_PN}/DOC1`, mimeType: 'application/pdf', blob: PDF.toString('base64') } })
  })

  it('refuses a message that is not media, a deleted one, one received before media download support, and an unknown id', async () => {
    const t = await setup({
      downloadMedia: async () => {
        throw new Error('must not download')
      },
    })
    new Ingestor(t.store).onMessages([msg(ALICE_PN, 'TXT1', 'oi', Math.floor(T0 / 1000))])
    expect(errorOf(await getMedia(t, 'TXT1'))).toMatch(/not media/)
    seed(t.store, 'IMG2', 'imageMessage', image)
    t.store.markDeleted(ALICE_PN, 'IMG2')
    expect(errorOf(await getMedia(t, 'IMG2'))).toMatch(/deleted/)
    t.store.upsertMessage({ chatJid: ALICE_PN, id: 'OLD1', fromMe: false, sender: ALICE_PN, ts: Math.floor(T0 / 1000), type: 'image', text: null, media: { mimetype: 'image/png', size: 32 } })
    expect(errorOf(await getMedia(t, 'OLD1'))).toMatch(/before media download support/)
    expect(errorOf(await getMedia(t, 'NAO-EXISTE'))).toMatch(/not found/)
  })

  it('refuses an unsafe download location, and a message with no location, before any download; a url alone is fine', async () => {
    const asked: unknown[] = []
    const t = await setup({
      downloadMedia: async (m) => {
        asked.push(m)
        return PNG
      },
    })
    const unsafe: Record<string, unknown>[] = [
      { directPath: '@evil.example/x' },
      { directPath: '//evil.example/x' },
      { directPath: 'relativo/x' },
      { url: 'http://10.0.0.5/x', directPath: DIRECT },
      { url: 'https://evil.example/x' },
      { url: 'https://mmg.whatsapp.net.evil.example/x' },
    ]
    for (const [i, fields] of unsafe.entries()) {
      seed(t.store, `BAD${i}`, 'imageMessage', { mimetype: 'image/png', fileLength: 32, mediaKey: MEDIA_KEY, ...fields })
      expect(errorOf(await getMedia(t, `BAD${i}`)), JSON.stringify(fields)).toMatch(/unsafe media location/)
    }
    seed(t.store, 'NOLOC', 'imageMessage', { mimetype: 'image/png', fileLength: 32, mediaKey: MEDIA_KEY })
    expect(errorOf(await getMedia(t, 'NOLOC'))).toMatch(/no download location/)
    expect(asked).toEqual([])
    seed(t.store, 'URLONLY', 'imageMessage', { mimetype: 'image/png', fileLength: PNG.length, mediaKey: MEDIA_KEY, url: 'https://mmg.whatsapp.net/o1/v/t24/ok.enc' })
    expect((await getMedia(t, 'URLONLY')).isError).toBe(false)
    expect(asked).toHaveLength(1)
  })

  it('refuses media above MEDIA_INLINE_MAX_BYTES, and a max_bytes above MEDIA_MAX_BYTES, and names the sizes', async () => {
    const asked: unknown[] = []
    const t = await setup({
      downloadMedia: async (m) => {
        asked.push(m)
        return PNG
      },
    })
    seed(t.store, 'BIG1', 'videoMessage', { mimetype: 'video/mp4', fileLength: 6_291_456, directPath: DIRECT, mediaKey: MEDIA_KEY })
    expect(errorOf(await getMedia(t, 'BIG1'))).toMatch(/6291456 bytes.*5242880 bytes/)
    seed(t.store, 'IMG3', 'imageMessage', image)
    expect(errorOf(await getMedia(t, 'IMG3', { max_bytes: 10 }))).toMatch(/32 bytes.*10 bytes/)
    expect(errorOf(await getMedia(t, 'IMG3', { max_bytes: 999_999_999 }))).toMatch(/MEDIA_MAX_BYTES/)
    expect(asked).toEqual([])
  })

  it('refuses downloaded bytes above the limit when the size was not stored', async () => {
    const t = await setup({ downloadMedia: async () => Buffer.alloc(5_242_881, 1) })
    seed(t.store, 'NOSIZE', 'imageMessage', { mimetype: 'image/png', directPath: DIRECT, mediaKey: MEDIA_KEY })
    expect(errorOf(await getMedia(t, 'NOSIZE'))).toMatch(/5242881 bytes/)
  })

  it('a download error never reaches the caller: only the generic message comes back', async () => {
    const t = await setup({
      downloadMedia: async () => {
        throw new Error('GET https://mmg.whatsapp.net/o1/SECRET-URL-TOKEN failed')
      },
    })
    seed(t.store, 'ERR1', 'imageMessage', image)
    const r = await getMedia(t, 'ERR1')
    expect(r.isError).toBe(true)
    expect(errorOf(r)).toBe('could not download the media; try again later')
    expect(JSON.stringify(r.content)).not.toContain('SECRET-URL-TOKEN')
  })

  it('reads a chat that is not on the send allowlist, and needs the link to be open', async () => {
    const t = await setup({ downloadMedia: async () => PNG })
    seed(t.store, 'STR1', 'imageMessage', image, { chat: STRANGER_PN })
    expect((await call(t.client, 'get_media', { chat: STRANGER_PN, message_id: 'STR1' })).isError).toBe(false)
    seed(t.store, 'IMG4', 'imageMessage', image)
    t.conn.state = 'connecting'
    expect(errorOf(await getMedia(t, 'IMG4'))).toMatch(/connecting/)
  })

  it('with ALLOW_SEND off, expired media is refused at once: no re-send and no read token', async () => {
    const take = vi.spyOn(readLimiter, 'take')
    const asked: string[] = []
    const t = await setup({ allowSend: false, downloadMedia: serving(asked) })
    seed(t.store, 'EXP0', 'imageMessage', image)
    expect(errorOf(await getMedia(t, 'EXP0'))).toMatch(/ALLOW_SEND/)
    expect(t.sock.optionalCalls.filter((c) => c.method === 'updateMediaMessage')).toEqual([])
    expect(take).not.toHaveBeenCalled()
    expect(asked).toEqual([DIRECT])
  })

  it('with ALLOW_SEND on, expired media spends one read token, is re-sent once, and is served from the fresh link', async () => {
    const take = vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const asked: string[] = []
    const t = await setup({ downloadMedia: serving(asked) })
    const resent = reSend()
    t.sock.updateMediaMessage = resent
    seed(t.store, 'EXP1', 'imageMessage', image)
    const r = await getMedia(t, 'EXP1')
    expect(r.isError, errorOf(r)).toBe(false)
    expect(r.content[1]).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' })
    expect(take).toHaveBeenCalledTimes(1)
    expect(take).toHaveBeenCalledWith('reupload')
    expect(resent).toHaveBeenCalledTimes(1)
    expect(asked[asked.length - 1]).toBe(FRESH)
  })

  it('the port is asked for a re-send (allowReupload true) only after one read token is spent', async () => {
    const take = vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const calls: { allowReupload: boolean; tokens: number }[] = []
    const port: DownloadPort = async (_m, _sock, opts) => {
      calls.push({ allowReupload: opts.allowReupload, tokens: take.mock.calls.length })
      if (!opts.allowReupload) throw new MediaExpiredError('expired')
      return PNG
    }
    const t = await setup({ downloadMedia: port })
    seed(t.store, 'EXP6', 'imageMessage', image)
    expect((await getMedia(t, 'EXP6')).isError).toBe(false)
    expect(calls).toEqual([
      { allowReupload: false, tokens: 0 },
      { allowReupload: true, tokens: 1 },
    ])
  })

  it('media that is still served needs no read token and no re-send', async () => {
    const take = vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const t = await setup({ downloadMedia: async () => PNG })
    const resent = reSend()
    t.sock.updateMediaMessage = resent
    seed(t.store, 'OK1', 'imageMessage', image)
    expect((await getMedia(t, 'OK1')).isError).toBe(false)
    expect(take).not.toHaveBeenCalled()
    expect(resent).not.toHaveBeenCalled()
  })

  it('when the read limit for re-sends is spent, the media is refused and nothing is re-sent', async () => {
    vi.spyOn(readLimiter, 'take').mockImplementation(() => {
      throw new ToolError('read limit reached for reupload: try again in 60 s')
    })
    const asked: string[] = []
    const t = await setup({ downloadMedia: serving(asked) })
    const resent = reSend()
    t.sock.updateMediaMessage = resent
    seed(t.store, 'EXP2', 'imageMessage', image)
    expect(errorOf(await getMedia(t, 'EXP2'))).toMatch(/read limit reached for reupload/)
    expect(resent).not.toHaveBeenCalled()
    expect(asked).toEqual([DIRECT])
  })

  it('a re-sent location that is not safe is refused, and that link is never downloaded', async () => {
    vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const asked: string[] = []
    const t = await setup({ downloadMedia: serving(asked) })
    t.sock.updateMediaMessage = reSend('@evil.example/x')
    seed(t.store, 'EXP3', 'imageMessage', image)
    expect(errorOf(await getMedia(t, 'EXP3'))).toMatch(/no safe location/)
    expect(asked).not.toContain('@evil.example/x')
  })

  it('expired again after the re-send: one re-send only, and a clear refusal', async () => {
    vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const t = await setup({
      downloadMedia: downloadPort(async () => {
        throw gone()
      }),
    })
    const resent = reSend()
    t.sock.updateMediaMessage = resent
    seed(t.store, 'EXP4', 'imageMessage', image)
    expect(errorOf(await getMedia(t, 'EXP4'))).toMatch(/expired and WhatsApp did not send it again/)
    expect(resent).toHaveBeenCalledTimes(1)
  })

  it('when WhatsApp refuses the re-send, the caller gets the clear refusal and never the socket error', async () => {
    vi.spyOn(readLimiter, 'take').mockImplementation(() => undefined)
    const t = await setup({ downloadMedia: serving([]) })
    t.sock.updateMediaMessage = vi.fn(async () => {
      throw new Error('SECRET-SOCKET-DETAIL')
    })
    seed(t.store, 'EXP5', 'imageMessage', image)
    const r = await getMedia(t, 'EXP5')
    expect(errorOf(r)).toMatch(/did not send it again/)
    expect(JSON.stringify(r.content)).not.toContain('SECRET-SOCKET-DETAIL')
  })
})

describe('isExpiredMediaError: only an HTTP 404 or 410 means the media has expired', () => {
  it.each<[string, unknown, boolean]>([
    ['HTTP 410 on the error output, where the download raises it', { output: { statusCode: 410 } }, true],
    ['HTTP 404 on the error output', { output: { statusCode: 404 } }, true],
    ['a status field of 410', { status: 410 }, true],
    ['HTTP 500', { output: { statusCode: 500 } }, false],
    ['a plain error', new Error('socket hang up'), false],
    ['nothing at all', undefined, false],
  ])('%s', (_name, err, expected) => {
    expect(isExpiredMediaError(err)).toBe(expected)
  })
})

describe('downloadPort re-sends expired media only when it is allowed', () => {
  const wamsg = (directPath: string) => ({ key: { remoteJid: ALICE_PN, id: 'U1', fromMe: false }, message: { imageMessage: { ...image, directPath } } })

  it('rethrows a failure that is not an expiry, and asks for no re-send', async () => {
    const sock = { updateMediaMessage: vi.fn() }
    const port = downloadPort(async () => {
      throw new Error('socket hang up')
    })
    await expect(port(wamsg(DIRECT), sock as any, { allowReupload: true })).rejects.toThrow('socket hang up')
    expect(sock.updateMediaMessage).not.toHaveBeenCalled()
  })

  it('without allowReupload, an expired link is a MediaExpiredError and no re-send is asked', async () => {
    const sock = { updateMediaMessage: vi.fn() }
    const port = downloadPort(async () => {
      throw gone()
    })
    await expect(port(wamsg(DIRECT), sock as any, { allowReupload: false })).rejects.toBeInstanceOf(MediaExpiredError)
    expect(sock.updateMediaMessage).not.toHaveBeenCalled()
  })

  it('with allowReupload, the re-sent message is downloaded once, from its new link', async () => {
    const asked: string[] = []
    const port = serving(asked, Buffer.from('fresh'))
    const sock = { updateMediaMessage: reSend() }
    expect((await port(wamsg(DIRECT), sock as any, { allowReupload: true })).toString()).toBe('fresh')
    expect(sock.updateMediaMessage).toHaveBeenCalledTimes(1)
    expect(asked[asked.length - 1]).toBe(FRESH)
  })
})

describe('send_media replies to one stored message of the same chat', () => {
  it('quotes the stored message, with its key and its text, read from the database', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    new Ingestor(t.store).onMessages([msg(ALICE_PN, 'RQ1', 'olha isto', Math.floor(T0 / 1000))])
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', reply_to: 'RQ1' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls[0]!.options).toEqual({ quoted: { key: { remoteJid: ALICE_PN, id: 'RQ1', fromMe: false }, message: { conversation: 'olha isto' } } })
  })

  it('quotes an empty text for a media message that has no caption', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    seed(t.store, 'RQ2', 'imageMessage', image)
    const r = await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', reply_to: 'RQ2' })
    expect(r.isError, errorOf(r)).toBe(false)
    expect(t.sock.sendCalls[0]!.options).toEqual({ quoted: { key: { remoteJid: ALICE_PN, id: 'RQ2', fromMe: false }, message: { conversation: '' } } })
  })

  it('sends no options when reply_to is not given', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    expect((await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png' })).isError).toBe(false)
    expect(t.sock.sendCalls[0]!.options).toBeUndefined()
  })

  it('refuses a reply to a message of another chat or a deleted one, and sends nothing', async () => {
    const t = await setup()
    fs.writeFileSync(path.join(t.outboxDir, 'tela.png'), PNG)
    seed(t.store, 'RQ3', 'imageMessage', image, { chat: BOB_PN })
    seed(t.store, 'RQ4', 'imageMessage', image)
    t.store.markDeleted(ALICE_PN, 'RQ4')
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', reply_to: 'RQ3' }))).toMatch(/not found in this chat/)
    expect(errorOf(await call(t.client, 'send_media', { to: ALICE, kind: 'image', file: 'tela.png', reply_to: 'RQ4' }))).toMatch(/deleted/)
    expect(t.sock.sendCalls).toEqual([])
  })
})
