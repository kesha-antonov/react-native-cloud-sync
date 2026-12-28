// Generates the Docusaurus pages from the markdown that already lives in the
// repository root, so README.md and docs/*.md stay the single source of truth
// and the site can never drift away from them.
//
// Run via `yarn sync` (also runs automatically before `start` and `build`).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const OUT = join(HERE, '..', 'docs')

const REPO = 'https://github.com/kesha-antonov/react-native-cloud-sync'
// raw.githubusercontent.com serves the LFS *pointer* text for LFS-tracked
// files (like the screenshots under assets/), not the image bytes.
// media.githubusercontent.com/media/... is GitHub's LFS media proxy - the
// same host the "raw" button on github.com redirects to for an LFS file -
// so pages can embed the real PNG without copying it into website/static.
const RAW = 'https://media.githubusercontent.com/media/kesha-antonov/react-native-cloud-sync/main'
// Where the site is published. The README links here with full URLs so that
// they work on GitHub and npm.
const SITE = 'https://kesha-antonov.com/react-native-cloud-sync'

// Pixel sizes of the repository images the pages embed, so each <img> can
// state its width and height and the browser reserves the space before the
// file loads. Written out rather than read from the files: they are stored in
// Git LFS, and a checkout without LFS has only their pointer files.
const IMAGE_SIZES = [
  { path: /^assets\/screenshots\/[^/]+\.png$/, width: 1206, height: 2622 },
]

/**
 * Canonical key for a heading.
 *
 * GitHub and Docusaurus slugify headings differently (emoji are the painful
 * part), so rather than reimplement either algorithm, reduce both sides to
 * letters and digits. Stable enough to match `#-features` against
 * `## ✨ Features`.
 */
const key = text => text.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Pages in sidebar order.
 *
 * `sections` pulls named `##` blocks out of README.md; `file` copies a whole
 * markdown file. Either way the repository root stays the single source of
 * truth, so the site cannot drift from what a reader sees on GitHub or npm.
 *
 * `title` is the heading a reader sees. The browser and search title is
 * "title | site name" unless `searchTitle` replaces it.
 */
