import fs from 'node:fs'
import path from 'node:path'
import type { Logger } from 'pino'
import { HealthMonitor, PostReconnectThrottle, RateLimiter, TimelockGuard, WarmUp } from 'baileys-antiban'
import { SendBlocked } from './send.js'

/*
 * Adapter for baileys-antiban 3.8.1. The ONLY file in src/ that imports the package, and only these five names.
 * Defensive use only: no proxy, webhook, presence, fingerprint or fetch, and no file outside statePath.
 */

const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 3_600_000
/** A persisted event later than now + this tolerance is a clock error: it is discarded. */
const FUTURE_TOLERANCE_MS = 2 * MINUTE
const MAX_CHATS = 5_000
/** Longest pacing wait accepted. Pacing needs at most about 11 s with the 3.8.1 defaults. A longer wait is a rate window (per minute or hour): it blocks instead of holding the request. */
const MAX_PACING_WAIT_MS = 15 * SECOND
const HIGH_SCORE = 40
const BAD_KINDS = ['disconnect', 'forbidden', 'loggedOut', 'messageFailed', 'timelock'] as const

export type BadKind = (typeof BAD_KINDS)[number]
export type BadEvent = { t: BadKind; at: number }
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'
type WarmUpState = ReturnType<WarmUp['exportState']>

export function levelOf(score: number): RiskLevel {
  if (score >= 80) return 'critical'
  if (score >= HIGH_SCORE) return 'high'
  if (score >= 15) return 'medium'
  return 'low'
}

/**
 * Score of the bad events, with the weights, the one-hour window and the decay of baileys-antiban 3.8.1
 * (health.js getStatus). The decay runs from the most recent bad event of any kind: a severe one (403, 401)
 * costs 2 points a minute, the others 5. Computed from the stored timestamps, so a restart keeps the same value.
 */
export function scoreAt(events: readonly BadEvent[], now: number): number {
  const hour = events.filter((e) => now - e.at < HOUR)
  const count = (t: BadKind) => hour.filter((e) => e.t === t).length
  let score = 0
  const forbidden = count('forbidden')
  if (forbidden > 0) score += 40 * forbidden
  if (count('loggedOut') > 0) score += 60
  if (count('timelock') > 0) score += 25
  if (count('disconnect') >= 3) score += 30
  if (count('messageFailed') >= 5) score += 20
  score = Math.min(100, score)
  let last: BadEvent | null = null
  for (const e of events) if (!last || e.at >= last.at) last = e
  if (last) {
    const severe = last.t === 'forbidden' || last.t === 'loggedOut'
    const minutes = Math.max(0, now - last.at) / MINUTE
    score = Math.max(0, score - Math.floor(minutes * (severe ? 2 : 5)))
  }
  return score
}

type Persisted = { events: BadEvent[]; heldUntil: number | null; warmup: WarmUpState | null; chats: string[] }

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** Checks the file shape. Throws on anything unexpected: the caller then starts with zero risk. */
function parseState(value: unknown): Persisted {
  if (!isRecord(value) || value.v !== 1) throw new Error('state version')
  const { events: rawEvents, chats: rawChats, held_until: rawHeld, warmup: rawWarmup } = value
  if (!Array.isArray(rawEvents) || !Array.isArray(rawChats)) throw new Error('state lists')
  const events = rawEvents.map((e): BadEvent => {
    if (!isRecord(e) || !isNum(e.at) || !(BAD_KINDS as readonly unknown[]).includes(e.t)) throw new Error('event')
    return { t: e.t as BadKind, at: e.at }
  })
  const chats = rawChats.map((c): string => {
    if (typeof c !== 'string') throw new Error('chat')
    return c
  })
  if (rawHeld !== null && rawHeld !== undefined && !isNum(rawHeld)) throw new Error('held_until')
  let warmup: WarmUpState | null = null
  if (rawWarmup !== null && rawWarmup !== undefined) {
    if (!isRecord(rawWarmup) || !isNum(rawWarmup.startedAt) || !isNum(rawWarmup.lastActiveAt) ||
        typeof rawWarmup.graduated !== 'boolean' || !Array.isArray(rawWarmup.dailyCounts) || !rawWarmup.dailyCounts.every(isNum)) {
      throw new Error('warmup')
    }
    warmup = {
      startedAt: rawWarmup.startedAt,
      lastActiveAt: rawWarmup.lastActiveAt,
      dailyCounts: rawWarmup.dailyCounts,
      graduated: rawWarmup.graduated,
    }
  }
  return { events, heldUntil: isNum(rawHeld) ? rawHeld : null, warmup, chats }
}

