import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC = path.resolve(__dirname, '../src')
const PKG = 'baileys-antiban'
const ALLOWED = ['HealthMonitor', 'PostReconnectThrottle', 'RateLimiter', 'TimelockGuard', 'WarmUp']

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [],
  )
}

describe('baileys-antiban boundary (item 2)', () => {
  it('only src/wa/antiban.ts imports the package, and only the five allowed names', () => {
    const use = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\brequire\\s*\\(\\s*)['"]${PKG}['"]`, 'g')
    const named = new RegExp(`import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*['"]${PKG}['"]`, 'g')
    const importers: string[] = []
    const names: string[] = []
    for (const f of files(SRC)) {
      const text = fs.readFileSync(f, 'utf8')
      const hits = text.match(use)
      if (!hits) continue
      importers.push(path.relative(SRC, f).split(path.sep).join('/'))
      for (const m of text.matchAll(named)) names.push(...m[1]!.split(',').map((s) => s.trim()).filter(Boolean))
      expect(hits.length, `one import form only in ${importers.at(-1)}`).toBe([...text.matchAll(named)].length)
    }
    expect(importers).toEqual(['wa/antiban.ts'])
    expect(names.sort()).toEqual([...ALLOWED].sort())
  })
})