export const PAGES = [
  {
    id: 'intro',
    slug: '/',
    category: 'Getting started',
    title: 'React Native Cloud Sync',
    searchTitle: 'React Native iCloud and Google Drive Sync for App Data',
    sidebarLabel: 'Introduction',
    description:
      'Save app data to iCloud and Google Drive from React Native and Expo: key-value store, CloudKit, '
      + 'iCloud Drive and Drive behind one API on iOS, Android and web.',
    sections: ['✨ Features', '💡 Why?', '📚 Upstream documentation'],
    // The animated sync scene (src/components/SyncDemo). Site only: on GitHub
    // and npm the README shows a recorded GIF of it instead.
    prepend: '<SyncDemo />',
  },
  {
    id: 'comparison',
    category: 'Getting started',
    title: 'Comparison with other libraries',
    searchTitle: 'React Native iCloud and Google Drive Libraries Compared',
    sidebarLabel: 'Comparison',
    description:
      'Compared with react-native-cloud-storage, react-native-icloud-kit, expo-cloudkit and '
      + 'expo-icloud-storage: providers, platforms and error handling.',
    sections: ['⚖️ Comparison'],
  },
  {
    id: 'installation',
    category: 'Getting started',
    title: 'Installation',
    searchTitle: 'Install React Native Cloud Sync: iCloud in Expo and Bare RN',
    sidebarLabel: 'Installation',
    description:
      'Install react-native-cloud-sync in Expo with the config plugin, or in a bare React Native project: '
      + 'the iCloud entitlements, the container and the requirements.',
    sections: ['📋 Requirements', '📦 Installation'],
  },
  {
    id: 'choosing-a-provider',
    category: 'Getting started',
    title: 'Choosing a provider',
    searchTitle: 'iCloud, CloudKit or Google Drive for a React Native App',
    sidebarLabel: 'Choosing a provider',
    description:
      'Which of iCloud key-value, CloudKit or Google Drive to use, what each one costs the user, '
      + 'and which combinations make sense for cross-platform apps.',
    file: 'docs/choosing-a-provider.md',
  },
  {
    id: 'guides/save-data-to-icloud-and-google-drive',
    category: 'Getting started',
    title: 'Save app data to iCloud and Google Drive',
    searchTitle: 'React Native iCloud: Save App Data to iCloud and Drive',
    sidebarLabel: 'Guide: save app data',
    description:
      'How to save app data to iCloud and Google Drive from React Native or Expo: which cloud for which data, '
      + 'setup, code, and a restore that loses nothing.',
    file: 'docs/guides/save-data-to-icloud-and-google-drive.md',
  },
  {
    id: 'example-app',
    category: 'Getting started',
    title: 'Example app',
    sidebarLabel: 'Example app',
    description:
      'A playground app covering every provider, plus a live side-by-side sync demo - what each '
      + 'tab does and screenshots of the running app.',
    sections: ['🧪 Example App'],
  },

  {
    id: 'providers/icloud-kv',
    category: 'Providers',
    title: 'iCloud key-value store',
    searchTitle: 'iCloud Key-Value Store in React Native: Limits and Events',
    sidebarLabel: 'iCloud key-value store',
    description:
      'NSUbiquitousKeyValueStore in React Native: zero-friction sync across a user\'s Apple devices, '
      + 'its 1 MB limits, remote-change and Apple ID switch events.',
    file: 'docs/providers/icloud-kv.md',
  },
  {
    id: 'providers/cloudkit',
    category: 'Providers',
    title: 'CloudKit',
    searchTitle: 'CloudKit in React Native: iOS, Android and Web',
    sidebarLabel: 'CloudKit',
    description:
      'CloudKit records, custom zones and CKAsset uploads from React Native - natively on Apple '
      + 'platforms and over CloudKit Web Services on Android and the web.',
    file: 'docs/providers/cloudkit.md',
  },
  {
    id: 'providers/icloud-drive',
    category: 'Providers',
    title: 'iCloud Drive',
    searchTitle: 'Save Files to iCloud Drive from React Native',
    sidebarLabel: 'iCloud Drive',
    description:
      'Files in the user\'s own iCloud Drive from React Native - visible in Files.app, synced '
      + 'across their Apple devices, and surviving an app uninstall.',
    file: 'docs/providers/icloud-drive.md',
  },
  {
    id: 'providers/google-drive',
    category: 'Providers',
    title: 'Google Drive',
    searchTitle: 'Google Drive appDataFolder in React Native',
    sidebarLabel: 'Google Drive',
    description:
      "Google Drive's hidden appDataFolder from React Native: identical behaviour on iOS, Android "
      + 'and web, with auth supplied by your app.',
    file: 'docs/providers/google-drive.md',
  },

  {
    id: 'store',
    category: 'Core',
    title: 'The store facade',
    sidebarLabel: 'Store facade',
    description:
      'One API over several providers: size tiering, a durable offline outbox, read fallthrough '
      + 'and migration between clouds.',
    file: 'docs/store.md',
  },
  {
    id: 'errors',
    category: 'Core',
    title: 'Error handling',
    sidebarLabel: 'Error handling',
    description:
      'Typed error codes instead of null: telling "not signed in" from "offline" from "no such key", '
      + 'and deciding when to retry.',
    file: 'docs/errors.md',
  },
  {
    id: 'recipes',
    category: 'Core',
    title: 'Recipes',
    sidebarLabel: 'Recipes',
    description:
      'Backup and restore, safe first-launch restore, pending-sync indicators, Apple ID switches, '
      + 'provider migration and offline-first writes.',
    file: 'docs/recipes.md',
  },
  {
    id: 'encryption',
    category: 'Core',
    title: 'Encryption',
    sidebarLabel: 'Encryption',
    description:
      'What iCloud and Google Drive encrypt for you, CloudKit\'s native end-to-end encryption, '
      + 'and how to add your own with the store\'s codec seam.',
    file: 'docs/encryption.md',
  },
  {
    id: 'security',
    category: 'Core',
    title: 'Security',
    sidebarLabel: 'Security',
    description:
      'Which hosts the library contacts, what it leaves on the device, how it keeps several users '
      + 'apart, and what your app has to look after.',
    file: 'docs/security.md',
  },
  {
    id: 'hooks',
    category: 'Core',
    title: 'React hooks',
    sidebarLabel: 'React hooks',
    description:
      'useCloudItem, useAccountStatus and usePendingWrites - binding cloud state to components '
      + 'without the stale-response and unmounted-setState bugs.',
    file: 'docs/hooks.md',
  },
  {
    id: 'testing',
    category: 'Core',
    title: 'Testing',
    sidebarLabel: 'Testing',
    description:
      'Fault injection with the in-memory provider, so signed-out, offline, quota-exceeded and '
      + 'account-switch paths are testable in Jest without a device.',
    file: 'docs/testing.md',
  },

  {
    id: 'api',
    category: 'Reference',
    title: 'API Reference',
    sidebarLabel: 'API',
    description:
      'Compact reference for every export: the providers, createCloudStore and its options, tiering, '
      + 'resolvers, error codes, types, React hooks and diagnostics.',
    file: 'docs/API.md',
  },
  {
    id: 'platform-notes',
    category: 'Reference',
    title: 'Platform Notes',
    sidebarLabel: 'Platform Notes',
    description:
      'Platform notes of react-native-cloud-sync: the iCloud entitlements on iOS, CloudKit on Android, '
      + 'web support, and the old and new architecture of React Native.',
    file: 'docs/PLATFORM_NOTES.md',
  },
  {
    id: 'troubleshooting',
    category: 'Reference',
    title: 'Troubleshooting',
    sidebarLabel: 'Troubleshooting',
    description:
      'Common problems and what they usually mean: writes that never reach iCloud, '
      + 'ERR_CONTAINER_MISCONFIGURED, CloudKit failing in the release build.',
    file: 'docs/troubleshooting.md',
  },
]

