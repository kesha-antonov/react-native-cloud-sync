// Keeps the author line in this README in step with the canonical copy at
// https://kesha-antonov.com/readme/author.md, so it is written once rather than
// separately in every repository that carries it.
//
// Only the region between the markers is touched.
//
// Usage: node scripts/sync-author.mjs [--check] [--from <file>]
// --from reads the line from a local file instead of the site, to try an edit
// before the site is deployed.

import { readFileSync, writeFileSync } from 'node:fs'

const SOURCE = 'https://kesha-antonov.com/readme/author.md'
const README = 'README.md'
const START = '<!-- author:start -->'
const END = '<!-- author:end -->'

const check = process.argv.includes('--check')
const fromIndex = process.argv.indexOf('--from')
const local = fromIndex === -1 ? null : process.argv[fromIndex + 1]

async function fetchLine() {
  const response = await fetch(SOURCE)
  if (!response.ok) throw new Error(`${SOURCE} returned ${response.status}`)
  return response.text()
}

const TAGS = ['p', 'sub', 'a', 'strong', 'b', 'em', 'i', 'br']
const ATTRIBUTES = ['align', 'href']

// What is fetched is pushed to the default branch with nobody reading it, and
// the docs site compiles the README as MDX. So it has to be the one paragraph
// it is meant to be: no markdown structure, nothing a page would run, and no
// link that leads anywhere but the author's site. A broken deploy must not wipe
// the line either.
function problemsOf(text) {
  const line = text.trim()
  const problems = []
  if (line.length > 1500) problems.push('longer than 1500 characters')
  if (!/^<p align="center">\s*<sub>[^]*<\/sub>\s*<\/p>$/.test(line)) problems.push('not one centered paragraph in <sub>')
  if (!line.includes('kesha-antonov.com')) problems.push('no mention of kesha-antonov.com')
  if (/[`{}]|<!--|^\s*#|^\s*(import|export)\s/m.test(line)) problems.push('markdown or code in it')
  for (const [, slash, tag, attributes] of line.matchAll(/<(\/?)([^\s<>/]*)([^<>]*)>/g)) {
    if (!TAGS.includes(tag)) problems.push(`a <${slash}${tag}> tag`)
    const named = attributes.replace(/"[^"]*"/g, '""')
    for (const [, name] of named.matchAll(/([^\s="/]+)/g))
      if (!ATTRIBUTES.includes(name)) problems.push(`the attribute ${name}`)
    if (/=(?!"")/.test(named)) problems.push('an attribute value without double quotes')
  }
  if (/[<>]/.test(line.replace(/<\/?[^\s<>/]*[^<>]*>/g, ''))) problems.push('a stray < or >')
  for (const tag of ['<p', '</p>', '<sub>', '</sub>'])
    if (line.split(tag).length !== 2) problems.push(`not exactly one ${tag}`)
  for (const [, href] of line.matchAll(/href="([^"]*)"/g))
    if (!/^https:\/\/kesha-antonov\.com(\/[^\s]*)?$/.test(href)) problems.push(`a link to ${href}`)
  return problems
}

const block = local ? readFileSync(local, 'utf8') : await fetchLine()

const problems = problemsOf(block)
if (problems.length > 0)
  throw new Error(`the canonical author line does not look right (${problems.join(', ')}), nothing changed`)

const readme = readFileSync(README, 'utf8')
const from = readme.indexOf(START)
const to = readme.indexOf(END)
if (from === -1 || to === -1) throw new Error(`${README} is missing ${from === -1 ? START : END}`)

const current = readme.slice(from + START.length, to)
const wanted = `\n${block.trim()}\n`

if (current === wanted) {
  console.log(`${README} author line is already in step`)
  process.exit(0)
}

if (check) {
  console.error(`${README} author line is out of step with ${SOURCE}. Run: node scripts/sync-author.mjs`)
  process.exit(1)
}

writeFileSync(README, readme.slice(0, from + START.length) + wanted + readme.slice(to))
console.log(`updated the author line in ${README}`)
