import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The audit itself needs the network (npm pack, npm audit signatures), so the suite only checks the script's syntax.
const AUDIT = path.resolve(__dirname, '../scripts/auditar_antiban.sh')

describe('scripts/auditar_antiban.sh (item 7)', () => {
  it('has valid bash syntax', () => {
    const r = spawnSync('bash', ['-n', AUDIT], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
  })

  it('fails on the first error and on unset variables', () => {
    expect(fs.readFileSync(AUDIT, 'utf8')).toMatch(/^set -euo pipefail$/m)
  })
})
