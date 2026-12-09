import type { Store } from '../db.js'

export class SendBlocked extends Error {
  constructor(
    readonly reason: 'disabled' | 'not_allowlisted' | 'rate_minute' | 'rate_hour' | 'rate_day' | 'invalid' | 'busy' | 'stale' | 'lease' | 'risk' | 'throttled' | 'timelock' | 'warmup',
    message: string,
  ) {
    super(message)
  }
}

export const MAX_TEXT = 4096
/** Media captions have their own limit, shorter than a text message. */
export const MAX_CAPTION = 1024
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

const GROUP_JID = /^\d{5,25}(-\d{5,15})?@g\.us$/

/**
 * Exact group jid ("<digits>@g.us" or "<creator>-<timestamp>@g.us"), or null. Names are never resolved.
 * A group is a send target only when its exact jid is on SEND_ALLOWLIST.
 */
export function canonicalGroup(target: string): string | null {
  const t = target.trim()
  return GROUP_JID.test(t) ? t : null
}

/** Canonical send target: one individual phone number or one exact group jid. */
export function canonicalTarget(target: string): string | null {
  return canonicalPn(target) ?? canonicalGroup(target)
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us')
}

/**
 * Kinds of write the guard admits. Every kind spends the same persisted quota as a text send.
 * Only "media" has a caption: its text is checked against MAX_CAPTION, every other text against MAX_TEXT.
 */
export type WriteKind = 'text' | 'media' | 'reaction' | 'edit' | 'delete' | 'forward' | 'poll' | 'location' | 'contact' | 'read' | 'presence' | 'chat_state' | 'group_admin'

/** One write: its kind, and its text (message text or media caption) when it has one. */
export type WriteOpts = { kind: WriteKind; text?: string }

export type SendGuardOptions = {
  allowSend: boolean
  /** Phone numbers / PN jids, exact group jids, the keyword "self" for the owner's own chat, and "*" for any valid target. */
  allowlist: string[]
  perMinute: number
  perHour: number
  perDay: number
  now?: () => number
  /** True while this process holds the single-owner lease of the data volume. */
  isOwner?: () => boolean
}

/** What the guard needs from the connection to bind a send to the verified link. */
export type LinkBinding<B> = {
  binding: () => B | null
  stillBound: (b: B) => boolean
}

/**
 * Policy for every write (send_message, send_image and the tools that follow them). Every check must pass:
 * 1. ALLOW_SEND is on.
 * 2. The target is an individual phone-number jid or an exact group jid that is on SEND_ALLOWLIST,
 *    or is the pinned account's own number and SEND_ALLOWLIST contains "self",
 *    or SEND_ALLOWLIST contains "*" (any valid target).
 * 3. Rate limits per minute, hour and day, consumed atomically before the send and persisted in
 *    the database (restarts do not reset them; a lost reply still counts and is never retried).
 * 4. One write at a time.
 */
export class SendGuard {
  private readonly allow: Set<string>
  private readonly allowSelf: boolean
  private readonly allowAll: boolean
  private busy = false

  constructor(
    private readonly store: Store,
    private readonly opts: SendGuardOptions,
  ) {
    this.allowSelf = opts.allowlist.some((a) => a.trim().toLowerCase() === 'self')
    this.allowAll = opts.allowlist.some((a) => a.trim() === '*')
    this.allow = new Set(
      opts.allowlist
        .filter((a) => a.trim().toLowerCase() !== 'self' && a.trim() !== '*')
        .map(canonicalTarget)
        .filter((j): j is string => !!j),
    )
  }

  get enabled(): boolean {
    return this.opts.allowSend
  }

  private now(): number {
    return Math.floor((this.opts.now ?? Date.now)() / 1000)
  }

  private requireEnabled(): void {
    if (!this.opts.allowSend) {
      throw new SendBlocked('disabled', 'Sending is disabled on this server (ALLOW_SEND=false). Only the owner can enable it.')
    }
  }

