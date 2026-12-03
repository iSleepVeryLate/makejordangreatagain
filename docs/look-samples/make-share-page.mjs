// Packs the comparison page, the three samples and the fonts into ONE file,
// for publishing as a private page the owner can open on his phone.
// The samples themselves need no build step; this is only for sharing.
//
//   node docs/look-samples/make-share-page.mjs <output-folder>
//
// Writes <output-folder>/jordan-stand-tall-looks.html
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')
const outDir = process.argv[2]
if (!outDir) throw new Error('Give an output folder, for example: node docs/look-samples/make-share-page.mjs ./out')
mkdirSync(outDir, { recursive: true })

const cut = (text, start, end) => {
  const i = text.indexOf(start), j = text.indexOf(end)
  if (i < 0 || j < 0) throw new Error('index.html is missing the marker ' + start)
  return text.slice(i + start.length, j)
}

// The fonts travel inside the page, because a shared page cannot load files from this repo.
const fonts = {}
for (const f of ['plus-jakarta-sans-400-latin.woff2', 'cairo-400-arabic.woff2', 'cairo-400-latin.woff2']) {
  fonts['../../public/fonts/' + f] = 'data:font/woff2;base64,' + readFileSync(join(repo, 'public', 'fonts', f)).toString('base64')
}

const index = readFileSync(join(here, 'index.html'), 'utf8')
let head = cut(index, '<!--@head-->', '<!--@/head-->')
for (const [address, data] of Object.entries(fonts)) head = head.split(address).join(data)
const page = cut(index, '<!--@page-->', '<!--@/page-->')
const main = cut(index, '/*@main*/', '/*@/main*/')

const samples = {}
for (const [id, file] of Object.entries({ a: 'a-polished-dark.html', b: 'b-heritage.html', c: 'c-game-night.html' })) {
  samples[id] = readFileSync(join(here, file), 'utf8')
}

// Packed text must be safe inside a script tag: no raw "less than" signs and
// no raw line or paragraph separator characters.
const backslash = String.fromCharCode(92)
const escapeChar = (ch) => backslash + 'u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
const pack = (value) => {
  let text = JSON.stringify(value)
  for (const ch of ['<', String.fromCharCode(0x2028), String.fromCharCode(0x2029)]) text = text.split(ch).join(escapeChar(ch))
  return text
}

const out =
  head.trim() + '\n' + page.trim() + '\n' +
  '<script>window.JST_FONTS=' + pack(fonts) + ';window.JST_BUNDLE=' + pack(samples) + ';</script>\n' +
  '<script>' + main + '</script>\n'
const target = join(outDir, 'jordan-stand-tall-looks.html')
writeFileSync(target, out)
console.log('Wrote ' + target + ' (' + Math.round(out.length / 1024) + ' KB)')
