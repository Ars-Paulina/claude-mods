import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'opener',
  component: 'Pane',
  requestId: 'opener',
  surface: 'terminal',
  props: { title: 'Opener', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const BAND = { plugin: 'opener', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 20, bodyColumns: 120, scroll: { offset: 0, bodyRows: 19 }, view: {} } } as never

// A tiny engine: files that exist, a store, HOME, and what open-for-user answers.
function world(on: any, init: { files?: string[]; exits?: number[]; tool?: object; toasts?: string[]; ran?: string[][]; executable?: string[]; links?: Record<string, string>; store?: Record<string, unknown>; now?: number; deleted?: string[]; texts?: Record<string, string> } = {}) {
  const files = new Set([...(init.files ?? []), '/h/.claude/bin/open-for-user'])
  mock.env(on, { HOME: '/h' })
  if (!init.deleted) mock.store(on, init.store)
  else {
    // A bare store that also records deletes (mock.store's hooks can't be wrapped).
    const kept = new Map(Object.entries(init.store ?? {}))
    on('store.get', (_: any, e: any) => ({ value: kept.get(e.key) }))
    on('store.set', (_: any, e: any) => { kept.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
    on('store.delete', (_: any, e: any) => { init.deleted!.push(e.key); kept.delete(e.key); return { value: undefined } })
    on('store.keys', () => ({ value: [...kept.keys()] }))
  }
  const session = { id: 's1' }
  on('session.id', () => ({ value: session.id }))
  const clock = mock.clock(on, { now: init.now ?? 1_000_000 })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/h/proj' }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', (_: any, e: any) => { init.toasts?.push(e.text); return { value: undefined } })
  on('fs.exists', (_: any, e: any) => ({ value: files.has(e.path) }))
  on('fs.read', (_: any, e: any) => ({ value: init.texts?.[e.path] ?? '' }))
  on('fs.remove', (_: any, e: any) => { files.delete(e.path); return { value: undefined } })
  on('fs.stat', (_: any, e: any) => {
    if (!files.has(e.path)) throw new Error('ENOENT')
    const real = init.links?.[e.path]
    return { value: { kind: 'file', size: 1, mtimeMs: 0, isLink: !!real, ...(real ? { realPath: real } : {}) } }
  })
  on('process.run', (_: any, e: any) => {
    const argv = [...e.argv]
    if (argv[0] === 'test') return { value: { exitCode: init.executable?.includes(argv[2]) ? 0 : 1, stdout: '', stderr: '' } }
    init.ran?.push(argv)
    return { value: { exitCode: init.exits?.shift() ?? 0, stdout: '', stderr: '' } }
  })
  on('tool.call', (_: any, e: any) => {
    files.add(e.file_path ?? e.notebook_path)
    return init.tool ?? { result: {} }
  })
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('ui.render', ($: any, e: any) => { const { Box } = $.ui.resolve(e); return <Box key="beneath" /> })
  return { files, clock, session }
}

const start = ($: any) => $.session.start({ cwd: '/h/proj', surface: 'terminal', isInteractive: true })
const rows = async ($: any) => {
  const ui = await $.ui.mount(PANE as any)
  const text = JSON.stringify(await ui.drawn())
  return { ui, text }
}

test('Write to a new file is NEW, Edit of an existing file is EDIT', async ($, on) => {
  world(on, { files: ['/h/proj/old.md'] })
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/h/proj/page.html', content: 'x' } as any)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/old.md', old_string: 'a', new_string: 'b' } as any)
  const { ui, text } = await rows($)
  expect(text).toContain('NEW')
  expect(text).toContain('page.html')
  expect(text).toContain('EDIT')
  expect(text).toContain('old.md')
  expect(text.indexOf('old.md')).toBeLessThan(text.indexOf('page.html'))
  await ui.unmount()
})

test('a failed or denied tool call records nothing', async ($, on) => {
  world(on, { tool: { result: 'boom', isError: true } })
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/h/proj/a.md', content: 'x' } as any)
  const { ui, text } = await rows($)
  expect(text).toContain('No files yet')
  await ui.unmount()
})

