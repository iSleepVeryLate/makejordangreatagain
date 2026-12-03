// Connection settings for the robot-player harness. Nothing here is ever printed.
//
//   SUPABASE_URL / VITE_SUPABASE_URL            project URL
//   SUPABASE_ANON_KEY / VITE_SUPABASE_ANON_KEY  public key (what the website uses)
//   SUPABASE_SERVICE_ROLE_KEY                   admin key — creates robots, mints
//                                               their sessions, cleans up
// The first two are also read from .env.local. If the admin key is not set,
// SUPABASE_ACCESS_TOKEN (or the file named by JST_SUPABASE_TOKEN_FILE) is used
// to fetch it from the Supabase management API for this run only.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function readEnvFile(file) {
  const out = {}
  if (!file || !fs.existsSync(file)) return out
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
    if (m && !line.trim().startsWith('#')) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return out
}

function readSecretFile(file) {
  if (!file || !fs.existsSync(file)) return ''
  const buf = fs.readFileSync(file)
  const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8')
  return text.replace(/^\uFEFF/, '').replace(/\0/g, '').trim()
}

let cached
export async function loadEnv() {
  if (cached) return cached
  const file = { ...readEnvFile(path.join(REPO, '.env.local')), ...readEnvFile(process.env.JST_ENV_FILE) }
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || file.VITE_SUPABASE_URL
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || file.VITE_SUPABASE_ANON_KEY
  if (!url || !anonKey) throw new Error('Missing SUPABASE_URL / SUPABASE_ANON_KEY (set them, or provide .env.local)')
  const ref = new URL(url).hostname.split('.')[0]

  let serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''
  if (!serviceKey) {
    const token = process.env.SUPABASE_ACCESS_TOKEN || readSecretFile(process.env.JST_SUPABASE_TOKEN_FILE)
    if (!token) throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_ACCESS_TOKEN / JST_SUPABASE_TOKEN_FILE to fetch it)')
    const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/api-keys?reveal=true`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!res.ok) throw new Error(`Could not fetch the admin key (management API said ${res.status})`)
    serviceKey = (await res.json()).find((k) => k.name === 'service_role')?.api_key || ''
    if (!serviceKey) throw new Error('The management API returned no service_role key')
  }
  cached = { url, anonKey, serviceKey, ref }
  return cached
}
