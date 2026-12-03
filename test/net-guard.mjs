// Network guard shared by the vitest suite and by child processes started in tests
// (node --import ./test/net-guard.mjs). No DNS, no TCP outside the loopback, no external fetch.
import dns from 'node:dns'
import net from 'node:net'

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1', '0.0.0.0', '::'])

function blocked(what) {
  throw new Error(`network access blocked in tests: ${what}`)
}

const origConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const opts = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' }
  if (opts.path === undefined && !LOOPBACK.has(String(opts.host ?? 'localhost'))) blocked(`connect ${String(opts.host)}`)
  return origConnect.apply(this, args)
}

for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6']) {
  const orig = dns[fn]
  dns[fn] = (host, ...rest) => (LOOPBACK.has(host) ? orig(host, ...rest) : blocked(`dns ${host}`))
  const p = dns.promises[fn]
  dns.promises[fn] = (host, ...rest) => (LOOPBACK.has(host) ? p(host, ...rest) : Promise.reject(new Error(`network access blocked in tests: dns ${host}`)))
}

const origFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : (input.url ?? String(input)))
  if (!LOOPBACK.has(url.hostname.replace(/^\[|\]$/g, ''))) blocked(`fetch ${url.hostname}`)
  return origFetch(input, init)
}
