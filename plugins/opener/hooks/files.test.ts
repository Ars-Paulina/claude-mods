import { expect, test } from 'claude-code/testing'

import { add, age, candidates, CAP, fit, isRefusedName, merge, normalize, openMessage, patch, resolve, split } from './files'

const H = '/home/p'
const C = '/home/p/proj'

test('candidates: absolute, ~, relative, backticked, punctuation, line suffix', () => {
  const text = [
    'I edited `/home/p/proj/src/app.ts`, and wrote ~/.claude/plans/plan.md.',
    'See src/util.ts:42 and ./notes/todo.md:3:1 (also ../other/x.html).',
    'Open "index.html" next; README.md too!',
  ].join('\n')
  expect(candidates(text, C, H)).toEqual([
    '/home/p/proj/src/app.ts',
    '/home/p/.claude/plans/plan.md',
    '/home/p/proj/src/util.ts',
    '/home/p/proj/notes/todo.md',
    '/home/p/other/x.html',
    '/home/p/proj/index.html',
    '/home/p/proj/README.md',
  ])
})

test('candidates: URLs, versions, bare words and folders are skipped', () => {
  const text = 'Docs at https://example.com/docs/page.html, v2.1.339 and 1.2.3, the word hello, folder src/ only.'
  expect(candidates(text, C, H)).toEqual([])
})

test('candidates: a quoted folder glued to a file name', () => {
  const text = "the page at `'/tmp/s/opener-live'/page.html` is the file"
  expect(candidates(text, C, H)).toEqual(['/tmp/s/opener-live/page.html'])
})

test('candidates: paths inside code fences count', () => {
  const text = 'Run:\n```\nxdg-open /home/p/proj/out/report.html\n```'
  expect(candidates(text, C, H)).toContain('/home/p/proj/out/report.html')
})

test('candidates: capped per turn', () => {
  const text = Array.from({ length: 80 }, (_, i) => `/tmp/f${i}.md`).join(' ')
  expect(candidates(text, C, H)).toHaveLength(50)
})

test('resolve and normalize', () => {
  expect(resolve('~/a/b.md', C, H)).toBe('/home/p/a/b.md')
  expect(resolve('../x/./y.md', C, H)).toBe('/home/p/x/y.md')
  expect(resolve('word', C, H)).toBe(null)
  expect(normalize('/a//b/../c/./d')).toBe('/a/c/d')
})

test('add: newest first, strong tags never downgraded, cap', () => {
  let list = add([], { path: '/a', tag: 'NEW', at: 1 })
  list = add(list, { path: '/b', tag: 'SEEN', at: 2 })
  list = add(list, { path: '/a', tag: 'SEEN', at: 3 })
  expect(list.map(e => [e.path, e.tag])).toEqual([['/a', 'NEW'], ['/b', 'SEEN']])
  list = add(list, { path: '/a', tag: 'EDIT', at: 4 })
  expect(list[0]?.tag).toBe('NEW')
  list = add(list, { path: '/b', tag: 'EDIT', at: 5 })
  expect(list[0]).toEqual({ path: '/b', tag: 'EDIT', at: 5 })
  let big: ReturnType<typeof add> = []
  for (let i = 0; i < CAP + 20; i++) big = add(big, { path: `/f${i}`, tag: 'SEEN', at: i })
  expect(big).toHaveLength(CAP)
  expect(big[0]?.path).toBe(`/f${CAP + 19}`)
})

test('add: a GONE file seen again comes back', () => {
  const list = add([{ path: '/a', tag: 'GONE', at: 1 }], { path: '/a', tag: 'SEEN', at: 2 })
  expect(list[0]?.tag).toBe('SEEN')
})

test('merge: two sessions writing one project keep both rows', () => {
  const other = [{ path: '/x', tag: 'EDIT' as const, at: 5 }]
  const ours = [{ path: '/y', tag: 'NEW' as const, at: 6 }, { path: '/x', tag: 'SEEN' as const, at: 7 }]
  expect(merge(other, ours).map(e => [e.path, e.tag])).toEqual([['/x', 'EDIT'], ['/y', 'NEW']])
})

test('patch keeps order', () => {
  const list = [{ path: '/a', tag: 'EDIT' as const, at: 2 }, { path: '/b', tag: 'SEEN' as const, at: 1 }]
  expect(patch(list, '/b', { tag: 'GONE' }).map(e => e.tag)).toEqual(['EDIT', 'GONE'])
})

test('openMessage maps every documented exit code', () => {
  expect(openMessage(0)).toEqual({ ok: true, text: 'opened' })
  expect(openMessage(66).gone).toBe(true)
  expect(openMessage(64).ok).toBe(false)
  expect(openMessage(69).text).toBe('no working display')
  expect(openMessage(70).text).toContain('no launcher')
  expect(openMessage(71).text).toContain('tab')
  expect(openMessage(null, true).text).toContain('still opening')
  expect(openMessage(3).text).toBe('open-for-user exited 3')
})

test('refused names', () => {
  expect(isRefusedName('/a/run.sh')).toBe(true)
  expect(isRefusedName('/a/app.desktop')).toBe(true)
  expect(isRefusedName('/a/x.AppImage')).toBe(true)
  expect(isRefusedName('/a/tool.jar')).toBe(true)
  expect(isRefusedName('/a/page.html')).toBe(false)
})

test('row helpers', () => {
  expect(split('/home/p/.claude/plans/plan.md', H)).toEqual({ name: 'plan.md', dir: '~/.claude/plans' })
  expect(split('/etc/hosts', H)).toEqual({ name: 'hosts', dir: '/etc' })
  expect(age(90_000)).toBe('1m')
  expect(age(7_200_000)).toBe('2h')
  expect(fit('abcdef', 4)).toBe('abc…')
})
