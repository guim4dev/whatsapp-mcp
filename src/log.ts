import pino, { type DestinationStream, type Logger } from 'pino'

/**
 * Logging contract (allowlist, not blocklist):
 * - every log line is a fixed event code (`evt`) plus fields from ALLOWED_FIELDS;
 * - string values must be short, lowercase "code-like" tokens; anything else is replaced by "[x]";
 * - error objects are reduced to their class name;
 * - the free-text "msg" is always the event code;
 * - no jid, phone number (not even partial), QR, pairing code, header, token or message body is ever logged.
 */
export const ALLOWED_FIELDS = new Set([
  'evt',
  'state',
  'action',
  'code',
  'status',
  'method',
  'route',
  'port',
  'count',
  'chats',
  'contacts',
  'messages',
  'groups',
  'removed',
  'attempt',
  'delayMs',
  'sendEnabled',
  'errType',
  'mod',
  'signal',
])

const SAFE_STRING = /^[A-Za-z0-9_./:-]{0,48}$/
const ROUTES = new Set(['/healthz', '/mcp', '/link', '/link/open', '/link/pair', 'other'])

export function safeRoute(path: string): string {
  return ROUTES.has(path) ? path : 'other'
}

function safeValue(key: string, v: unknown): unknown {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean' || v === null) return v
  if (typeof v === 'string') return SAFE_STRING.test(v) && !/\d{4,}/.test(v) ? v : '[x]'
  if (key === 'errType' && v instanceof Error) return v.name
  return '[x]'
}

/** Keeps only allowlisted fields with safe values. Errors (`err`) become `errType`. */
export function strictFields(obj: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!obj) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'err' && v instanceof Error) {
      out.errType = SAFE_STRING.test(v.name) ? v.name : 'Error'
      continue
    }
    if (ALLOWED_FIELDS.has(k)) out[k] = safeValue(k, v)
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
          // Only the first object argument survives; free-text messages and interpolation args are dropped.
          const first = args[0]
          const obj = typeof first === 'object' && first !== null ? { ...(first as object) } : {}
          const evt = typeof first === 'string' ? first : typeof args[1] === 'string' ? args[1] : 'log'
          const code = SAFE_STRING.test(evt.replace(/ /g, '_')) ? evt.replace(/ /g, '_') : 'log'
          return method.call(this, { ...obj, evt: code } as never)
        },
      },
    },
    destination,
  )
}

/**
 * Logger handed to Baileys. Baileys logs whole protocol nodes, messages and keys at every level,
 * so we never forward its content: only warn/error/fatal become a fixed line with the level and error class.
 */
export function baileysLogger(log: Logger): any {
  const make = (): any => {
    const forward = (level: 'warn' | 'error') => (obj: unknown) => {
      const errType = obj instanceof Error ? obj.name : (obj as { err?: unknown })?.err instanceof Error ? ((obj as { err: Error }).err.name) : undefined
      log[level]({ mod: 'baileys', errType }, 'baileys_log')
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

/** Masks an id for UI display only (never for logs): "5521999991234@s.whatsapp.net" -> "…1234". */
export function maskJid(value: string | null | undefined): string {
  if (!value) return ''
  const user = (value.split('@')[0] ?? '').split(':')[0] ?? ''
  return `…${user.replace(/\D/g, '').slice(-4)}`
}