/** Splits a markdown document into `## ` sections keyed by canonical heading. */
function splitSections (markdown) {
  const lines = markdown.split('\n')
  const sections = new Map()
  let current = null
  let buffer = []
  let inFence = false

  for (const line of lines) {
    if (line.startsWith('```')) inFence = !inFence

    const match = !inFence && /^## (.+)$/.exec(line)
    if (match) {
      if (current != null) sections.set(current, buffer.join('\n').trim())
      current = key(match[1])
      buffer = [line]
      continue
    }
    if (current != null) buffer.push(line)
  }
  if (current != null) sections.set(current, buffer.join('\n').trim())
  return sections
}

/**
 * Rewrites links that only make sense on GitHub.
 * Relative repo paths become absolute GitHub URLs; in-README anchors become
 * site-relative links to whichever page now owns that section.
 */
/** Source markdown path (e.g. "docs/PLATFORM_NOTES.md") -> page id. */
const idByFile = new Map(
  PAGES.filter(p => p.file != null).map(p => [p.file.replace(/^docs\//, ''), p.id])
)

/**
 * Renumbers headings so the page outline starts at h2 and never skips a level
 * (an h2 followed directly by an h4, say), whatever levels the source used.
 */
function closeHeadingGaps (markdown) {
  let inFence = false
  // Source levels of the headings the current line is nested under.
  const open = []

  return markdown
    .split('\n')
    .map((line) => {
      if (line.startsWith('```')) inFence = !inFence
      const match = !inFence && /^(#{1,6}) (.+)$/.exec(line)
      if (!match) return line

      while (open.length > 0 && open[open.length - 1] >= match[1].length) open.pop()
      open.push(match[1].length)
      return `${'#'.repeat(Math.min(6, open.length + 1))} ${match[2]}`
    })
    .join('\n')
}

/**
 * Gives repository images their pixel width and height. The width the README
 * asked for (a percentage, which the attribute cannot hold next to a height)
 * moves into a style. The style is written as JSX because the pages are MDX.
 */
function sizeImages (markdown) {
  return markdown.replace(/<img\b[^>]*>/g, (tag) => {
    const src = /\ssrc="(assets\/[^"]+)"/.exec(tag)
    if (src == null || /\sheight=/.test(tag)) return tag

    const size = IMAGE_SIZES.find(s => s.path.test(src[1]))
    if (size == null) throw new Error(`No pixel size for ${src[1]}: add it to IMAGE_SIZES in website/scripts/sync-docs.mjs`)

    const asked = /\swidth="([^"]+)"/.exec(tag)
    const shown = asked == null ? '100%' : /^\d+$/.test(asked[1]) ? `${asked[1]}px` : asked[1]
    const attributes = ` width="${size.width}" height="${size.height}" style={{ width: '${shown}', height: 'auto' }}`
    return asked == null ? tag.replace(/^<img/, `<img${attributes}`) : tag.replace(asked[0], attributes)
  })
}

