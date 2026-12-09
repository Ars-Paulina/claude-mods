import type { Register } from 'claude-code'

import { add, age, candidates, type Entry, fit, isRefusedName, merge, openMessage, patch, split, type Tag } from './files'

const PANE = 'opener'
const TITLE = 'Opener'
const EDITS = new Set(['Write', 'Edit', 'NotebookEdit'])
const TAG_COLOR: Record<Tag, string> = { NEW: 'green', EDIT: 'yellow', SEEN: 'cyan', GONE: 'red' }

type Mode = 'default' | 'editor' | 'folder'

// Module state starts over on a reload; session.start runs again then and fills it.
const S = { cwd: '', home: '', opening: new Set<string>() }

// One list per session. Asked each time, never cached: a /clear moves on to a new
// session id without a session.start, and the new conversation starts with no files.
async function keyOf($: any) {
  return `session:${await $.session.id()}`
}

const STALE_MS = 30 * 86_400_000

// ponytail: scans every key at each start; fine for hundreds of sessions, index the keys if it ever gets slow.
async function prune($: any, keep: string) {
  const now = await $.clock.now()
  for (const k of (await $.store.keys()) as string[]) {
    if (k === keep) continue
    // Lists from before the per-session change were keyed by folder ("files:/path"): never read again.
    if (k.startsWith('files:')) { await $.store.delete(k); continue }
    if (!k.startsWith('session:')) continue
    const l = (await $.store.get(k)) as Entry[] | undefined
    if (!Array.isArray(l) || !l.length || now - Math.max(...l.map(x => x.at)) > STALE_MS) await $.store.delete(k)
  }
}
async function homeOf($: any) {
  if (!S.home) S.home = String((await $.env.get('HOME')) ?? '')
  return S.home
}
// One row per file: a symlink and its target are the same file, so both are keyed by the target.
async function realOf($: any, path: string): Promise<string | null> {
  const st = await $.fs.stat(path).catch(() => null)
  return st?.kind === 'file' ? (st.realPath ?? path) : null
}
async function listOf($: any): Promise<Entry[]> {
  return ((await $.store.get(await keyOf($))) as Entry[] | undefined) ?? []
}

// Read, change, write only if no other session wrote in between; retry a few times.
async function save($: any, change: (list: Entry[]) => Entry[]) {
  const key = await keyOf($)
  for (let i = 0; i < 5; i++) {
    const held = await $.store.get(key, { isVersioned: true })
    // Engines before isVersioned (e.g. 2.1.331) hand back the bare list: plain write then.
    if (!held || Array.isArray(held) || !('version' in held)) {
      await $.store.set(key, change((held as Entry[] | undefined) ?? []))
      return
    }
    const next = change((held.value as Entry[] | undefined) ?? [])
    const r = await $.store.set(key, next, { ifVersion: held.version })
    if (r.isSet) return
  }
  $.ui.log('opener: store busy, one update dropped')
}

// `/pause resume` in a new session leaves ~/.claude/pause/adopt/<this id>.txt naming the paused
// session (written by ~/.claude/scripts/pause-note.py). Copy that session's list into ours, once.
async function adopt($: any) {
  const f = `${await homeOf($)}/.claude/pause/adopt/${await $.session.id()}.txt`
  if (!(await $.fs.exists(f))) return
  const old = String(await $.fs.read(f)).trim()
  await $.fs.remove(f)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(old)) return
  const theirs = ((await $.store.get(`session:${old}`)) as Entry[] | undefined) ?? []
  if (theirs.length) await save($, list => merge(list, theirs))
}

async function open($: any, path: string, mode: Mode) {
  // Claimed before any await, so a second press while this one runs does nothing.
  if (S.opening.has(path)) return
  S.opening.add(path)
  try {
    if (!path.startsWith('/')) return $.ui.toast(`Opener: not an absolute path: ${path}`)
    const target = mode === 'folder' ? path.slice(0, path.lastIndexOf('/')) || '/' : path
    if (mode !== 'folder') {
      if (isRefusedName(path)) return $.ui.toast(`Opener: won't launch ${path} (it could run a program)`)
      const x = await $.process.run(['test', '-x', path]).catch(() => ({ exitCode: 1 }))
      if (x.exitCode === 0) return $.ui.toast(`Opener: won't launch ${path} (it is executable)`)
    }
    const helper = `${await homeOf($)}/.claude/bin/open-for-user`
    if (!(await $.fs.exists(helper))) return $.ui.toast(`Opener: ${openMessage(127).text} (${helper})`)
    const argv = mode === 'editor' ? [helper, '--editor', target] : [helper, target]
    let code: number | null = null
    let timedOut = false
    try {
      code = (await $.process.run(argv, { timeoutMs: 15000 })).exitCode
    } catch (err) {
      const msg = String(err)
      if (/time/i.test(msg)) timedOut = true
      else code = /ENOENT|not found/i.test(msg) ? 127 : -1
    }
    const m = openMessage(code, timedOut)
    $.ui.toast(`${m.ok ? 'Opened' : 'Opener'}: ${split(path, S.home).name} — ${m.text}`)
    await save($, list => patch(list, path, m.gone ? { tag: 'GONE', note: m.text } : { note: m.ok ? undefined : m.text }))
  } finally {
    S.opening.delete(path)
  }
}