test('a reply naming a real file adds it as SEEN; a missing one is dropped', async ($, on) => {
  world(on, { files: ['/h/proj/notes.md'] })
  await start($)
  await ($ as any).turn.complete({ answer: 'Open `notes.md` and /h/proj/ghost.md.', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const { ui, text } = await rows($)
  expect(text).toContain('SEEN')
  expect(text).toContain('notes.md')
  expect(text).not.toContain('ghost.md')
  await ui.unmount()
})

test('pressing a row runs open-for-user once, even when pressed twice', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  const { clock } = world(on, { files: ['/h/proj/old.md'], ran, toasts })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/old.md', old_string: 'a', new_string: 'b' } as any)
  const { ui } = await rows($)
  await Promise.all([ui.press({ key: 'open:/h/proj/old.md' }), ui.press({ key: 'open:/h/proj/old.md' })])
  await clock.settle()
  expect(ran).toEqual([['/h/.claude/bin/open-for-user', '/h/proj/old.md']])
  expect(toasts.some(t => t.includes('opened'))).toBe(true)
  await ui.press({ key: 'edit:/h/proj/old.md' })
  await ui.press({ key: 'dir:/h/proj/old.md' })
  expect(ran.slice(1)).toEqual([['/h/.claude/bin/open-for-user', '--editor', '/h/proj/old.md'], ['/h/.claude/bin/open-for-user', '/h/proj']])
  await ui.unmount()
})

test('exit 71 says the page may have opened as a tab; 66 marks the row GONE', async ($, on) => {
  const toasts: string[] = []
  world(on, { files: ['/h/proj/a.html', '/h/proj/b.md'], exits: [71, 66], toasts })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/a.html', old_string: 'a', new_string: 'b' } as any)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/b.md', old_string: 'a', new_string: 'b' } as any)
  const { ui } = await rows($)
  await ui.press({ key: 'open:/h/proj/a.html' })
  await ui.press({ key: 'open:/h/proj/b.md' })
  expect(toasts.some(t => t.includes('may have opened as a tab'))).toBe(true)
  await ui.unmount()
  const again = await rows($)
  expect(again.text).toContain('GONE')
  await again.ui.unmount()
})

test('executables are refused without running open-for-user', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  world(on, { files: ['/h/proj/run.sh'], ran, toasts })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/run.sh', old_string: 'a', new_string: 'b' } as any)
  const { ui } = await rows($)
  await ui.press({ key: 'open:/h/proj/run.sh' })
  expect(ran).toEqual([])
  expect(toasts.some(t => t.includes("won't launch"))).toBe(true)
  await ui.unmount()
})

test('the band shows the newest file, and nothing when empty', async ($, on) => {
  world(on, { files: ['/h/proj/old.md'] })
  await start($)
  const empty = await $.ui.mount(BAND)
  expect(JSON.stringify(await empty.drawn())).not.toContain('Opener')
  await empty.unmount()
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/old.md', old_string: 'a', new_string: 'b' } as any)
  const band = await $.ui.mount(BAND)
  const text = JSON.stringify(await band.drawn())
  expect(text).toContain('EDIT old.md')
  expect(text).toContain('/open')
  expect(text).toContain('beneath') // other mods' bands still show under ours
  await band.unmount()
})

test('each session sees only its own files; going back to a session brings its list back', async ($, on) => {
  const w = world(on, { files: ['/h/proj/a.md'] })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/a.md', old_string: 'a', new_string: 'b' } as any)
  w.session.id = 's2' // a second session in the same folder
  await start($)
  let r = await rows($)
  expect(r.text).toContain('No files yet')
  await r.ui.unmount()
  w.session.id = 's1' // resumed
  await start($)
  r = await rows($)
  expect(r.text).toContain('a.md')
  await r.ui.unmount()
})

test('start drops old folder-keyed lists and lists idle for 30 days', async ($, on) => {
  const day = 86_400_000
  const deleted: string[] = []
  world(on, {
    now: 40 * day,
    deleted,
    store: {
      'files:/h/proj': [{ path: '/h/proj/x.md', tag: 'EDIT', at: 39 * day }],
      'session:old': [{ path: '/h/proj/y.md', tag: 'EDIT', at: 5 * day }],
      'session:recent': [{ path: '/h/proj/z.md', tag: 'EDIT', at: 20 * day }],
      other: 1,
    },
  })
  await start($)
  expect(deleted.sort()).toEqual(['files:/h/proj', 'session:old'])
})

