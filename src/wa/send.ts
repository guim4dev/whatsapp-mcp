import type { Store } from '../db.js'

export class SendBlocked extends Error {
  constructor(
    readonly reason: 'disabled' | 'not_allowlisted' | 'rate_minute' | 'rate_hour' | 'rate_day' | 'invalid' | 'busy',
    message: string,
  ) {
    super(message)
  }
}

export const MAX_TEXT = 4096
const PN_SERVER = '@s.whatsapp.net'

/**
 * Canonical individual phone-number jid, or null.
 * Accepts digits (with +, spaces, dashes, parentheses) or "<digits>@s.whatsapp.net".
 * LIDs, groups, broadcasts, newsletters, names and device suffixes are rejected on purpose:
 * the send policy works on one namespace only, so no alias resolution is needed to authorise.
 */
export function canonicalPn(target: string): string | null {
  const t = target.trim()
  let digits: string
  if (t.includes('@')) {
    if (!t.endsWith(PN_SERVER)) return null
    const user = t.slice(0, -PN_SERVER.length)
    if (!/^\d+$/.test(user)) return null
    digits = user
  } else {
    if (!/^[\d\s()+-]+$/.test(t)) return null
    digits = t.replace(/\D/g, '')
  }
  if (digits.length < 10 || digits.length > 15) return null
  return `${digits}${PN_SERVER}`
}

export type SendGuardOptions = {
  allowSend: boolean
  /** Phone numbers / PN jids, and the explicit keyword "self" for the owner's own chat. */
  allowlist: string[]
  perMinute: number
  perHour: number
  perDay: number
  now?: () => number
}

/**
 * Policy for send_message. Every check must pass:
 * 1. ALLOW_SEND is on.
 * 2. The target is an individual phone-number jid that is on SEND_ALLOWLIST, or is the pinned
 *    account's own number and SEND_ALLOWLIST contains "self".
 * 3. Rate limits per minute, hour and day, consumed atomically before the send and persisted in
 *    the database (restarts do not reset them; a lost reply still counts and is never retried).
 * 4. One send at a time.
 */
export class SendGuard {
  private readonly allow: Set<string>
  private readonly allowSelf: boolean
  private busy = false

  constructor(
    private readonly store: Store,
    private readonly opts: SendGuardOptions,
  ) {
    this.allowSelf = opts.allowlist.some((a) => a.trim().toLowerCase() === 'self')
    this.allow = new Set(
      opts.allowlist
        .filter((a) => a.trim().toLowerCase() !== 'self')
        .map(canonicalPn)
        .filter((j): j is string => !!j),
    )
  }

  get enabled(): boolean {
    return this.opts.allowSend
  }

  private now(): number {
    return Math.floor((this.opts.now ?? Date.now)() / 1000)
  }

  /** Returns the canonical jid to send to, or throws SendBlocked. Pure check: consumes nothing. */
  check(target: string, text: string): string {
    if (!this.opts.allowSend) {
      throw new SendBlocked('disabled', 'Sending is disabled on this server (ALLOW_SEND=false). Only the owner can enable it.')
    }
    if (!text || !text.trim()) throw new SendBlocked('invalid', 'text is empty')
    if (text.length > MAX_TEXT) throw new SendBlocked('invalid', `text is longer than ${MAX_TEXT} characters`)
    const jid = canonicalPn(target)
    if (!jid) {
      throw new SendBlocked('invalid', 'target must be one phone number with country code (or <digits>@s.whatsapp.net); groups, LIDs and names are not accepted')
    }
    const own = this.store.getMeta('account_pn')
    const isSelf = own !== null && own === jid
    if (!(this.allow.has(jid) || (isSelf && this.allowSelf))) {
      throw new SendBlocked('not_allowlisted', 'target is not on SEND_ALLOWLIST')
    }
    const now = this.now()
    if (this.store.sendsSince(now - 60) >= this.opts.perMinute) {
      throw new SendBlocked('rate_minute', `rate limit: at most ${this.opts.perMinute} messages per minute`)
    }
    if (this.store.sendsSince(now - 3600) >= this.opts.perHour) {
      throw new SendBlocked('rate_hour', `rate limit: at most ${this.opts.perHour} messages per hour`)
    }
    if (this.store.sendsSince(now - 86_400) >= this.opts.perDay) {
      throw new SendBlocked('rate_day', `rate limit: at most ${this.opts.perDay} messages per day`)
    }
    return jid
  }

  /**
   * Runs one send under the policy: check + consume (one synchronous step, so concurrent calls
   * cannot both pass), wait the human delay, re-check that sending is still allowed, then send.
   */
  async run<T>(target: string, text: string, delayMs: number, sleep: (ms: number) => Promise<void>, doSend: (jid: string) => Promise<T>): Promise<{ jid: string; result: T }> {
    if (this.busy) throw new SendBlocked('busy', 'another message is being sent; try again in a few seconds')
    const jid = this.check(target, text)
    this.store.recordSend(jid, this.now())
    this.busy = true
    try {
      await sleep(delayMs)
      if (!this.opts.allowSend) throw new SendBlocked('disabled', 'sending was disabled')
      return { jid, result: await doSend(jid) }
    } finally {
      this.busy = false
    }
  }
}

/** Small random delay (1–4 s) before each send, so automated sends do not look robotic. */
export function humanDelayMs(random = Math.random): number {
  return 1000 + Math.floor(random() * 3000)
}
