/** Formats epoch seconds as ISO-8601 with the offset of the given IANA zone (e.g. 2026-12-03T17:00:00-03:00). */
export function isoInZone(epochSeconds: number | null | undefined, timeZone: string): string | null {
  if (epochSeconds === null || epochSeconds === undefined || !Number.isFinite(epochSeconds) || epochSeconds <= 0) {
    return null
  }
  const date = new Date(epochSeconds * 1000)
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(date)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const tzName = get('timeZoneName') // "GMT-03:00" or "GMT"
  const offset = tzName === 'GMT' ? '+00:00' : tzName.replace('GMT', '')
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}${offset}`
}

/** Parses an ISO date or epoch seconds into epoch seconds. Throws on invalid input. */
export function parseWhen(input: string | number): number {
  if (typeof input === 'number') return Math.floor(input)
  if (/^\d+$/.test(input)) return Number(input)
  const ms = Date.parse(input)
  if (Number.isNaN(ms)) throw new Error(`invalid date: ${input}`)
  return Math.floor(ms / 1000)
}