test('/pause resume in a new session brings the paused session\'s list along, once', async ($, on) => {
  const handoff = '/h/.claude/pause/adopt/s1.txt'
  const w = world(on, {
    files: [handoff, '/h/proj/a.md'],
    texts: { [handoff]: 'old-id\n' },
    store: { 'session:old-id': [{ path: '/h/proj/a.md', tag: 'EDIT', at: 5 }] },
  })
  await start($)
  await ($ as any).turn.complete({ answer: 'Resumed.' })
  const r = await rows($)
  expect(r.text).toContain('a.md')
  expect(r.text).toContain('EDIT')
  await r.ui.unmount()
  expect(w.files.has(handoff)).toBe(false)
})

test('a handoff naming a bad id is dropped and adopts nothing', async ($, on) => {
  const handoff = '/h/.claude/pause/adopt/s1.txt'
  const w = world(on, { files: [handoff], texts: { [handoff]: '../../etc' }, store: { 'session:../../etc': [{ path: '/x.md', tag: 'EDIT', at: 5 }] } })
  await start($)
  await ($ as any).turn.complete({ answer: 'Resumed.' })
  const r = await rows($)
  expect(r.text).toContain('No files yet')
  await r.ui.unmount()
  expect(w.files.has(handoff)).toBe(false)
})

test('a symlink and its target share one row', async ($, on) => {
  world(on, { files: ['/h/proj/link.md', '/h/real/doc.md'], links: { '/h/proj/link.md': '/h/real/doc.md' } })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/link.md', old_string: 'a', new_string: 'b' } as any)
  await ($ as any).turn.complete({ answer: 'See /h/real/doc.md and /h/proj/link.md.' })
  const { ui, text } = await rows($)
  expect(text.split('"open:').length - 1).toBe(1)
  expect(text).toContain('"open:/h/real/doc.md"')
  expect(text).not.toContain('link.md')
  expect(text).toContain('EDIT')
  await ui.unmount()
})

test('a GONE file that is back shows again at session start', async ($, on) => {
  const w = world(on, { files: ['/h/proj/a.md'] })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/a.md', old_string: 'a', new_string: 'b' } as any)
  w.files.delete('/h/proj/a.md')
  await start($)
  let r = await rows($)
  expect(r.text).toContain('GONE')
  await r.ui.unmount()
  w.files.add('/h/proj/a.md')
  await start($)
  r = await rows($)
  expect(r.text).not.toContain('GONE')
  expect(r.text).toContain('SEEN')
  await r.ui.unmount()
})

test('a long file name is cut to the pane width', async ($, on) => {
  const long = 'x'.repeat(120) + '.md'
  world(on, { files: [`/h/proj/${long}`] })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: `/h/proj/${long}`, old_string: 'a', new_string: 'b' } as any)
  const { ui, text } = await rows($)
  expect(text).not.toContain(`["${long}"]`) // the drawn name, not the row keys
  expect(text).toContain('x…')
  await ui.unmount()
})

test('a denied call records nothing; NotebookEdit uses notebook_path', async ($, on) => {
  world(on, { tool: { deny: 'blocked by a hook' } })
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/h/proj/denied.md', content: 'x' } as any)
  const { ui, text } = await rows($)
  expect(text).toContain('No files yet')
  await ui.unmount()
})

test('NotebookEdit is listed by its notebook_path', async ($, on) => {
  world(on, { files: ['/h/proj/n.ipynb'] })
  await start($)
  await $.tool.call({ tool: 'NotebookEdit', notebook_path: '/h/proj/n.ipynb', new_source: 'x' } as any)
  const { ui, text } = await rows($)
  expect(text).toContain('n.ipynb')
  await ui.unmount()
})

test('a file with the exec bit is refused', async ($, on) => {
  const ran: string[][] = []
  const toasts: string[] = []
  world(on, { files: ['/h/proj/tool.py'], ran, toasts, executable: ['/h/proj/tool.py'] })
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: '/h/proj/tool.py', old_string: 'a', new_string: 'b' } as any)
  const { ui } = await rows($)
  await ui.press({ key: 'open:/h/proj/tool.py' })
  expect(ran).toEqual([])
  expect(toasts.some(t => t.includes('executable'))).toBe(true)
  await ui.unmount()
})

test('a subagent edit is not listed', async ($, on) => {
  world(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/h/proj/sub.md', content: 'x', agentId: 'a1' } as any)
  const { ui, text } = await rows($)
  expect(text).toContain('No files yet')
  await ui.unmount()
})

test('kill switch: enabled false registers nothing', { options: { enabled: false } }, async ($, on) => {
  const registered: string[] = []
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', (_: any, e: any) => { registered.push(e.name); return { value: { command: e.name } } })
  await start($)
  expect(registered).toEqual([])
})
