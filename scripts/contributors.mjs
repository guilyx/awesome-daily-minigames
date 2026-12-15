#!/usr/bin/env node
/**
 * Writes docs/contributors.json: the people outside the maintainer team whose
 * contributions were merged, ranked for the contributor ladder on the site.
 *
 * Credit goes to whoever brought the game in:
 *   - a pull request credits its author;
 *   - a `claude/issue-N` pull request is opened by the maintainer's automation
 *     from issue #N, so it credits whoever opened that issue.
 * Maintainers and bots are left out. Contributors are ranked by entries added
 * (games and resources), then by merged contributions, then by who came first.
 *
 * GitHub is the source of truth, so this needs the network and runs on main
 * only (Regenerate and Deploy site), never in pull request CI. The output file
 * doubles as a cache: a merged pull request never changes, so only the ones
 * merged since the last run are looked up. If GitHub cannot be reached the
 * committed file is kept and the script exits 0 — a slightly stale ladder must
 * never block a deploy.
 *
 * GITHUB_TOKEN is used when present; the repository is public, so it is
 * optional for a local run.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/data.mjs'

const REPO = process.env.GITHUB_REPOSITORY ?? 'guilyx/awesome-daily-minigames'
const MAINTAINERS = ['guilyx']
// The default branch was `master` before it was renamed; merges into feature branches do not count.
const LIST_BRANCHES = ['main', 'master']
const OUT = join(ROOT, 'docs', 'contributors.json')
const AUTOMATION_BRANCH = /^claude\/issue-(\d+)$/

// Lines that add an entry, per file, capturing the entry's name. Entries are counted by
// name, so a game sent in several files or several pull requests counts once, and a
// name that is both removed and added (an edit, a move) is a contribution but no new entry.
// Before data/ existed, and in the odd pull request since, entries went straight into the
// README as `- [Name](https://…) - description`; contents links point at `#anchors` instead.
const ENTRY_NAME = {
  'data/games.yml': /^\s*- name:\s*(.+)$/,
  'data/resources.yml': /^\s*- name:\s*(.+)$/,
  'README.md': /^- (?:[^[\s]+ )?\[([^\]]+)\]\(https?:/,
  'docs/games.json': /^\s*"name":\s*"(.+)",?$/,
}

const normalise = (name) => name.trim().replace(/^["']|["']$/g, '').trim()

async function api(path) {
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'awesome-daily-minigames-contributors',
  }
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`

  // GitHub answers the odd request with a 5xx or a rate limit; retry those before giving up.
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers }).catch((error) => error)
    const transient = response instanceof Error || response.status >= 500 || response.status === 429
    if (!transient || attempt === 4) {
      if (response instanceof Error) throw response
      if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`)
      return response.json()
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt))
  }
}

async function paginate(path) {
  const items = []
  for (let page = 1; ; page++) {
    const batch = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

const isBot = (user) => user?.type === 'Bot' || /\[bot\]$/.test(user?.login ?? '')
const day = (timestamp) => timestamp.slice(0, 10)

/** Names of the entries a pull request adds, across every file that lists entries. */
async function entriesAdded(number) {
  const added = new Map()
  for (const file of await paginate(`/pulls/${number}/files`)) {
    const pattern = ENTRY_NAME[file.filename]
    if (!pattern || !file.patch) continue
    const plus = new Set()
    const minus = new Set()
    for (const line of file.patch.split('\n')) {
      const name = pattern.exec(line.slice(1))?.[1]
      if (!name) continue
      if (line.startsWith('+')) plus.add(normalise(name))
      else if (line.startsWith('-')) minus.add(normalise(name))
    }
    for (const name of plus) {
      if (!minus.has(name) && !added.has(name.toLowerCase())) added.set(name.toLowerCase(), name)
    }
  }
  return [...added.values()].sort((a, b) => a.localeCompare(b, 'en'))
}