function is463(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { status?: unknown; code?: unknown; output?: { statusCode?: unknown } }
  return e.status === 463 || e.code === 463 || e.output?.statusCode === 463
}

export type AntiBanOptions = {
  /** antiban.json. Its directory is the data directory. */
  statePath: string
  /** True only while this process holds the volume lease. The state file is written only then. */
  isOwner: () => boolean
  log: Logger
  now?: () => number
}

/** Status for whatsapp_status. Numbers and flags only: no JID, no phone number, no text, no reasons. */
export type AntiBanStatus = {
  risk: RiskLevel
  score: number
  disconnects_last_hour: number
  failed_last_hour: number
  reconnect_held: boolean
  send_throttled: boolean
  timelocked: boolean
  warmup: { phase: string; day: number; total_days: number; today_limit: number; today_sent: number }
}

export class AntiBanGuard {
  private readonly health = new HealthMonitor()
  private readonly throttle = new PostReconnectThrottle({ enabled: true })
  private readonly limiter = new RateLimiter()
  private readonly timelock = new TimelockGuard()
  private warmup = new WarmUp()
  /** Bad events of the last hour, with their original timestamps (persisted). */
  private events: BadEvent[] = []
  /** Hold deadline computed when the state was saved; never later than one hour after the load. */
  private heldUntil: number | null = null
  private readonly chats = new Set<string>()
  private readonly clock: () => number

  constructor(private readonly opts: AntiBanOptions) {
    this.clock = opts.now ?? (() => Date.now())
  }

