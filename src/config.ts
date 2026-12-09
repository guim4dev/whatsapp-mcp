import path from 'node:path'

export type Config = {
  token: string
  linkToken: string
  /** Shared secret that only the app's nginx adds (X-WA-Proxy-Auth). Required when trustProxy is on. */
  proxySecret: string | null
  publicHost: string | null
  /** Address to listen on (env HOST). Loopback by default: only this machine can connect. */
  host: string
  port: number
  dataDir: string
  authDir: string
  dbPath: string
  allowSend: boolean
  sendAllowlist: string[]
  sendRatePerMinute: number
  sendRatePerHour: number
  sendRatePerDay: number
  retentionDays: number
  timeZone: string
  logLevel: string
  trustProxy: boolean
  mediaMaxBytes: number
  mediaInlineMaxBytes: number
  allowGroupAdmin: boolean
}

export const MIN_TOKEN_LENGTH = 32
export const DEFAULT_MEDIA_MAX_BYTES = 20_971_520
export const DEFAULT_MEDIA_INLINE_MAX_BYTES = 5_242_880

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) throw new Error(`${key} must be a non-negative integer`)
  return n
}

function boolEnv(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]
  if (raw === undefined || raw === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.MCP_TOKEN ?? ''
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`MCP_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters`)
  }
  const linkToken = env.LINK_TOKEN ?? ''
  if (linkToken.length < MIN_TOKEN_LENGTH) {
    throw new Error(`LINK_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters`)
  }
  if (linkToken === token) throw new Error('LINK_TOKEN must differ from MCP_TOKEN')
  const trustProxy = boolEnv(env, 'TRUST_PROXY', true)
  const proxySecret = env.PROXY_SECRET ?? ''
  if (trustProxy) {
    if (proxySecret.length < MIN_TOKEN_LENGTH) throw new Error(`PROXY_SECRET is missing or shorter than ${MIN_TOKEN_LENGTH} characters (required with TRUST_PROXY)`)
    if (proxySecret === token || proxySecret === linkToken) throw new Error('PROXY_SECRET must differ from the other tokens')
    if (!env.PUBLIC_HOST?.trim()) throw new Error('PUBLIC_HOST is required with TRUST_PROXY')
  }
  const dataDir = env.DATA_DIR || '/data'
  return {
    proxySecret: trustProxy ? proxySecret : null,
    token,
    linkToken,
    publicHost: env.PUBLIC_HOST?.trim().toLowerCase() || null,
    host: env.HOST?.trim() || '127.0.0.1',
    port: intEnv(env, 'PORT', 3000),
    dataDir,
    authDir: path.join(dataDir, 'auth'),
    dbPath: path.join(dataDir, 'whatsapp.db'),
    allowSend: boolEnv(env, 'ALLOW_SEND', false),
    sendAllowlist: (env.SEND_ALLOWLIST ?? 'self')
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    sendRatePerMinute: intEnv(env, 'SEND_RATE_PER_MIN', 5),
    sendRatePerHour: intEnv(env, 'SEND_RATE_PER_HOUR', 20),
    sendRatePerDay: intEnv(env, 'SEND_RATE_PER_DAY', 50),
    mediaMaxBytes: intEnv(env, 'MEDIA_MAX_BYTES', DEFAULT_MEDIA_MAX_BYTES),
    mediaInlineMaxBytes: intEnv(env, 'MEDIA_INLINE_MAX_BYTES', DEFAULT_MEDIA_INLINE_MAX_BYTES),
    allowGroupAdmin: boolEnv(env, 'ALLOW_GROUP_ADMIN', false),
    retentionDays: intEnv(env, 'RETENTION_DAYS', 0),
    timeZone: env.TZ_OUT || 'America/Sao_Paulo',
    logLevel: env.LOG_LEVEL || 'info',
    trustProxy,
  }
}
