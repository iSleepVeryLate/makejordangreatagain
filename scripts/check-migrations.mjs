// Guards supabase/migrations against the two mistakes that have bitten this repo:
//   1. two migrations sharing a number (0007 and 0019 each exist twice — those
//      are history and are allow-listed; a NEW duplicate fails the build), and
//   2. a migration that forgets to stamp the ledger. From 0024 on, every
//      migration ends by inserting its own number into private.schema_migrations,
//      which is how "code merged but migration never applied" gets detected.
// Usage: node scripts/check-migrations.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'supabase', 'migrations')
const HISTORICAL_DUPLICATES = new Set(['0007', '0019'])
const LEDGER_FROM = 24

const problems = []
const byNumber = new Map()

for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()) {
  const m = file.match(/^(\d{4})_[a-z0-9_]+\.sql$/)
  if (!m) {
    problems.push(`${file}: name must look like 0042_short_description.sql`)
    continue
  }
  const num = m[1]
  byNumber.set(num, [...(byNumber.get(num) || []), file])

  if (Number(num) >= LEDGER_FROM) {
    const sql = fs.readFileSync(path.join(DIR, file), 'utf8')
    const stamp = new RegExp(String.raw`insert\s+into\s+private\.schema_migrations[\s\S]{0,200}?'` + num + "'", 'i')
    if (!stamp.test(sql)) {
      problems.push(`${file}: must stamp private.schema_migrations with '${num}' (see 0024 for the pattern)`)
    }
  }
}

for (const [num, files] of byNumber) {
  if (files.length > 1 && !HISTORICAL_DUPLICATES.has(num)) {
    problems.push(`migration number ${num} is used ${files.length} times: ${files.join(', ')}`)
  }
}

const numbers = [...byNumber.keys()].sort()
if (problems.length) {
  console.error('Migration check FAILED:\n' + problems.map((p) => '  - ' + p).join('\n'))
  process.exit(1)
}
console.log(`Migration check OK — ${numbers.length} numbers, latest ${numbers.at(-1)}.`)
