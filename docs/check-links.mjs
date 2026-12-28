import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(new URL('../frontend/package.json', import.meta.url))
const md = require('markdown-it')({ html: true })
const files = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root, windowsHide: true, encoding: 'utf8'
}).split('\0').filter(Boolean))
const documents = new Map()
const references = []

// The repository uses GitHub heading links, including numbered headings and code spans.
function headingId(inline, ids) {
  const base = inline.children.map(token => token.content).join('').toLowerCase()
    .replace(/[^\p{Letter}\p{Mark}\p{Number}_ -]/gu, '').replaceAll(' ', '-')
  let id = base
  for (let n = 1; ids.has(id); n++) id = base + '-' + n
  return id
}

for (const file of files) {
  if (!file.endsWith('.md')) continue
  const ids = new Set()
  documents.set(file, ids)
  const tokens = md.parse(readFileSync(posix.join(root, file), 'utf8'), {})
  for (const [index, token] of tokens.entries()) {
    if (token.type !== 'inline') continue
    if (tokens[index - 1]?.type === 'heading_open') ids.add(headingId(token, ids))
    for (const child of token.children) {
      const href = child.attrGet('href') ?? child.attrGet('src')
      if (href && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) references.push({ file, href })
    }
  }
}

let errors = 0
for (const { file, href } of references) {
  const [path, fragment] = href.split('#')
  const relative = decodeURIComponent(path.split('?')[0])
  const target = relative ? posix.join(posix.dirname(file), relative) : file
  if (!files.has(target) || (fragment && !documents.get(target)?.has(decodeURIComponent(fragment)))) {
    console.error(file + ' has a broken link to ' + href)
    errors++
  }
}

console.log(documents.size + ' Markdown files, ' + references.length + ' local links, ' + errors + ' broken')
if (errors) process.exitCode = 1
