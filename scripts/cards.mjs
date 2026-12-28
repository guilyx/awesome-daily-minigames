#!/usr/bin/env node
/**
 * Contributor cards: a shareable image and a share page for everyone on the ladder.
 *
 * Reads docs/contributors.json and docs/games.json, writes:
 *
 *   docs/cards/<login>.png      1200×630, the size X, LinkedIn and Bluesky show as a
 *                               large preview. Also embedded in the thank-you comment.
 *   docs/c/<login>/index.html   A page whose preview tags point at that image, so a
 *                               shared link unfolds into the card.
 *   docs/cards/cards.json       What the site's card finder needs: version and share
 *                               links per login, so the wording lives in one place.
 *   docs/social.png             The site's own preview image.
 *
 * Logins are lowercased in paths because GitHub Pages paths are case-sensitive and
 * GitHub logins are not.
 *
 * These files are build output: the deploy workflow makes them, nothing commits
 * them (see .gitignore). A card problem must never block a deploy, so failures
 * become warnings and the script exits 0. `--strict` turns them into a failure,
 * and `--offline` skips fetching avatars; CI runs both to prove rendering works.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = path.join(ROOT, 'docs')
const FONTS = path.join(ROOT, 'scripts', 'cards', 'fonts')

export const SITE = 'https://guilyx.github.io/awesome-daily-minigames/'
const REPO_URL = 'https://github.com/guilyx/awesome-daily-minigames'
// The maintainer on X: shares end with "via @…" so they see every one.
export const X_HANDLE = 'rangonomics'
const SUGGEST_URL = `${REPO_URL}/issues/new/choose`

const STRICT = process.argv.includes('--strict')
const OFFLINE = process.argv.includes('--offline')

const W = 1200
const H = 630
const C = {
  bg: '#101114',
  bgTop: '#1b1d22',
  panel: '#17181c',
  border: '#2c2e35',
  text: '#f2f3f5',
  muted: '#9a9ca6',
  green: '#6aaa64',
  yellow: '#c9b458',
  grey: '#3a3a3c',
  accent: '#7cc074',
}
// Ring and badge colours for the podium; everyone else gets the list's green.
const MEDAL = { 1: '#e3b341', 2: '#c3c8d0', 3: '#cd8b52' }

/* ------------------------------------------------------------------ helpers */

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

const slugOf = (login) => login.toLowerCase()
// The bundled fonts are a Latin subset; anything else would render as nothing.
const RENDERABLE = /^[\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2026]*$/
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const pad = (n) => String(n).padStart(3, '0')

function monthYear(isoDate) {
  const date = new Date(`${isoDate}T00:00:00Z`)
  return date.toLocaleDateString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' })
}

function warn(message) {
  // `::warning::` shows up as an annotation on the workflow run.
  console.warn(process.env.GITHUB_ACTIONS ? `::warning::${message}` : `warning: ${message}`)
}

/* ------------------------------------------------------------------ data */

/**
 * Everyone on the ladder, plus what a card needs: a stable contributor number
 * (order of first merged contribution, so it never changes), the names of what
 * they added, and the list's size.
 */
export function cardData(ladder, games) {
  const people = (ladder.contributors ?? []).filter((p) => /^[A-Za-z0-9-]+$/.test(p.login ?? ''))
  const firstPull = new Map()
  const added = new Map()
  for (const pull of Object.values(ladder.pulls ?? {})) {
    if (!pull.login) continue
    const key = pull.login.toLowerCase()
    firstPull.set(key, Math.min(firstPull.get(key) ?? Infinity, pull.number))
    const names = added.get(key) ?? new Map()
    for (const name of pull.added ?? []) if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name)
    added.set(key, names)
  }
  const byArrival = [...people].sort(
    (a, b) =>
      a.first.localeCompare(b.first) ||
      (firstPull.get(a.login.toLowerCase()) ?? Infinity) - (firstPull.get(b.login.toLowerCase()) ?? Infinity) ||
      a.login.localeCompare(b.login),
  )
  const number = new Map(byArrival.map((p, i) => [p.login, i + 1]))
  const gameCount = games?.counts?.games ?? games?.games?.length ?? 0
  return people.map((p) => ({
    ...p,
    slug: slugOf(p.login),
    number: number.get(p.login),
    names: [...(added.get(p.login.toLowerCase())?.values() ?? [])],
    total: people.length,
    gameCount,
  }))
}

