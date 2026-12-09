import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

const base = { MCP_TOKEN: 'm'.repeat(40), LINK_TOKEN: 'l'.repeat(40), TRUST_PROXY: 'false' }

describe('media and group admin settings', () => {
  it('defaults: 20 MiB media limit, 5 MiB inline limit, group admin off', () => {
    const c = loadConfig(base)
    expect(c.mediaMaxBytes).toBe(20_971_520)
    expect(c.mediaInlineMaxBytes).toBe(5_242_880)
    expect(c.allowGroupAdmin).toBe(false)
  })

  it('reads MEDIA_MAX_BYTES, MEDIA_INLINE_MAX_BYTES and ALLOW_GROUP_ADMIN', () => {
    const c = loadConfig({ ...base, MEDIA_MAX_BYTES: '1000', MEDIA_INLINE_MAX_BYTES: '500', ALLOW_GROUP_ADMIN: 'true' })
    expect(c.mediaMaxBytes).toBe(1000)
    expect(c.mediaInlineMaxBytes).toBe(500)
    expect(c.allowGroupAdmin).toBe(true)
  })

  it('refuses a negative or non-integer media limit', () => {
    expect(() => loadConfig({ ...base, MEDIA_MAX_BYTES: '-1' })).toThrow(/MEDIA_MAX_BYTES must be a non-negative integer/)
    expect(() => loadConfig({ ...base, MEDIA_INLINE_MAX_BYTES: '1.5' })).toThrow(/MEDIA_INLINE_MAX_BYTES must be a non-negative integer/)
  })
})
