import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokenMatches(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected))
}

/** Extracts the presented secret from "Bearer <t>" or "Basic base64(user:<t>)". */
export function presentedSecret(header: string | undefined, allowBasic: boolean): string | null {
  if (!header) return null
  const [scheme, value] = header.split(/\s+/, 2)
  if (!scheme || !value) return null
  if (scheme.toLowerCase() === 'bearer') return value.trim()
  if (allowBasic && scheme.toLowerCase() === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    const i = decoded.indexOf(':')
    return i >= 0 ? decoded.slice(i + 1) : null
  }
  return null
}

/**
 * Client IP. Only called with trustProxy=true after the proxy secret was verified. Our nginx template
 * overwrites X-Forwarded-For with $remote_addr (one value); taking the LAST entry also stays correct if a
 * proxy ever appends instead (the appended value is the one the proxy saw).
 */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for']
    const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff
    const last = raw?.split(',').map((s) => s.trim()).filter(Boolean).pop()
    if (last) return last
  }
  return req.socket.remoteAddress ?? 'unknown'
}

/** Per-IP failure limiter: after `max` failures inside `windowMs`, the IP is refused until the window passes. */
export class FailureLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly max = 10,
    private readonly windowMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  private recent(ip: string): number[] {
    const cutoff = this.now() - this.windowMs
    const list = (this.hits.get(ip) ?? []).filter((t) => t > cutoff)
    if (list.length) this.hits.set(ip, list)
    else this.hits.delete(ip)
    return list
  }

  blocked(ip: string): boolean {
    return this.recent(ip).length >= this.max
  }

  fail(ip: string): void {
    const list = this.recent(ip)
    list.push(this.now())
    this.hits.set(ip, list)
    if (this.hits.size > 10_000) {
      // bound memory: drop the oldest entry
      const first = this.hits.keys().next().value
      if (first !== undefined) this.hits.delete(first)
    }
  }
}

/** CSRF token for the /link pairing form: derived from the server token, never reveals it. */
export function csrfToken(serverToken: string): string {
  return createHmac('sha256', serverToken).update('link-pair-form').digest('hex').slice(0, 32)
}
