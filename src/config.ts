import path from 'node:path'

export type Config = {
  token: string
  linkToken: string
  publicHost: string | null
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
}

export const MIN_TOKEN_LENGTH = 32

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
  const dataDir = env.DATA_DIR || '/data'
  return {
    token,
    linkToken,
    publicHost: env.PUBLIC_HOST?.trim().toLowerCase() || null,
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
    retentionDays: intEnv(env, 'RETENTION_DAYS', 0),
    timeZone: env.TZ_OUT || 'America/Sao_Paulo',
    logLevel: env.LOG_LEVEL || 'info',
    trustProxy: boolEnv(env, 'TRUST_PROXY', true),
  }
}