/** What the contributor would post. First person: they are the one sharing it. */
export function shareText(card) {
  const list = `a free list of ${card.gameCount} daily games`
  if (card.entries === 1 && card.names.length === 1) {
    return `I added ${card.names[0]} to Awesome Daily Minigames 🎮, ${list}. I'm contributor No. ${card.number}! Find your next daily puzzle:`
  }
  return `I'm contributor No. ${card.number} to Awesome Daily Minigames 🎮 and I've added ${plural(card.entries, 'game')} to ${list}. Find your next daily puzzle:`
}

export const pageUrl = (card) => `${SITE}c/${card.slug}/`

export function shareLinks(card) {
  const url = pageUrl(card)
  const text = shareText(card)
  return {
    x: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}&via=${X_HANDLE}&related=${X_HANDLE}`,
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`,
    bluesky: `https://bsky.app/intent/compose?text=${encodeURIComponent(`${text} ${url}`)}`,
  }
}

/* ------------------------------------------------------------------ avatars */

async function fetchAvatar(url) {
  if (OFFLINE || !url) return null
  const sized = `${url}${url.includes('?') ? '&' : '?'}s=480`
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(sized, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim()
      if (!['image/png', 'image/jpeg', 'image/gif'].includes(type)) throw new Error(`unsupported ${type}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      return `data:${type};base64,${bytes.toString('base64')}`
    } catch (error) {
      if (attempt === 3) {
        warn(`avatar ${url}: ${error.message}; using initials`)
        return null
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
    }
  }
  return null
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

/* ------------------------------------------------------------------ drawing */

function makeRenderer(Resvg) {
  const fontFiles = ['Regular', 'SemiBold', 'Bold', 'ExtraBold'].map((w) => path.join(FONTS, `Inter-${w}.otf`))
  const options = (width) => ({
    font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Inter' },
    fitTo: { mode: 'width', value: width },
    background: C.bg,
  })

  /** Exact rendered width of a line of text, so long logins can shrink to fit. */
  function measure(text, size, weight) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="${size * 2}"><text x="0" y="${size * 1.5}" font-family="Inter" font-weight="${weight}" font-size="${size}">${esc(text)}</text></svg>`
    const box = new Resvg(svg, { font: options(4000).font }).getBBox()
    return box ? box.width : text.length * size * 0.6
  }

  function fit(text, maxSize, weight, maxWidth, minSize = 28) {
    const width = measure(text, maxSize, weight)
    if (width <= maxWidth) return maxSize
    return Math.max(minSize, Math.floor((maxSize * maxWidth) / width))
  }

  const toPng = (svg) => new Resvg(svg, options(W)).render().asPng()

  return { measure, fit, toPng }
}

const text = (x, y, size, weight, fill, content, extra = '') =>
  `<text x="${x}" y="${y}" font-family="Inter" font-weight="${weight}" font-size="${size}" fill="${fill}" ${extra}>${esc(content)}</text>`

function frame(inner) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${C.bgTop}"/><stop offset="1" stop-color="${C.bg}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  ${decoration()}
  <rect x="20" y="20" width="${W - 40}" height="${H - 40}" rx="28" fill="none" stroke="${C.border}" stroke-width="2"/>
  ${inner}
</svg>`
}

/** A faint scatter of letter tiles in the top-right corner, like a half-played board. */
function decoration() {
  const fills = [C.green, C.yellow, C.grey, C.green, C.grey, C.yellow, C.grey, C.green, C.yellow]
  let out = ''
  let k = 0
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3 - row; col++) {
      const x = W - 92 - col * 58
      const y = 46 + row * 58
      out += `<rect x="${x}" y="${y}" width="48" height="48" rx="8" fill="${fills[k++ % fills.length]}" opacity="${0.16 - row * 0.04}"/>`
    }
  }
  return out
}

/** The DAILY tiles from the site's masthead. */
function wordmark(x, y, size) {
  const letters = [
    ['D', C.green],
    ['A', C.yellow],
    ['I', C.grey],
    ['L', C.green],
    ['Y', C.yellow],
  ]
  const gap = Math.round(size * 0.14)
  return letters
    .map(([letter, fill], i) => {
      const tx = x + i * (size + gap)
      return `<rect x="${tx}" y="${y}" width="${size}" height="${size}" rx="${Math.round(size * 0.16)}" fill="${fill}"/>${text(
        tx + size / 2,
        y + size * 0.72,
        Math.round(size * 0.58),
        800,
        '#ffffff',
        letter,
        'text-anchor="middle"',
      )}`
    })
    .join('')
}

function avatarCircle(id, cx, cy, r, image, login, ring) {
  const fallback = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.grey}"/>${text(
    cx,
    cy + r * 0.36,
    Math.round(r),
    800,
    C.text,
    login.slice(0, 1).toUpperCase(),
    'text-anchor="middle"',
  )}`
  const picture = image
    ? `<clipPath id="${id}"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath><image href="${image}" x="${cx - r}" y="${cy - r}" width="${r * 2}" height="${r * 2}" clip-path="url(#${id})" preserveAspectRatio="xMidYMid slice"/>`
    : fallback
  const halo = ring ? `<circle cx="${cx}" cy="${cy}" r="${r + 9}" fill="none" stroke="${ring}" stroke-width="8"/>` : ''
  return `${halo}${picture}`
}