/** One ledger record per merged pull request; `login: null` means nobody outside the maintainers is credited. */
async function recordFor(pull) {
  const record = { number: pull.number, title: pull.title, merged: day(pull.merged_at), login: null }
  const issue = pull.head?.repo?.full_name === REPO && AUTOMATION_BRANCH.exec(pull.head.ref)?.[1]

  let author = pull.user
  if (issue) {
    author = (await api(`/issues/${issue}`)).user
    record.issue = Number(issue)
  }
  if (!author || isBot(author) || MAINTAINERS.includes(author.login)) return record

  record.login = author.login
  record.userId = author.id
  record.added = await entriesAdded(pull.number)
  return record
}

function ladder(records) {
  const people = new Map()
  for (const record of records) {
    if (!record.login) continue
    const person = people.get(record.login) ?? {
      login: record.login,
      avatar: `https://avatars.githubusercontent.com/u/${record.userId}?v=4`,
      url: `https://github.com/${record.login}`,
      names: new Set(),
      contributions: 0,
      first: record.merged,
      last: record.merged,
      recent: [],
    }
    for (const name of record.added) person.names.add(name.toLowerCase())
    person.entries = person.names.size
    person.contributions += 1
    if (record.merged < person.first) person.first = record.merged
    if (record.merged > person.last) person.last = record.merged
    person.recent.push({
      title: record.title,
      url: `https://github.com/${REPO}/${record.issue ? `issues/${record.issue}` : `pull/${record.number}`}`,
      merged: record.merged,
    })
    people.set(record.login, person)
  }

  const ranked = [...people.values()].sort(
    (a, b) =>
      b.entries - a.entries ||
      b.contributions - a.contributions ||
      a.first.localeCompare(b.first) ||
      a.login.localeCompare(b.login),
  )

  // Competition ranking: equal entries and contributions share a rank (1, 2, 2, 4).
  ranked.forEach((person, index) => {
    const previous = ranked[index - 1]
    person.rank =
      previous && previous.entries === person.entries && previous.contributions === person.contributions
        ? previous.rank
        : index + 1
    person.recent = person.recent.sort((a, b) => b.merged.localeCompare(a.merged)).slice(0, 3)
  })

  return ranked.map(({ rank, names, ...person }) => ({ rank, ...person }))
}

async function main() {
  const previous = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : { pulls: {} }
  const known = new Map(Object.values(previous.pulls ?? {}).map((record) => [record.number, record]))

  const mergedPulls = (await paginate('/pulls?state=closed')).filter((pull) => pull.merged_at)

  // A branch counts when it was itself merged into one that counts, as when contributors'
  // pull requests were collected on a temporary branch that was then merged into the list.
  const listBranches = new Set(LIST_BRANCHES)
  for (let grew = true; grew; ) {
    grew = false
    for (const pull of mergedPulls) {
      const ownBranch = pull.head?.repo?.full_name === REPO
      if (ownBranch && listBranches.has(pull.base.ref) && !listBranches.has(pull.head.ref)) {
        listBranches.add(pull.head.ref)
        grew = true
      }
    }
  }
  const merged = mergedPulls.filter((pull) => listBranches.has(pull.base.ref))
  let looked = 0
  for (const pull of merged) {
    if (known.has(pull.number)) continue
    known.set(pull.number, await recordFor(pull))
    looked++
  }

  const records = [...known.values()].sort((a, b) => a.number - b.number)
  const contributors = ladder(records)
  const output = {
    repository: REPO,
    // The newest merge date rather than "now", so an unchanged ladder writes an identical file.
    updated: records.reduce((latest, record) => (record.merged > latest ? record.merged : latest), ''),
    maintainers: MAINTAINERS,
    contributors,
    pulls: Object.fromEntries(records.map((record) => [record.number, record])),
  }

  writeFileSync(OUT, `${JSON.stringify(output, null, 2)}\n`)
  console.log(
    `ok  docs/contributors.json: ${contributors.length} contributors from ${records.length} merged pull requests (${looked} looked up)`,
  )
}

main().catch((error) => {
  console.warn(`warn  contributors not refreshed, keeping docs/contributors.json as committed: ${error.message}`)
})
