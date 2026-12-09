import { describe, expect, it } from 'vitest'
import type { WAContent } from '../src/wa/connection.js'

describe('WAContent', () => {
  it('has no URL or path form for media: the type refuses them at compile time', () => {
    // @ts-expect-error media is a Buffer, never a { url } object
    const byUrl: WAContent = { image: { url: '/etc/passwd' }, mimetype: 'image/png' }
    // @ts-expect-error media is a Buffer, never a path string
    const byPath: WAContent = { document: '/etc/passwd', mimetype: 'application/pdf' }
    expect(byUrl && byPath).toBeTruthy()
  })
})