/**
 * Opening of the landing page: the one-line summary under the README title and
 * the install command. Both sit in parts of the README that no page copies.
 */
function landingLead (readme, sections) {
  const summary = /<h1[^>]*>[\s\S]*?<\/h1>\s*<p[^>]*>\s*([\s\S]*?)\s*<\/p>/.exec(readme)
  const install = /```sh\n([\s\S]*?)\n```/.exec(sections.get(key('Installation')) ?? '')
  if (summary == null || install == null) throw new Error('README summary or install command not found (page intro)')

  return {
    summary: summary[1],
    install: [
      'Install the package:',
      `\`\`\`sh\n${install[1]}\n\`\`\``,
      'The config plugin and the setup for bare React Native projects are covered in [Installation](/installation).',
    ].join('\n\n'),
  }
}

function rewriteLinks (markdown, ownerByAnchor, page) {
  // Links between doc files are relative on GitHub (../errors.md) but must be
  // site-relative here (/errors). Strip the extension and any leading ../.
  const docLink = markdown.replace(
    /\]\((?:\.\.\/)*((?:(?:providers|guides)\/)?[A-Za-z0-9_-]+)\.md(#[a-zA-Z0-9_-]+)?\)/g,
    (whole, target, hash) => {
      const id = idByFile.get(`${target}.md`)
      if (id == null) return whole
      return `](/${id}${hash ?? ''})`
    }
  )

  return sizeImages(docLink)
    // Full URLs of this site become site-relative, so the reader stays in the
    // same tab and the build checks that the page and the heading exist.
    .replace(new RegExp(`\\]\\(${SITE}(/[^)]*)?\\)`, 'g'), (_m, path) => `](${path ?? '/'})`)
    .replace(/\]\((docs\/[^)]+|example\/[^)]*|LICENSE)\)/g, (_m, path) => `](${REPO}/blob/main/${path})`)
    .replace(/\]\(#([a-z0-9-]+)\)/g, (whole, anchor) => {
      const owner = ownerByAnchor.get(key(anchor))
      return owner == null ? whole : `](${owner})`
    })
    // Raw <img> tags (used for the width/align attributes markdown syntax
    // cannot express) keep repo-relative src on GitHub/npm; the site needs an
    // absolute URL instead.
    .replace(/src="assets\/([^"]+)"/g, (_m, path) => `src="${RAW}/assets/${path}"`)
    // Bare anchor targets (`<a id="note-1"></a>`) are what GitHub understands,
    // but MDX compiles a literal lowercase tag to an intrinsic element instead
    // of routing it through the theme's component map - so Docusaurus never
    // registers the id and the broken-anchor check fails on links that work.
    // <Anchor> (website/src/theme/MDXComponents.js) goes through Link, which
    // does register it.
    .replace(/<a id="([^"]+)"><\/a>/g, (_m, id) => `<Anchor id="${id}" />`)
}

