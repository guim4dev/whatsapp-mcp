import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import QRCode from 'qrcode'
import type { Logger } from 'pino'
import { maskJid, safeRoute } from '../log.js'
import { NotOwnerError, type LinkState } from '../wa/connection.js'
import { FailureLimiter, clientIp, csrfToken, presentedSecret, tokenMatches } from './auth.js'

export const PROXY_HEADER = 'x-wa-proxy-auth'

export type LinkView = {
  state: LinkState
  qr: string | null
  me: { pn: string | null } | null
  stopped: boolean
  refused: string | null
  linkWindowOpen: boolean
  linkWindowUntil: number | null
  openLinkWindow(): Promise<void>
  requestPairingCode(phone: string): Promise<string>
}

export type HttpDeps = {
  /** Bearer token for /mcp (given to MCP clients). */
  token: string
  /** Separate operator secret for /link (HTTP Basic password). MCP clients never get it. */
  linkToken: string
  /** Expected public host (e.g. whatsapp-mcp.example.com). When set, Host must match and Origin must be https://<host>. */
  publicHost: string | null
  /**
   * Proxy mode (production): the app's own nginx adds `X-WA-Proxy-Auth: <secret>` and overwrites
   * X-Forwarded-For/Proto. Requests without the secret (e.g. another container on the overlay network
   * talking to the backend directly) are refused before anything else. null = no proxy (local/dev).
   */
  proxySecret: string | null
  /**
   * Local mode (publicHost null): the port this server listens on. Then every request must carry Host
   * 127.0.0.1:<port> or localhost:<port> (DNS-rebinding defence), on every route. null = no local Host check.
   */
  localPort: number | null
  log: Logger
  link: LinkView
  createMcp: () => McpServer
  limiter?: FailureLimiter
}

const MAX_BODY = 1024 * 1024

const SECURITY_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  pragma: 'no-cache',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
}

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, ...extra })
  res.end(body)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

function hostOf(value: string | undefined): string | null {
  if (!value) return null
  try {
    return new URL(value.includes('://') ? value : `http://${value}`).host.toLowerCase()
  } catch {
    return null
  }
}