function statTile(x, y, w, h, fill, value, label, fit) {
  const size = fit(value, 54, 800, w - 40, 30)
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="16" fill="${fill}"/>
  ${text(x + 22, y + 70, size, 800, '#ffffff', value)}
  ${text(x + 22, y + h - 22, 15, 700, '#ffffff', label.toUpperCase(), 'letter-spacing="1.6" opacity="0.9"')}`
}

export function cardSvg(card, image, fit) {
  const medal = MEDAL[card.rank]
  const left = 400
  const right = W - 64
  const loginSize = fit(`@${card.login}`, 78, 800, right - left, 34)
  const games = plural(card.entries, 'game')
  const named = card.entries === 1 && card.names.length === 1 && RENDERABLE.test(card.names[0])
  const tagline = named ? `Added ${card.names[0]}` : `Added ${games} to the list`
  const taglineSize = fit(`${tagline}. Thank you!`, 30, 400, right - left, 20)
  const tileW = Math.floor((right - left - 2 * 20) / 3)
  const badge = medal
    ? `<circle cx="320" cy="420" r="34" fill="${medal}" stroke="${C.bg}" stroke-width="6"/>${text(320, 434, 38, 800, '#1b1d22', card.rank, 'text-anchor="middle"')}`
    : ''
  return frame(`
  ${wordmark(64, 60, 46)}
  ${text(64 + 5 * 52 + 14, 96, 28, 700, C.text, 'Awesome Daily Minigames')}
  ${text(64, 170, 17, 700, C.muted, `CONTRIBUTOR No. ${pad(card.number)}`, 'letter-spacing="3"')}
  ${avatarCircle('avatar', 210, 350, 132, image, card.login, medal ?? C.green)}
  ${badge}
  ${text(left, 290, loginSize, 800, C.text, `@${card.login}`)}
  ${text(left, 340, taglineSize, 400, C.muted, `${tagline}. Thank you!`)}
  ${statTile(left, 384, tileW, 130, C.green, String(card.entries), card.entries === 1 ? 'game added' : 'games added', fit)}
  ${statTile(left + tileW + 20, 384, tileW, 130, '#b59f3b', `#${card.rank}`, `of ${card.total} on the ladder`, fit)}
  ${statTile(left + 2 * (tileW + 20), 384, tileW, 130, C.grey, monthYear(card.first), 'contributor since', fit)}
  ${text(64, 572, 22, 600, C.muted, SITE.replace(/^https:\/\//, '').replace(/\/$/, ''))}
  ${text(right, 572, 22, 700, C.accent, `${card.gameCount} free daily games`, 'text-anchor="end"')}
  `)
}

export function socialSvg(cards, images, gameCount, fit) {
  const faces = cards.slice(0, 9)
  const r = 34
  const step = 54
  const facesX = 64 + r
  const circles = faces
    .map((card, i) => {
      const cx = facesX + i * step
      return `<circle cx="${cx}" cy="470" r="${r + 4}" fill="${C.bg}"/>${avatarCircle(`face${i}`, cx, 470, r, images[i], card.login, null)}`
    })
    .join('')
  const title = 'Awesome Daily Minigames'
  return frame(`
  ${wordmark(64, 72, 78)}
  ${text(64, 268, fit(title, 76, 800, W - 128), 800, C.text, title)}
  ${text(64, 326, 32, 400, C.muted, `${gameCount} free daily games: Wordle-likes, minis, geography, music and more.`)}
  ${text(64, 372, 32, 400, C.muted, 'One puzzle a day, then come back tomorrow.')}
  ${circles}
  ${text(facesX + faces.length * step + 6, 482, 26, 600, C.text, `Built with help from ${cards.length} contributors`)}
  ${text(64, 572, 22, 600, C.muted, SITE.replace(/^https:\/\//, '').replace(/\/$/, ''))}
  `)
}

/* ------------------------------------------------------------------ share page */

export function sharePage(card, version) {
  const url = pageUrl(card)
  const image = `${SITE}cards/${card.slug}.png?v=${version}`
  const links = shareLinks(card)
  const title = `@${card.login} · Contributor No. ${card.number} · Awesome Daily Minigames`
  const what = card.entries === 1 && card.names.length === 1 ? `added ${card.names[0]}` : `added ${plural(card.entries, 'game')}`
  const description = `@${card.login} ${what} to Awesome Daily Minigames, a free list of ${card.gameCount} daily games. Find your next daily puzzle.`
  const alt = `Contributor card for @${card.login}: contributor No. ${card.number}, ${plural(card.entries, 'game')} added, rank ${card.rank} of ${card.total}.`
  return `<!doctype html>
<html lang="en" data-theme="auto">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}" />
    <link rel="canonical" href="${esc(url)}" />
    <meta property="og:type" content="profile" />
    <meta property="og:site_name" content="Awesome Daily Minigames" />
    <meta property="og:title" content="${esc(title)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:url" content="${esc(url)}" />
    <meta property="og:image" content="${esc(image)}" />
    <meta property="og:image:width" content="${W}" />
    <meta property="og:image:height" content="${H}" />
    <meta property="og:image:alt" content="${esc(alt)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:site" content="@${X_HANDLE}" />
    <meta name="twitter:title" content="${esc(title)}" />
    <meta name="twitter:description" content="${esc(description)}" />
    <meta name="twitter:image" content="${esc(image)}" />
    <meta name="twitter:image:alt" content="${esc(alt)}" />
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='6' fill='%236aaa64'/%3E%3Crect x='6' y='6' width='9' height='9' rx='2' fill='%23fff'/%3E%3Crect x='17' y='6' width='9' height='9' rx='2' fill='%23c9b458'/%3E%3Crect x='6' y='17' width='9' height='9' rx='2' fill='%23c9b458'/%3E%3Crect x='17' y='17' width='9' height='9' rx='2' fill='%23fff'/%3E%3C/svg%3E" />
    <link rel="stylesheet" href="../../assets/styles.css" />
  </head>
  <body>
    <main class="shell sharepage">
      <a class="sharepage__home" href="../../">← Awesome Daily Minigames</a>
      <h1 class="sharepage__title">@${esc(card.login)}’s contributor card</h1>
      <p class="sharepage__lede">
        Contributor No. ${card.number}, who ${esc(what)} to the list. Thank you!
      </p>
      <img class="sharecard" src="../../cards/${card.slug}.png?v=${version}" width="${W}" height="${H}" alt="${esc(alt)}" />
      <div class="share-actions" role="group" aria-label="Share this card">
        <a class="button share-actions__x" href="${esc(links.x)}" target="_blank" rel="noopener">Share on X</a>
        <a class="button button--ghost" href="${esc(links.linkedin)}" target="_blank" rel="noopener">LinkedIn</a>
        <a class="button button--ghost" href="${esc(links.bluesky)}" target="_blank" rel="noopener">Bluesky</a>
        <a class="button button--ghost" href="../../cards/${card.slug}.png" download="${card.slug}-daily-minigames-card.png">Download</a>
        <button class="button button--ghost" type="button" data-copy="${esc(url)}">Copy link</button>
      </div>
      <div class="sharepage__next">
        <a class="button button--primary" href="../../">Browse ${card.gameCount} free daily games</a>
        <a class="button button--ghost" href="${REPO_URL}">★ Star the list on GitHub</a>
      </div>
      <p class="sharepage__own">
        Not you? <a href="../../#card">Find your own card</a>, or
        <a href="${SUGGEST_URL}">suggest a game</a> to get one.
      </p>
    </main>
    <script>
      for (const button of document.querySelectorAll('[data-copy]')) {
        button.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(button.dataset.copy)
            button.textContent = 'Link copied'
          } catch {
            prompt('Copy this link:', button.dataset.copy)
          }
        })
      }
    </script>
  </body>
</html>
`
}

/* ------------------------------------------------------------------ main */

async function main() {
  const ladder = JSON.parse(await readFile(path.join(DOCS, 'contributors.json'), 'utf8'))
  const games = JSON.parse(await readFile(path.join(DOCS, 'games.json'), 'utf8'))
  const cards = cardData(ladder, games)

  const { Resvg } = await import('@resvg/resvg-js')
  const { fit, toPng } = makeRenderer(Resvg)

  // Only ever delete what this script makes.
  await rm(path.join(DOCS, 'cards'), { recursive: true, force: true })
  await rm(path.join(DOCS, 'c'), { recursive: true, force: true })
  await mkdir(path.join(DOCS, 'cards'), { recursive: true })

  const images = await mapLimit(cards, 8, (card) => fetchAvatar(card.avatar))

  let failed = 0
  const manifest = {}
  for (const [i, card] of cards.entries()) {
    try {
      const svg = cardSvg(card, images[i], fit)
      const version = createHash('sha1').update(svg).digest('hex').slice(0, 10)
      await writeFile(path.join(DOCS, 'cards', `${card.slug}.png`), toPng(svg))
      await mkdir(path.join(DOCS, 'c', card.slug), { recursive: true })
      await writeFile(path.join(DOCS, 'c', card.slug, 'index.html'), sharePage(card, version))
      manifest[card.slug] = { login: card.login, version, page: pageUrl(card), ...shareLinks(card) }
    } catch (error) {
      failed++
      warn(`card for ${card.login}: ${error.message}`)
    }
  }

  await writeFile(path.join(DOCS, 'cards', 'cards.json'), `${JSON.stringify(manifest)}\n`)
  await writeFile(path.join(DOCS, 'social.png'), toPng(socialSvg(cards, images, cards[0]?.gameCount ?? 0, fit)))

  const avatars = images.filter(Boolean).length
  console.log(`Made ${cards.length - failed} contributor cards (${avatars} with avatars) and social.png.`)
  if (failed && STRICT) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    warn(`contributor cards skipped: ${error.stack ?? error.message}`)
    if (STRICT) process.exitCode = 1
  })
}