async function copy($: any, path: string, surface?: string) {
  const r = await $.ui.copy({ text: path, surface }).catch((err: unknown) => ({ isCopied: false, reason: String(err) }))
  $.ui.toast(r.isCopied ? `Copied ${path}` : `Couldn't copy (${r.reason}). Path: ${path}`)
}


export const register: Register = (on, options) => {
  if (options.enabled === false) return

  on('session.start', async ($, e, next) => {
    S.cwd = e.cwd
    try {
      await $.command.register({ name: 'open', description: 'Open the Opener pane: files this session edited or named' })
      await homeOf($)
      await prune($, await keyOf($)).catch((err: unknown) => $.ui.log(`opener: prune failed: ${String(err)}`))
      // Files deleted since the list was saved show as GONE; GONE files that are back show as SEEN.
      const list = await listOf($)
      const flip = new Map<string, Tag>()
      for (const item of list) {
        const exists = await $.fs.exists(item.path)
        if (item.tag !== 'GONE' && !exists) flip.set(item.path, 'GONE')
        if (item.tag === 'GONE' && exists) flip.set(item.path, 'SEEN')
      }
      if (flip.size) await save($, l => l.map(x => (flip.has(x.path) ? { ...x, tag: flip.get(x.path)!, note: undefined } : x)))
      // Unasked, the engine seats it only where the terminal is wide enough.
      if (e.isInteractive && list.length) void $.ui.open({ id: PANE, title: TITLE })
    } catch (err) {
      $.ui.log(`opener: start failed: ${String(err)}`)
    }
    return next(e)
  })

  on('command.run', { command: 'open' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE, focus: true })
    return { text: 'Opener pane opened. Enter or click opens a file; tab moves to edit / dir / copy.' }
  })

  on('tool.call', async ($, e, next) => {
    // Subagents' edits are out of scope for v1 (README); only the main loop is listed.
    if (!EDITS.has(e.tool) || e.agentId) return next(e)
    const path = String((e.tool === 'NotebookEdit' ? (e as any).notebook_path : (e as any).file_path) ?? '')
    let existed = true
    try {
      if (path.startsWith('/')) existed = await $.fs.exists(path)
    } catch {}
    const ran = await next(e)
    // A failure here must never change the tool's result, so errors only log.
    if (path.startsWith('/') && ran.deny === undefined && !ran.isError) try {
      const tag: Tag = e.tool === 'Write' && !existed ? 'NEW' : 'EDIT'
      const at = await $.clock.now()
      const real = (await realOf($, path)) ?? path
      await save($, list => add(list, { path: real, tag, at }))
    } catch (err) {
      $.ui.log(`opener: record failed: ${String(err)}`)
    }
    return ran
  }).catch((_$, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) await adopt($).catch((err: unknown) => $.ui.log(`opener: adopt failed: ${String(err)}`))
    if (!e.agentId && e.answer) try {
      const found: string[] = []
      for (const p of candidates(e.answer, S.cwd || String(await $.session.cwd()), await homeOf($))) {
        const real = await realOf($, p)
        if (real) found.push(real)
      }
      if (found.length) {
        const at = await $.clock.now()
        await save($, list => merge(list, found.map(path => ({ path, tag: 'SEEN' as const, at }))))
      }
    } catch (err) {
      $.ui.log(`opener: reply scan failed: ${String(err)}`)
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await listOf($)
    const now = await $.clock.now()
    const homeDir = await homeOf($)
    const cols = Math.max(30, Number((e.props as any)?.bodyColumns ?? 60))

    if (list.length === 0) return <Text dimColor>No files yet. Files Claude edits or names show up here.</Text>

    return (
      <Box flexDirection="column">
        {list.map(item => {
          const { name, dir } = split(item.path, homeDir)
          // Room left after the tag and the edit / dir / copy buttons (about 24 columns).
          const shown = fit(name, Math.max(8, cols - 24))
          const tail = fit(` ${dir} · ${age(now - item.at)}${item.note ? ' · ' + item.note : ''}`, Math.max(0, cols - shown.length - 24))
          return (
            <Box key={item.path} flexDirection="row">
              <Button key={`open:${item.path}`} onPress={() => void open($, item.path, 'default')}>
                <Text color={TAG_COLOR[item.tag]}>{item.tag.padEnd(5)}</Text>
                <Text weight="bold">{shown}</Text>
                <Text dimColor>{tail}</Text>
              </Button>
              <Button key={`edit:${item.path}`} plain dimColor label=" edit" onPress={() => void open($, item.path, 'editor')} />
              <Button key={`dir:${item.path}`} plain dimColor label=" dir" onPress={() => void open($, item.path, 'folder')} />
              <Button key={`copy:${item.path}`} plain dimColor label=" copy" onPress={(p: any) => void copy($, item.path, p?.surface)} />
            </Box>
          )
        })}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const list = await listOf($)
    const top = list.find(x => x.tag !== 'GONE')
    if (!top) return next(e)
    // Other bands (session-board, statusline) share this spot: keep whatever is beneath us.
    const below = await next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const { name } = split(top.path, await homeOf($))
    return (
      <Box flexDirection="column">
        <Box>
          <Text dimColor>Opener: </Text>
          <Button key="open-latest" plain label={`${top.tag} ${name}`} onPress={() => void open($, top.path, 'default')} />
          <Text dimColor> · {list.length} file{list.length === 1 ? '' : 's'} · /open</Text>
        </Box>
        {below ?? []}
      </Box>
    )
  })
}