  /** Reads antiban.json. Call once, after the volume lease is held and before the connection starts. */
  load(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.opts.statePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.opts.log.warn({ err }, 'antiban_state_invalid')
      return
    }
    try {
      const state = parseState(JSON.parse(raw))
      const now = this.clock()
      this.events = state.events.filter((e) => e.at <= now + FUTURE_TOLERANCE_MS && now - e.at < HOUR)
      this.heldUntil = state.heldUntil === null ? null : Math.min(state.heldUntil, now + HOUR)
      if (this.heldUntil !== null && this.heldUntil <= now) this.heldUntil = null
      this.warmup = state.warmup ? new WarmUp(undefined, state.warmup) : new WarmUp()
      for (const jid of state.chats) this.chats.add(jid)
      this.limiter.restoreKnownChats(state.chats)
      this.timelock.registerKnownChats(state.chats)
    } catch (err) {
      this.opts.log.warn({ err }, 'antiban_state_invalid')
      this.reset()
    }
  }

  private reset(): void {
    this.events = []
    this.heldUntil = null
    this.warmup = new WarmUp()
    this.chats.clear()
  }

  onDisconnect(code: number | undefined): void {
    // A restart after pairing (515) and a normal close (428) are not bad disconnects.
    if (code === 515 || code === 428) return
    const t: BadKind = code === 403 ? 'forbidden' : code === 401 ? 'loggedOut' : 'disconnect'
    this.health.recordDisconnect(String(code ?? 'closed'))
    this.addEvents([{ t, at: this.clock() }])
  }

  onOpen(): void {
    this.throttle.onReconnect()
    this.health.recordReconnect()
  }

  reconnectHint(code: number | undefined): number {
    switch (code) {
      case 412:
        return 30_000
      case 429:
        return 300_000
      case 503:
        return 60_000
      default:
        return 0
    }
  }

  /** True while the effective risk is high or critical, or while a saved hold deadline has not passed. */
  riskHigh(): boolean {
    const now = this.clock()
    if (this.heldUntil !== null && now < this.heldUntil) return true
    return this.assess(now).score >= HIGH_SCORE
  }

  /** Effective risk: the higher of the stored events (original timestamps) and the live HealthMonitor. */
  private assess(now: number): { score: number; risk: RiskLevel } {
    const score = Math.max(scoreAt(this.events, now), this.health.getStatus().score)
    return { score, risk: levelOf(score) }
  }

  /** Returns the delay (ms) the send must wait, or throws SendBlocked. Consumes nothing except the throttle window. */
  async beforeSend(jid: string, text: string): Promise<number> {
    if (this.riskHigh()) throw new SendBlocked('risk', 'sending is paused: WhatsApp risk is high')
    if (!this.throttle.beforeSend().allowed) throw new SendBlocked('throttled', 'sending is throttled after a reconnect')
    if (!this.timelock.canSend(jid).allowed) throw new SendBlocked('timelock', 'reachout timelock: new contacts are blocked')
    if (!this.warmup.canSend()) throw new SendBlocked('warmup', 'daily warm-up limit reached')
    const delay = await this.limiter.getDelay(jid, text)
    if (delay < 0) throw new SendBlocked('throttled', 'rate limit: message blocked')
    if (delay > MAX_PACING_WAIT_MS) throw new SendBlocked('throttled', 'rate limit window is full: try again later')
    return delay
  }

  afterSend(jid: string, text: string): void {
    this.limiter.record(jid, text)
    this.warmup.record()
    this.timelock.registerKnownChat(jid)
    this.chats.add(jid)
    this.persist()
  }

  onSendError(err: unknown): void {
    this.health.recordMessageFailed()
    const batch: BadEvent[] = [{ t: 'messageFailed', at: this.clock() }]
    if (is463(err)) {
      this.timelock.record463Error()
      this.health.recordReachoutTimelock()
      batch.push({ t: 'timelock', at: this.clock() })
    }
    this.addEvents(batch)
  }

  status(reconnectHeld: boolean): AntiBanStatus {
    const now = this.clock()
    const a = this.assess(now)
    const inHour = (t: BadKind) => this.events.filter((e) => e.t === t && now - e.at < HOUR).length
    const w = this.warmup.getStatus()
    return {
      risk: a.risk,
      score: a.score,
      disconnects_last_hour: inHour('disconnect'),
      failed_last_hour: inHour('messageFailed'),
      reconnect_held: reconnectHeld,
      send_throttled: this.throttle.getStats().isThrottled,
      timelocked: this.timelock.isTimelocked(),
      warmup: { phase: w.phase, day: w.day, total_days: w.totalDays, today_limit: w.todayLimit, today_sent: w.todaySent },
    }
  }

  private addEvents(batch: BadEvent[]): void {
    this.events.push(...batch)
    this.persist()
  }

  /** Keeps the events of the last hour, dropping those from the future (clock error). */
  private prune(now: number): void {
    this.events = this.events.filter((e) => e.at <= now + FUTURE_TOLERANCE_MS && now - e.at < HOUR)
  }

  /** First second at which the stored events stop being high risk; null when they are not high now. */
  private holdEnd(now: number): number | null {
    if (scoreAt(this.events, now) < HIGH_SCORE) return null
    for (let t = now + SECOND; t <= now + HOUR; t += SECOND) {
      if (scoreAt(this.events, t) < HIGH_SCORE) return t
    }
    return now + HOUR
  }

  /** Atomic write, mode 600, only while this process owns the volume. A failed write is logged, never thrown. */
  private persist(): void {
    if (!this.opts.isOwner()) return
    const now = this.clock()
    this.prune(now)
    this.heldUntil = this.holdEnd(now)
    const state = {
      v: 1,
      risk: this.assess(now).risk,
      held_until: this.heldUntil,
      events: this.events,
      warmup: this.warmup.exportState(),
      chats: [...this.chats].slice(-MAX_CHATS),
    }
    try {
      fs.mkdirSync(path.dirname(this.opts.statePath), { recursive: true, mode: 0o700 })
      const tmp = `${this.opts.statePath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
      fs.chmodSync(tmp, 0o600)
      fs.renameSync(tmp, this.opts.statePath)
    } catch (err) {
      this.opts.log.error({ err }, 'antiban_state_failed')
    }
  }
}
