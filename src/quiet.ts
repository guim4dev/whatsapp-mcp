/**
 * Output guard. MUST be the first import of index.ts, so it runs before Baileys, libsignal or any other
 * dependency is evaluated.
 *
 * Dependencies can write straight to the console (libsignal 6.x did: its SessionRecord.closeSession/openSession
 * logged the whole SessionEntry with rootKey, privKey and chains). Our pino logger never sees that path.
 * So no JavaScript code may write to stdout/stderr except our logger, which writes to fd 1 directly
 * (pino.destination, see index.ts) and therefore does not go through process.stdout.write:
 * - every console method becomes a counter;
 * - process.stdout.write and process.stderr.write become counters;
 * - Node's default 'warning' printer is removed; warnings are counted.
 * Counts are reported as `stray_output` lines (kind + count only, never content), at most once per minute
 * per kind. Native code that writes to fd 1/2 directly is outside this guard.
 */
export type StrayKind = 'console' | 'stdout' | 'stderr' | 'warning'

type Sink = (kind: StrayKind, count: number) => void

const REPORT_EVERY_MS = 60_000
const pending: Record<StrayKind, number> = { console: 0, stdout: 0, stderr: 0, warning: 0 }
const lastReport: Record<StrayKind, number> = { console: 0, stdout: 0, stderr: 0, warning: 0 }
let sink: Sink | null = null

function report(kind: StrayKind, force = false): void {
  if (!sink || pending[kind] === 0) return
  const now = Date.now()
  if (!force && now - lastReport[kind] < REPORT_EVERY_MS) return
  const n = pending[kind]
  pending[kind] = 0
  lastReport[kind] = now
  sink(kind, n)
}

function note(kind: StrayKind): void {
  pending[kind]++
  report(kind)
}

const CONSOLE_METHODS = [
  'log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed',
  'assert', 'count', 'countReset', 'time', 'timeLog', 'timeEnd', 'profile', 'profileEnd', 'timeStamp',
] as const

export function installOutputGuard(): void {
  const c = console as unknown as Record<string, unknown>
  for (const m of CONSOLE_METHODS) if (typeof c[m] === 'function') c[m] = () => note('console')
  for (const [stream, kind] of [[process.stdout, 'stdout'], [process.stderr, 'stderr']] as const) {
    stream.write = ((_chunk: unknown, encOrCb?: unknown, cb?: unknown) => {
      note(kind)
      const done = typeof encOrCb === 'function' ? encOrCb : cb
      if (typeof done === 'function') queueMicrotask(() => (done as () => void)())
      return true
    }) as typeof stream.write
  }
  process.removeAllListeners('warning')
  process.on('warning', () => note('warning'))
}

/** Connects the counters to the logger and reports what was held before it existed. */
export function setStraySink(fn: Sink): void {
  sink = fn
  for (const k of Object.keys(pending) as StrayKind[]) report(k, true)
}

/** Reports every pending count now (shutdown). */
export function flushStray(): void {
  for (const k of Object.keys(pending) as StrayKind[]) report(k, true)
}

installOutputGuard()
