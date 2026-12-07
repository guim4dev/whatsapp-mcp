// Child process for test/antiban-egress.test.ts. Started with `node --import ./test/net-guard.mjs`.
// It refuses, by name, every module listed in EGRESS_BLOCK, then loads baileys-antiban and runs the classes
// that src/wa/antiban.ts uses. EGRESS_CONTROL=1 skips the refusals: the control run shows that the same probe
// sees the imports as allowed, so a "blocked" result means the hook worked.
import { createRequire, registerHooks } from 'node:module'

const blocked = JSON.parse(process.env.EGRESS_BLOCK ?? '[]')
const control = process.env.EGRESS_CONTROL === '1'

if (!control) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (blocked.includes(specifier)) {
        throw Object.assign(new Error(`egress blocked: ${specifier}`), { code: 'EGRESS_BLOCKED' })
      }
      return nextResolve(specifier, context)
    },
  })
}

const verdict = (err) => (/egress blocked/.test(String(err?.message)) ? 'blocked' : `error: ${err?.code ?? err?.message}`)
const req = createRequire(import.meta.url)

const esm = {}
const cjs = {}
for (const name of blocked) {
  try {
    await import(name)
    esm[name] = 'allowed'
  } catch (err) {
    esm[name] = verdict(err)
  }
  try {
    req(name)
    cjs[name] = 'allowed'
  } catch (err) {
    cjs[name] = verdict(err)
  }
}

let fetchCalls = 0
globalThis.fetch = () => {
  fetchCalls++
  throw new Error('fetch refused by the probe')
}

let exercise = 'ok'
try {
  const { HealthMonitor, PostReconnectThrottle, RateLimiter, TimelockGuard, WarmUp } = await import('baileys-antiban')
  const jid = '5500000000002@s.whatsapp.net'

  const health = new HealthMonitor()
  health.recordDisconnect('403')
  health.recordReconnect()
  health.recordMessageFailed()
  health.recordReachoutTimelock()
  health.getStatus()

  const throttle = new PostReconnectThrottle({ enabled: true })
  throttle.onReconnect()
  throttle.beforeSend()
  throttle.getStats()

  const limiter = new RateLimiter()
  await limiter.getDelay(jid, 'oi')
  limiter.record(jid, 'oi')
  limiter.getStats()

  const warmup = new WarmUp()
  warmup.canSend()
  warmup.record()
  warmup.getStatus()
  warmup.exportState()

  const timelock = new TimelockGuard()
  timelock.record463Error()
  timelock.registerKnownChat(jid)
  timelock.canSend(jid)
  timelock.isTimelocked()
} catch (err) {
  exercise = `error: ${err?.message}`
}

// Exits explicitly: PostReconnectThrottle.onReconnect() leaves a ramp timer of about 60 s, which would keep the loop alive.
process.stdout.write(`EGRESS_REPORT ${JSON.stringify({ control, esm, cjs, fetchCalls, exercise })}\n`, () => {
  process.exit(exercise === 'ok' ? 0 : 1)
})