function frontMatter (page) {
  // Docusaurus builds the full document id from the file path, and rejects a
  // slash in the front-matter id - so a nested page declares only its leaf
  // ("cloudkit"), while the sidebar refers to it by path ("providers/cloudkit").
  const leafId = page.id.split('/').pop()

  const lines = [
    '---',
    `id: ${leafId}`,
    `title: ${JSON.stringify(page.title)}`,
    `sidebar_label: ${JSON.stringify(page.sidebarLabel)}`,
    `description: ${JSON.stringify(page.description)}`,
    // "Edit this page" opens the file the page is generated from.
    `custom_edit_url: ${JSON.stringify(`${REPO}/edit/main/${page.file ?? 'README.md'}`)}`,
  ]
  // Read by src/theme/DocItem/Metadata, which puts it in the title element.
  if (page.searchTitle != null) lines.push(`search_title: ${JSON.stringify(page.searchTitle)}`)
  if (page.slug != null) lines.push(`slug: ${page.slug}`)
  lines.push('---', '')
  return lines.join('\n')
}

function main () {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const sections = splitSections(readme)

  // Which page owns each README section, so cross-links can be rewritten.
  const ownerByAnchor = new Map()
  for (const page of PAGES) {
    const target = page.slug ?? `/${page.id}`
    for (const heading of page.sections ?? []) ownerByAnchor.set(key(heading), target)
  }

  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })

  for (const page of PAGES) {
    let body

    if (page.file != null) {
      const raw = readFileSync(join(ROOT, page.file), 'utf8')
      // Drop the leading H1 - the front matter title supplies it.
      body = raw.replace(/^#\s+.+\n/, '').trim()
    } else {
      const parts = []
      for (const heading of page.sections ?? []) {
        const found = sections.get(key(heading))
        if (found == null) throw new Error(`README section not found: "${heading}" (page ${page.id})`)
        parts.push(found)
      }
      body = parts.join('\n\n')
    }
    body = closeHeadingGaps(body)
    if (page.prepend != null) body = `${page.prepend}\n\n${body}`
    if (page.id === 'intro') {
      const lead = landingLead(readme, sections)
      body = `${lead.summary}\n\n${body.replace(page.prepend, `${page.prepend}\n\n${lead.install}`)}`
    }

    const out = join(OUT, `${page.id}.md`)
    // Nested ids (providers/cloudkit) need their directory to exist.
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, frontMatter(page) + rewriteLinks(body, ownerByAnchor, page) + '\n', 'utf8')
  }

  writeSidebar()

  console.log(`sync-docs: wrote ${PAGES.length} pages to website/docs`)
}

/**
 * Generates sidebars.js from PAGES.
 *
 * Derived rather than hand-maintained: a hand-written sidebar silently drops a
 * page when someone adds one here and forgets the other file.
 */
function writeSidebar () {
  const categories = []
  for (const page of PAGES) {
    const name = page.category ?? 'Docs'
    let group = categories.find(c => c.label === name)
    if (group == null) {
      group = { label: name, items: [] }
      categories.push(group)
    }
    group.items.push(page.id)
  }

  const body = categories
    .map(c => `    {\n      type: 'category',\n      label: ${JSON.stringify(c.label)},\n`
      + `      collapsed: false,\n      items: [${c.items.map(i => `'${i}'`).join(', ')}],\n    },`)
    .join('\n')

  const file = `// GENERATED by scripts/sync-docs.mjs - do not edit.\n`
    + `// Edit the PAGES list in that script instead.\n`
    + `module.exports = {\n  docs: [\n${body}\n  ],\n}\n`

  writeFileSync(join(HERE, '..', 'sidebars.js'), file, 'utf8')
}

// Only generate when run directly. `check-docs-links.mjs` imports PAGES to
// verify the README's absolute site URLs point at pages that exist, and must
// not rewrite website/docs as a side effect of doing so.
if (process.argv[1] != null && fileURLToPath(import.meta.url) === process.argv[1])
  main()
