import dns from 'node:dns'
import net from 'node:net'

/**
 * Network guard for the whole suite: no DNS and no TCP connection outside the loopback.
 * Any attempt fails the test loudly, so a real Baileys socket or an external call cannot slip in.
 */
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

function blocked(what: string): never {
  throw new Error(`network access blocked in tests: ${what}`)
}

const origConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const opts = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' }
  if (opts.path === undefined && !LOOPBACK.has(String(opts.host ?? 'localhost'))) blocked(`connect ${String(opts.host)}`)
  return (origConnect as any).apply(this, args)
} as any

for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6'] as const) {
  const orig = (dns as any)[fn]
  ;(dns as any)[fn] = (host: string, ...rest: any[]) => (LOOPBACK.has(host) ? orig(host, ...rest) : blocked(`dns ${host}`))
  const p = (dns.promises as any)[fn]
  ;(dns.promises as any)[fn] = (host: string, ...rest: any[]) => (LOOPBACK.has(host) ? p(host, ...rest) : Promise.reject(new Error(`network access blocked in tests: dns ${host}`)))
}
const origFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
  if (!LOOPBACK.has(url.hostname.replace(/^\[|\]$/g, ''))) blocked(`fetch ${url.hostname}`)
  return origFetch(input, init)
}) as typeof fetch
