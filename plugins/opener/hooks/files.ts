// Pure logic for the Opener mod: no `$`, so every rule here is unit-tested directly.

export type Tag = 'NEW' | 'EDIT' | 'SEEN' | 'GONE'
export type Entry = { path: string; tag: Tag; at: number; note?: string }

export const CAP = 200
export const MAX_CANDIDATES = 50

// A file Claude wrote or edited stays marked that way; a later mention never downgrades it.
const STRONG: Tag[] = ['NEW', 'EDIT']

/** Adds or refreshes one entry, newest first, capped. */
export function add(list: readonly Entry[], entry: Entry): Entry[] {
  const old = list.find(e => e.path === entry.path)
  let tag = entry.tag
  if (old && STRONG.includes(old.tag) && entry.tag === 'SEEN') tag = old.tag
  if (old && old.tag === 'NEW' && entry.tag === 'EDIT') tag = 'NEW'
  const next = { path: entry.path, tag, at: Math.max(entry.at, old?.at ?? 0) }
  return [next, ...list.filter(e => e.path !== entry.path)].sort((a, b) => b.at - a.at).slice(0, CAP)
}

/** Merges a list another session stored with ours, entry by entry. */
export function merge(stored: readonly Entry[], ours: readonly Entry[]): Entry[] {
  return ours.reduce<Entry[]>((acc, e) => add(acc, e), [...stored])
}

/** Sets a field on one entry without moving it. */
export function patch(list: readonly Entry[], path: string, change: Partial<Entry>): Entry[] {
  return list.map(e => (e.path === path ? { ...e, ...change } : e))
}

/** Collapses `.`, `..` and doubled slashes in an absolute path. */
export function normalize(abs: string): string {
  const out: string[] = []
  for (const part of abs.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return '/' + out.join('/')
}

/** Turns a path as written in a reply into an absolute one, or null. */
export function resolve(raw: string, cwd: string, home: string): string | null {
  if (raw.startsWith('~/')) return normalize(home + raw.slice(1))
  if (raw.startsWith('/')) return normalize(raw)
  if (/^\.{0,2}\/|^[\w.-]+\//.test(raw) || /^[\w-]+\.[A-Za-z0-9]{1,8}$/.test(raw)) return normalize(cwd + '/' + raw)
  return null
}

// A path-shaped run of characters: starts with /, ~/, ./ or ../, or is a word with a slash or a file extension.
const TOKEN = /(?:~\/|\.{1,2}\/|\/)?[\w@%+=,.~-]+(?:\/[\w@%+=,.~-]+)*\/?/g

/**
 * Candidate file paths named in a reply, absolute, deduped, at most MAX_CANDIDATES.
 * Callers still check each exists as a regular file: this only finds the shapes.
 */
export function candidates(text: string, cwd: string, home: string): string[] {
  const found = new Set<string>()
  // Drop URLs first so their path part is never read as a file.
  const clean = text
    .replace(/[a-z][\w+.-]*:\/\/\S+/gi, ' ')
    // Shell-quoted parts glued to a slash, as in '/a/b c'/page.html, read as one path.
    .replace(/(?<=[\w.-])['"](?=\/)|['"](?=\/)/g, '')
  for (const m of clean.matchAll(TOKEN)) {
    let raw = m[0]
    raw = raw.replace(/[.,;:!?)\]}'"`]+$/, '') // trailing punctuation
    raw = raw.replace(/:\d+(?::\d+)?$/, '') // file.ts:42 or file.ts:42:7
    if (!raw || raw.endsWith('/')) continue
    if (/^\d[\d.]*$/.test(raw) || /^v?\d+\.\d+/.test(raw)) continue // versions, numbers
    if (!raw.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(raw)) continue // a bare word
    const abs = resolve(raw, cwd, home)
    if (abs) found.add(abs)
    if (found.size >= MAX_CANDIDATES) break
  }
  return [...found]
}

// Files that would run something when the desktop "opens" them.
const REFUSED = /\.(desktop|sh|bash|zsh|appimage|run|bin|exe|deb|rpm|jar)$/i

export function isRefusedName(path: string): boolean {
  return REFUSED.test(path)
}

/** What a row shows after open-for-user answers; exit codes from its header. */
export function openMessage(code: number | null, timedOut = false): { ok: boolean; text: string; gone?: true } {
  if (timedOut) return { ok: false, text: 'still opening? no answer after 15s' }
  switch (code) {
    case 0: return { ok: true, text: 'opened' }
    case 64: return { ok: false, text: 'open-for-user refused the arguments' }
    case 66: return { ok: false, text: 'file not found', gone: true }
    case 69: return { ok: false, text: 'no working display' }
    case 70: return { ok: false, text: 'no launcher installed for this file' }
    case 71: return { ok: false, text: 'may have opened as a tab, check the window' }
    case 127: return { ok: false, text: 'open-for-user not found' }
    default: return { ok: false, text: `open-for-user exited ${code}` }
  }
}

export function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

/** Row parts: file name, folder with HOME as ~. */
export function split(path: string, home: string): { name: string; dir: string } {
  const i = path.lastIndexOf('/')
  const dir = path.slice(0, i) || '/'
  return { name: path.slice(i + 1), dir: home && (dir === home || dir.startsWith(home + '/')) ? '~' + dir.slice(home.length) : dir }
}

/** Cuts a string to n columns with an ellipsis. */
export function fit(s: string, n: number): string {
  return s.length <= n ? s : n <= 1 ? s.slice(0, n) : s.slice(0, n - 1) + '…'
}
