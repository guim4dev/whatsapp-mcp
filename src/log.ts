import pino, { type DestinationStream, type Logger } from 'pino'

/**
 * Logging contract: closed lists, not patterns.
 * - Every line is `evt` (one of EVENTS) plus fields from the known field sets.
 * - Each string field has its own closed set of values; anything else becomes "other".
 * - Numeric fields keep finite numbers only.
 * - Error objects become `errType`, itself one of ERROR_TYPES (else "other").
 * - Free text and interpolation arguments are dropped.
 * So no jid, number, QR, pairing code, header, token, name, message body or exception text can reach the log,
 * whatever code (ours or a library's) produced the value.
 */
export const EVENTS = new Set([
  'listening',
  'shutting_down',
  'retention_prune',
  'unauthorized',
  'forbidden',
  'request_failed',
  'waiting_for_link_window',
  'link_window_opened',
  'link_window_closed',
  'link_window_requested',
  'pairing_code_issued',
  'whatsapp_open',
  'whatsapp_closed',
  'backlog_done',
  'backlog_stalled',
  'whatsapp_start_failed',
  'identity_missing',
  'pairing_unconfirmed',
  'provisional_discarded',
  'not_owner',
  'account_mismatch',
  'refused_cleanup_failed',
  'refused_logout_failed',
  'creds_save_failed',
  'auth_revoke_failed',
  'auth_gc_failed',
  'auth_key_write_failed',
  'reconnect_failed',
  'stale_connect_failed',
  'group_refresh_failed',
  'reconnect_held',
  'antiban_state_invalid',
  'antiban_state_failed',
  'history_chunk_stored',
  'ingest_failed',
  'ingest_buffer_overflow',
  'baileys_log',
  'lease_waiting',
  'lease_acquired',
  'lease_lost',
  'send_ok',
  'send_refused',
  'uncaught_exception',
  'stray_output',
  'unhandled_rejection',
])

const ENUMS: Record<string, Set<string>> = {
  evt: EVENTS,
  state: new Set(['awaiting_link', 'connecting', 'open', 'logged_out']),
  host: new Set(['127.0.0.1', 'localhost', '0.0.0.0', '::1', '::']),
  action: new Set(['reconnect', 'restart', 'relink', 'stop', 'refuse', 'expired', 'linked', 'stopped']),
  route: new Set(['/healthz', '/mcp', '/link', '/link/open', '/link/pair', 'other']),
  method: new Set(['GET', 'POST', 'DELETE', 'HEAD', 'other']),
  mod: new Set(['baileys', 'console', 'stdout', 'stderr', 'warning']),
  signal: new Set(['SIGTERM', 'SIGINT']),
  reason: new Set(['proxy', 'https', 'host', 'origin', 'fetch_site', 'csrf', 'disabled', 'not_allowlisted', 'rate_minute', 'rate_hour', 'rate_day', 'invalid', 'busy', 'stale', 'lease', 'risk', 'throttled', 'timelock', 'warmup']),
  event: new Set(['history', 'upsert', 'update', 'delete', 'chats.upsert', 'chats.update', 'chats.delete', 'contacts.upsert', 'contacts.update', 'lid', 'groups.upsert', 'groups.update']),
}

export const ERROR_TYPES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AbortError', 'SendBlocked', 'LinkError', 'Boom', 'other'])

const NUMBERS = new Set(['code', 'status', 'port', 'count', 'chats', 'contacts', 'messages', 'groups', 'removed', 'attempt', 'delayMs'])
const BOOLEANS = new Set(['sendEnabled'])

export function safeRoute(path: string): string {
  return ENUMS.route!.has(path) ? path : 'other'
}

function errType(e: unknown): string {
  if (!(e instanceof Error)) return 'other'
  const name = e.constructor?.name
  return name && ERROR_TYPES.has(name) ? name : 'other'
}

/** Keeps only known fields; every value is checked against its closed set. */
export function strictFields(obj: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!obj) return out
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'err' || k === 'errType') {
      if (v === undefined) continue
      out.errType = typeof v === 'string' ? (ERROR_TYPES.has(v) ? v : 'other') : errType(v)
    } else if (NUMBERS.has(k)) {
      out[k] = typeof v === 'number' && Number.isFinite(v) ? v : null
    } else if (BOOLEANS.has(k)) {
      out[k] = typeof v === 'boolean' ? v : null
    } else if (ENUMS[k]) {
      out[k] = typeof v === 'string' && ENUMS[k]!.has(v) ? v : 'other'
    }
  }
  return out
}

export function createLogger(level = 'info', destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: undefined,
      messageKey: 'evt_msg',
      formatters: {
        log: (obj) => strictFields(obj as Record<string, unknown>),
        bindings: (b) => strictFields((b ?? {}) as Record<string, unknown>),
      },
      hooks: {
        logMethod(args, method) {
          // Only the first object argument survives; the event name must be a known event.
          const first = args[0]
          const obj =
            first instanceof Error ? { err: first } : typeof first === 'object' && first !== null ? { ...(first as object) } : {}
          const evt = typeof first === 'string' ? first : typeof args[1] === 'string' ? args[1] : 'other'
          // Reduce errors here, before pino sees them: pino would copy err.message into the line.
          const { err, ...rest } = obj as Record<string, unknown>
          const clean: Record<string, unknown> = { ...rest, evt }
          if (err !== undefined) clean.errType = errType(err)
          return method.call(this, clean as never)
        },
      },
    },
    destination,
  )
}

/**
 * Logger handed to Baileys. Baileys logs whole protocol nodes, messages and keys at every level,
 * so we never forward its content: only warn/error/fatal become a fixed line with a known error class.
 */
export function baileysLogger(log: Logger): any {
  const make = (): any => {
    const forward = (level: 'warn' | 'error') => (obj: unknown) => {
      const e = obj instanceof Error ? obj : (obj as { err?: unknown })?.err
      log[level]({ mod: 'baileys', err: e instanceof Error ? e : undefined }, 'baileys_log')
    }
    const noop = () => {}
    return {
      level: 'warn',
      child: () => make(),
      trace: noop,
      debug: noop,
      info: noop,
      warn: forward('warn'),
      error: forward('error'),
      fatal: forward('error'),
    }
  }
  return make()
}

/** Masks an id for UI display only (never for logs): "5500000001234@s.whatsapp.net" -> "…1234". */
export function maskJid(value: string | null | undefined): string {
  if (!value) return ''
  const user = (value.split('@')[0] ?? '').split(':')[0] ?? ''
  return `…${user.replace(/\D/g, '').slice(-4)}`
}