async function linkPage(link: LinkView, csrf: string, notice?: string): Promise<string> {
  let body: string
  let refresh = false
  const openForm = (label: string) => `<form method="post" action="/link/open"><input type="hidden" name="csrf" value="${csrf}"><button type="submit">${label}</button></form>`
  if (link.state === 'open') {
    body = `<p class="ok">Conectado como <b>${esc(maskJid(link.me?.pn))}</b>.</p><p>Para desvincular: WhatsApp &gt; Aparelhos conectados.</p>`
  } else if (link.stopped) {
    body = '<p class="warn">Reconexão parada (sessão substituída por outro cliente ou conta bloqueada). Veja os logs e faça redeploy.</p>'
  } else if (link.linkWindowOpen) {
    refresh = true
    const until = link.linkWindowUntil ? new Date(link.linkWindowUntil).toISOString().slice(11, 16) : ''
    const qr = link.qr ? `<div class="qr">${await QRCode.toString(link.qr, { type: 'svg', margin: 2, width: 320 })}</div>` : '<p>Gerando QR…</p>'
    body = `<p>Janela de vínculo aberta até ${esc(until)} UTC.</p>
<p>WhatsApp &gt; <b>Aparelhos conectados</b> &gt; <b>Conectar um aparelho</b> e leia o QR (ele renova sozinho):</p>
${qr}
<form method="post" action="/link/pair">
  <p>Ou peça um código de pareamento: seu número com DDI (ex.: 55 21 9xxxx-xxxx). Um código por minuto, no máximo 3 por janela.</p>
  <input type="hidden" name="csrf" value="${csrf}">
  <input name="phone" inputmode="tel" autocomplete="off" required>
  <button type="submit">Gerar código</button>
</form>`
  } else if (link.state === 'connecting') {
    refresh = true
    body = '<p>Conectando com a sessão salva…</p>'
  } else {
    const why =
      link.refused === 'account_mismatch'
        ? '<p class="warn">Foi vinculada uma conta diferente da conta fixada neste servidor; ela foi desconectada. Para trocar de conta, apague o volume (veja o README).</p>'
        : link.state === 'logged_out'
          ? '<p class="warn">O aparelho foi deslogado. Para vincular de novo, abra uma janela.</p>'
          : '<p>Nenhum WhatsApp vinculado.</p>'
    body = `${why}<p>A janela de vínculo dura 10 minutos e mostra o QR e a opção de código.</p>${openForm('Abrir janela de vínculo')}`
  }
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="5;url=/link">' : ''}
<title>whatsapp-mcp · vínculo</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:2rem auto;padding:0 1rem}.qr svg{width:320px;height:320px}.ok{color:#15803d}.warn{color:#b45309}code{font-size:2rem;letter-spacing:.2rem}</style>
</head><body><h1>whatsapp-mcp</h1>${notice ?? ''}${body}</body></html>`
}

const LINK_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'"

export function createHttpServer(deps: HttpDeps): http.Server {
  const limiter = deps.limiter ?? new FailureLimiter()
  const csrf = csrfToken(deps.linkToken)

  /** In proxy mode the request must carry the proxy secret and must have arrived over HTTPS at nginx. */
  const proxyCheck = (req: IncomingMessage): 'proxy' | 'https' | null => {
    if (!deps.proxySecret) return null
    const h = req.headers[PROXY_HEADER]
    if (typeof h !== 'string' || !tokenMatches(h, deps.proxySecret)) return 'proxy'
    if (req.headers['x-forwarded-proto'] !== 'https') return 'https'
    return null
  }

  /** Host must match PUBLIC_HOST when it is configured (DNS-rebinding defence). */
  const hostOk = (req: IncomingMessage): boolean => !deps.publicHost || hostOf(req.headers.host) === deps.publicHost

  /** The full origin we serve: https://PUBLIC_HOST in production; http://<Host> locally. */
  const expectedOrigin = (req: IncomingMessage): string | null =>
    deps.publicHost ? `https://${deps.publicHost}` : req.headers.host ? `http://${req.headers.host.toLowerCase()}` : null

  /** Origin, when present, must equal our full origin (scheme + host + port). `required` for browser form posts. */
  const originOk = (req: IncomingMessage, required: boolean): boolean => {
    const origin = req.headers.origin
    if (origin === undefined) return !required
    return origin.toLowerCase() === expectedOrigin(req)
  }

  /** Local mode: the only names this server answers to. null outside local mode (PUBLIC_HOST set or no localPort). */
  const localNames = deps.publicHost || deps.localPort === null ? null : [`127.0.0.1:${deps.localPort}`, `localhost:${deps.localPort}`]

  /** Local mode: Host must be exactly one of our names (lower case). A request without Host is refused. */
  const localHostOk = (req: IncomingMessage): boolean =>
    !localNames || (req.headers.host !== undefined && localNames.includes(req.headers.host.toLowerCase()))

  /** Browsers send Sec-Fetch-Site on every request: only our own page (same-origin) and a typed URL (none) pass. */
  const fetchSiteOk = (req: IncomingMessage): boolean => {
    const site = req.headers['sec-fetch-site']
    return site === undefined || site.toLowerCase() === 'same-origin' || site.toLowerCase() === 'none'
  }

  /** Refusal decided before auth, without touching the limiter; null when the request may go on. */
  const earlyRefusal = (req: IncomingMessage, isMcp: boolean): 'host' | 'origin' | 'fetch_site' | null => {
    if (!hostOk(req)) return 'host'
    // MCP clients never send Origin; a browser always does on a cross-origin request.
    if (!originOk(req, false) || (isMcp && localNames !== null && req.headers.origin !== undefined)) return 'origin'
    if (!fetchSiteOk(req)) return 'fetch_site'
    return null
  }

  /** Returns true when authorised; otherwise has already written 401/429. Runs before any body is read. */
  const authorize = (req: IncomingMessage, res: ServerResponse, secretValue: string, basic: boolean): boolean => {
    // X-Forwarded-For is trusted only in proxy mode, where proxyCheck already proved the request came via our nginx.
    const ip = clientIp(req, !!deps.proxySecret)
    if (limiter.blocked(ip)) {
      send(res, 429, 'too many attempts', undefined, { 'retry-after': '300' })
      return false
    }
    const secret = presentedSecret(req.headers.authorization, basic)
    if (secret !== null && tokenMatches(secret, secretValue)) return true
    limiter.fail(ip)
    deps.log.warn({ route: safeRoute((req.url ?? '').split('?')[0] ?? ''), status: 401 }, 'unauthorized')
    send(res, 401, 'unauthorized', undefined, basic ? { 'www-authenticate': 'Basic realm="whatsapp-mcp-link", charset="UTF-8"' } : { 'www-authenticate': 'Bearer' })
    return false
  }

  const handleMcp = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') {
      // Stateless server: no standalone SSE stream and no sessions to delete.
      send(res, 405, 'method not allowed', undefined, { allow: 'POST' })
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await readBody(req))
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400
      send(res, status, status === 413 ? 'body too large' : 'invalid json')
      return
    }
    const server = deps.createMcp()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    const cleanup = () => {
      transport.close().catch(() => {})
      server.close().catch(() => {})
    }
    res.on('close', cleanup)
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, parsed)
    } catch (err) {
      cleanup()
      throw err
    }
  }

  const htmlHeaders = { 'content-security-policy': LINK_CSP }

  const handleLink = async (req: IncomingMessage, res: ServerResponse, path: string) => {
    if (path === '/link' && req.method === 'GET') {
      send(res, 200, await linkPage(deps.link, csrf), 'text/html; charset=utf-8', htmlHeaders)
      return
    }
    if ((path === '/link/open' || path === '/link/pair') && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req))
      if (!originOk(req, true) || form.get('csrf') !== csrf) {
        deps.log.warn({ route: path, reason: form.get('csrf') !== csrf ? 'csrf' : 'origin' }, 'forbidden')
        send(res, 403, 'forbidden')
        return
      }
      let notice = ''
      let status = 200
      try {
        if (path === '/link/open') {
          await deps.link.openLinkWindow()
          deps.log.info({ route: path }, 'link_window_requested')
        } else {
          const code = await deps.link.requestPairingCode(form.get('phone') ?? '')
          deps.log.info({ route: path }, 'pairing_code_issued')
          notice = `<p>Código de pareamento: <code>${esc(code)}</code></p><p>WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho &gt; <b>Conectar com número de telefone</b>. Vale só nesta janela.</p>`
        }
      } catch (err) {
        if (err instanceof NotOwnerError) {
          // Another instance owns the volume (deploy hand-over): no socket, no window, no 200.
          deps.log.warn({ route: path }, 'not_owner')
          status = 409
        }
        notice = `<p class="warn">Não foi possível: ${esc((err as Error).message)}</p>`
      }
      send(res, status, await linkPage(deps.link, csrf, notice), 'text/html; charset=utf-8', htmlHeaders)
      return
    }
    send(res, 404, 'not found')
  }

  // Node answers 400 to an HTTP/1.1 request without Host before any handler runs. Off here, so a missing Host
  // is refused by our own checks: 403, before auth, without a limiter hit (as any other foreign Host).
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const run = async () => {
      if (!localHostOk(req)) {
        deps.log.warn({ route: safeRoute(path), reason: 'host' }, 'forbidden')
        send(res, 403, 'forbidden')
        return
      }
      if (path === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        send(res, 200, JSON.stringify({ ok: true, state: deps.link.state }), 'application/json')
        return
      }
      const isMcp = path === '/mcp'
      const isLink = path === '/link' || path.startsWith('/link/')
      if (!isMcp && !isLink) {
        send(res, 404, 'not found')
        return
      }
      const proxyFail = proxyCheck(req)
      if (proxyFail) {
        deps.log.warn({ route: safeRoute(path), reason: proxyFail }, 'forbidden')
        send(res, 403, 'forbidden')
        return
      }
      const refusal = earlyRefusal(req, isMcp)
      if (refusal) {
        deps.log.warn({ route: safeRoute(path), reason: refusal }, 'forbidden')
        send(res, 403, 'forbidden')
        return
      }
      if (isMcp) {
        if (!authorize(req, res, deps.token, false)) return
        await handleMcp(req, res)
        return
      }
      if (!authorize(req, res, deps.linkToken, true)) return
      await handleLink(req, res, path)
    }
    run().catch((err) => {
      deps.log.error({ err, route: safeRoute(path) }, 'request_failed')
      if (!res.headersSent) send(res, 500, 'internal error')
      else res.end()
    })
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 15_000
  server.keepAliveTimeout = 5_000
  server.maxConnections = 64
  server.maxHeadersCount = 64
  return server
}
