// Safety rail for the robot-player harness: the admin key lives in exactly one
// module (scripts/bots/lib/admin.mjs). A drill file must never import it or
// touch the key — drills get already-signed-in robots and nothing more.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DRILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bots', 'drills')
const FORBIDDEN = [/admin\.mjs/, /SERVICE_ROLE/i, /service_role/, /serviceKey/, /auth\.admin/, /lib\/env\.mjs/]
const problems = []
for (const file of fs.readdirSync(DRILLS).filter((f) => f.endsWith('.mjs'))) {
  const src = fs.readFileSync(path.join(DRILLS, file), 'utf8')
  for (const re of FORBIDDEN) if (re.test(src)) problems.push(`${file}: must not reference ${re}`)
}
if (problems.length) {
  console.error('Robot harness check FAILED:\n' + problems.map((p) => '  - ' + p).join('\n'))
  process.exit(1)
}
console.log('Robot harness check OK — drills cannot reach the admin key.')