  /** Text rule of one write: when there is text, it must not be blank and must fit the limit. */
  private checkText(text: string | undefined, limit: number, label: string): void {
    if (text === undefined) return
    if (!text.trim()) throw new SendBlocked('invalid', `${label} is empty`)
    if (text.length > limit) throw new SendBlocked('invalid', `${label} is longer than ${limit} characters`)
  }

  /**
   * Target policy only: ALLOW_SEND, one canonical target, and the allowlist. It reads no text,
   * so writes without text use it too. Pure check: consumes nothing.
   */
  checkTarget(target: string): string {
    this.requireEnabled()
    const jid = canonicalTarget(target)
    if (!jid) {
      throw new SendBlocked('invalid', 'target must be one phone number with country code (or <digits>@s.whatsapp.net) or one exact group jid (<digits>@g.us); LIDs and names are not accepted')
    }
    const own = this.store.getMeta('account_pn')
    const isSelf = own !== null && own === jid
    if (!(this.allowAll || this.allow.has(jid) || (isSelf && this.allowSelf))) {
      throw new SendBlocked('not_allowlisted', 'target is not on SEND_ALLOWLIST')
    }
    return jid
  }

  /** Policy of one write: ALLOW_SEND, its text or caption limit, then the target. Pure check: consumes nothing. */
  checkWrite(target: string, write: WriteOpts): string {
    this.requireEnabled()
    if (write.kind === 'media') this.checkText(write.text, MAX_CAPTION, 'caption')
    else this.checkText(write.text, MAX_TEXT, 'text')
    return this.checkTarget(target)
  }

  /** Returns the canonical jid to send a text to, or throws SendBlocked. Pure check: consumes nothing. */
  check(target: string, text: string): string {
    return this.checkWrite(target, { kind: 'text', text })
  }

  /**
   * Runs one write under the policy:
   * 1. policy check (pure): ALLOW_SEND, the text or caption limit, and the target;
   * 2. the link must be verified for the pinned account; this process must own the data volume;
   * 3. quota admission in one database write transaction (cannot be double-spent by another
   *    connection or process); a lost reply still counts and is never retried;
   * 4. human delay; then the SAME verified link (generation + account) and ALLOW_SEND are re-checked;
   * 5. the write. One write at a time per process.
   */
  async run<B, T>(target: string, write: WriteOpts, link: LinkBinding<B>, delayMs: number, sleep: (ms: number) => Promise<void>, doSend: (jid: string) => Promise<T>): Promise<{ jid: string; result: T }> {
    if (this.busy) throw new SendBlocked('busy', 'another message is being sent; try again in a few seconds')
    const jid = this.checkWrite(target, write)
    if (this.opts.isOwner && !this.opts.isOwner()) throw new SendBlocked('lease', 'this instance does not own the data volume; try again shortly')
    const bound = link.binding()
    if (!bound) throw new SendBlocked('stale', 'WhatsApp is not connected with the verified account')
    this.busy = true
    try {
      const refused = this.store.admitSend(jid, this.now(), { perMinute: this.opts.perMinute, perHour: this.opts.perHour, perDay: this.opts.perDay })
      if (refused) {
        const limit = refused === 'rate_minute' ? `${this.opts.perMinute} per minute` : refused === 'rate_hour' ? `${this.opts.perHour} per hour` : `${this.opts.perDay} per day`
        throw new SendBlocked(refused, `rate limit: at most ${limit}`)
      }
      await sleep(delayMs)
      if (!this.opts.allowSend) throw new SendBlocked('disabled', 'sending was disabled')
      if (!link.stillBound(bound)) throw new SendBlocked('stale', 'the WhatsApp link changed while waiting; message not sent')
      if (this.opts.isOwner && !this.opts.isOwner()) throw new SendBlocked('lease', 'this instance lost ownership of the data volume; message not sent')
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
