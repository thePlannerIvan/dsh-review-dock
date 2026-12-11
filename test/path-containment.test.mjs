/**
 * 入口只做一件事：把路径包含性门禁的回答映射成 403 或 404。
 *
 * 「这个路径在不在这个根里面」只有一份答案，在 `lib/paths.js`，由
 * `test/path-fence.test.mjs` 直接打那三个动作来测（软链祖先算不算越界、真实
 * 路径怎么比、绝对目标怎么管，都在那儿）。这一份只证明入口照着理由回话，
 * 不再绕远路去测包含性本身。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { optionalBridgeApi, requiredBridgeApi } from '../lib/action-table.js'
import { apply } from '../lib/index.js'
import { fakeCordis } from './support/fake-cordis.mjs'

/** Mount the plugin and hand back its writers and wake route. */
function writers({ sessionController, coreDir = '' } = {}) {
  const routes = []
  const tools = []
  const services = {
    ...(sessionController ? { sessionController } : {}),
    tools: { register(def) { tools.push(def); return () => {} } },
  }
  const get = (name) => services[name]
  const bridgeCtx = {
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    effect: (run) => (run() ?? (() => {})),
    logger: {},
    get,
  }
  const ctx = {
    inject(_names, fn) { fn(bridgeCtx) },
    effect: (run) => (run() ?? (() => {})),
    get,
    logger: {},
  }
  apply(ctx, coreDir === '' ? {} : { reviewCoreDir: coreDir })
  const routeOf = (path) => {
    const route = routes.find((entry) => entry.path === path)
    assert.ok(route, `没有注册 ${path}`)
    return route
  }
  return {
    draft: routeOf('/api/review.draft'),
    write: routeOf('/api/review.write'),
    wake: routeOf('/api/review.wake'),
    upload: routeOf('/api/review.upload'),
    asset: routeOf('/api/review.asset'),
    page: routeOf('/api/review.page'),
    surface: routeOf('/api/review.surface'),
    current: routeOf('/api/review.current'),
    command: routeOf('/api/review.command'),
    tools,
  }
}

const post = (route, surface) => route.fetch(new Request('http://dsh.local' + route.path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ surface, payload: { kind: 'x' } }),
}))

/** A surface in its own project directory; `data` overrides what it declares. */
async function project(t, data) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'review-mapping-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'project', 'review')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n')
  const surface = join(dir, 'surface.json')
  await writeFile(surface, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'probe/path-mapping',
    title: 'Path mapping',
    dir: '.',
    entry: 'index.html',
    wake: { mode: 'steer', text: '{unit}' },
    capabilities: ['draft'],
    ...data,
  }))
  return { root, dir, surface }
}

test('越界写是 403：两个写入口读同一份路径包含性门禁答案', async (t) => {
  const { root, dir, surface } = await project(t, {
    project_root: '.',
    feedback: 'leak/feedback.json',
    draft: 'leak/draft.json',
  })
  // `project_root: '.'` 把边界留在 review 目录：软链目标在它外面，字面上却合法。
  await mkdir(join(root, 'outside'))
  await symlink(join(root, 'outside'), join(dir, 'leak'), 'dir')

  const { draft, write } = writers()
  assert.equal((await post(draft, surface)).status, 403)
  assert.equal((await post(write, surface)).status, 403)
})

test('目标根不存在是 404，而不是也报 403', async (t) => {
  // 目标字面上在根里面、根自己却解析不出来：这正是 `missing` 的那一种理由。
  const { surface } = await project(t, {
    project_root: '../gone',
    feedback: '../gone/feedback.json',
    draft: '../gone/draft.json',
  })
  const { draft, write } = writers()
  assert.equal((await post(draft, surface)).status, 404)
  assert.equal((await post(write, surface)).status, 404)
})

test('悬空目录符号链接在写入口一律 403 拒绝', async (t) => {
  const { root, dir, surface } = await project(t, {
    project_root: '.',
    feedback: 'dangling/sub/feedback.json',
    draft: 'dangling/sub/draft.json',
  })
  await symlink(join(root, 'outside-nonexistent'), join(dir, 'dangling'), 'dir')
  const { draft, write } = writers()
  assert.equal((await post(draft, surface)).status, 403)
  assert.equal((await post(write, surface)).status, 403)
})

test('Gap 1: wake-log.jsonl 为符号链接或落点越界时，write 与 wake 一律 403 拒绝且绝不沿软链追加', async (t) => {
  const { root, dir, surface } = await project(t, {
    project_root: '.',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
  })
  const outsideFile = join(root, 'outside-log.jsonl')
  await writeFile(outsideFile, 'ORIGINAL\n')
  await mkdir(join(dir, 'out'), { recursive: true })
  await symlink(outsideFile, join(dir, 'out', 'wake-log.jsonl'))

  const prompted = []
  const sessionController = {
    async prompt(req) { prompted.push(req); return { accepted: true } },
    async state() { return { cursor: 0, queue: [] } },
    async events() { return { cursor: 0, records: [] } },
  }
  const { write, wake } = writers({ sessionController })

  const writeRes = await post(write, surface)
  assert.equal(writeRes.status, 403, 'write 必须经包含性门禁拒绝软链 wake-log.jsonl')
  assert.equal(await readFile(outsideFile, 'utf8'), 'ORIGINAL\n', '外部文件绝不可被追加')
  assert.equal(existsSync(join(dir, 'out', 'feedback.json')), false)

  const wakeRes = await wake.fetch(new Request('http://dsh.local/api/review.wake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ surface, unit: 'p1', sessionId: 's1' }),
  }))
  assert.equal(wakeRes.status, 403, 'wake 必须经包含性门禁拒绝软链 wake-log.jsonl')
  assert.equal(await readFile(outsideFile, 'utf8'), 'ORIGINAL\n', '外部文件绝不可被 wake 追加')
  assert.equal(prompted.length, 0, 'wake-log 包含性门禁拒绝后不应唤醒模型')
})

test('Gap 2: draft 与 feedback 经过符号链接别名、硬链或大小写变体撞车时一律 409 拒绝', async (t) => {
  // 1) Symlinked directory alias inside project_root
  const symCase = await project(t, {
    project_root: '.',
    feedback: 'out/shared.json',
    draft: 'alias/shared.json',
  })
  await mkdir(join(symCase.dir, 'out'), { recursive: true })
  await symlink(join(symCase.dir, 'out'), join(symCase.dir, 'alias'), 'dir')
  const formal = { decision: 'approved' }
  const { draft, write } = writers()
  assert.equal((await write.fetch(new Request('http://dsh.local/api/review.write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ surface: symCase.surface, payload: formal }),
  }))).status, 200)
  const symDraftRes = await post(draft, symCase.surface)
  assert.equal(symDraftRes.status, 409, '软链目录别名指向同一 feedback 文件时必须 409')
  assert.deepEqual(JSON.parse(await readFile(join(symCase.dir, 'out', 'shared.json'), 'utf8')), formal)

  // 2) Case variant on case-insensitive platforms (macOS APFS / Windows), even before feedback exists
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const caseVariant = await project(t, {
      project_root: '.',
      feedback: 'out/feedback.json',
      draft: 'out/FEEDBACK.JSON',
    })
    const caseRes = await post(draft, caseVariant.surface)
    assert.equal(caseRes.status, 409, '大小写不敏感平台上不同大小写同名文件必须 409')
  }

  // 3) Hardlink alias (same dev/ino on all POSIX filesystems)
  const hardCase = await project(t, {
    project_root: '.',
    feedback: 'out/formal.json',
    draft: 'out/hard-alias.json',
  })
  await mkdir(join(hardCase.dir, 'out'), { recursive: true })
  await writeFile(join(hardCase.dir, 'out', 'formal.json'), JSON.stringify(formal))
  await link(join(hardCase.dir, 'out', 'formal.json'), join(hardCase.dir, 'out', 'hard-alias.json'))
  const hardRes = await post(draft, hardCase.surface)
  assert.equal(hardRes.status, 409, '硬链别名指向同一 feedback inode 时必须 409')
})

test('Gap 3: write/draft/upload 一律落盘到 admitWrite 返回的规范真实路径，并拒绝目录与根目录落点（403）', async (t) => {
  const { dir, surface } = await project(t, {
    project_root: '.',
    feedback: 'alias/feedback.json',
    draft: 'alias/draft.json',
    capabilities: ['draft', 'asset-upload'],
  })
  const realOut = join(dir, 'real-out')
  await mkdir(realOut, { recursive: true })
  await symlink(realOut, join(dir, 'alias'), 'dir')

  const { draft, write, upload } = writers()
  const writeRes = await post(write, surface)
  assert.equal(writeRes.status, 200)
  const writeBody = await writeRes.json()
  assert.equal(writeBody.path, join(await realpath(realOut), 'feedback.json'), 'write 必须返回并使用规范真实路径而非字面别名')

  const draftRes = await post(draft, surface)
  assert.equal(draftRes.status, 200)
  const draftBody = await draftRes.json()
  assert.equal(draftBody.path, join(await realpath(realOut), 'draft.json'), 'draft 必须返回并使用规范真实路径而非字面别名')

  // Directory & realRoot write targets must be rejected with 403
  const dirTarget = await project(t, {
    project_root: '.',
    feedback: 'existing-dir',
    draft: '.',
    capabilities: ['draft', 'asset-upload'],
  })
  await mkdir(join(dirTarget.dir, 'existing-dir'), { recursive: true })
  assert.equal((await post(write, dirTarget.surface)).status, 403, '目录不能作为 feedback 写落点')
  assert.equal((await post(draft, dirTarget.surface)).status, 403, '项目根目录不能作为 draft 写落点')

  const uploadDirUrl = new URL('http://dsh.local/api/review.upload')
  uploadDirUrl.searchParams.set('surface', dirTarget.surface)
  uploadDirUrl.searchParams.set('rel', 'existing-dir')
  assert.equal((await upload.fetch(new Request(uploadDirUrl, { method: 'POST', body: new Uint8Array([1, 2]) }))).status, 403)

  const uploadRootUrl = new URL('http://dsh.local/api/review.upload')
  uploadRootUrl.searchParams.set('surface', dirTarget.surface)
  uploadRootUrl.searchParams.set('rel', '.')
  assert.equal((await upload.fetch(new Request(uploadRootUrl, { method: 'POST', body: new Uint8Array([1, 2]) }))).status, 403)

  const uploadAbsUrl = new URL('http://dsh.local/api/review.upload')
  uploadAbsUrl.searchParams.set('surface', dirTarget.surface)
  uploadAbsUrl.searchParams.set('rel', join(dirTarget.dir, 'abs.bin'))
  assert.equal((await upload.fetch(new Request(uploadAbsUrl, { method: 'POST', body: new Uint8Array([1, 2]) }))).status, 403)
})

test('Gap 4: surface.dir 越出 project_root 或经过软链指向外部时，loadSurface 与所有路由一律 403 拒绝', async (t) => {
  // 1) Lexical escape: dir = '..', project_root = '.'
  const lexEscape = await project(t, {
    project_root: '.',
    dir: '..',
    entry: 'review/index.html',
    feedback: 'feedback.json',
    draft: 'draft.json',
    capabilities: ['draft', 'asset-upload', 'command'],
  })

  // 2) Symlinked dir pointing outside project_root
  const symEscape = await project(t, {
    project_root: '.',
    dir: 'linked-out',
    entry: 'secret.txt',
    feedback: 'feedback.json',
    draft: 'draft.json',
    capabilities: ['draft', 'asset-upload'],
  })
  const outside = join(symEscape.root, 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.txt'), 'top-secret')
  await symlink(outside, join(symEscape.dir, 'linked-out'), 'dir')

  // 3) Dangling symlink dir
  const danglingEscape = await project(t, {
    project_root: '.',
    dir: 'dangling-dir',
    entry: 'index.html',
    feedback: 'feedback.json',
  })
  await symlink(join(danglingEscape.root, 'never-existed'), join(danglingEscape.dir, 'dangling-dir'), 'dir')

  const h = writers()
  for (const [label, s] of [['lexical', lexEscape.surface], ['symlink', symEscape.surface], ['dangling', danglingEscape.surface]]) {
    assert.equal((await h.surface.fetch(new Request(`http://dsh.local/api/review.surface?surface=${encodeURIComponent(s)}`))).status, 403, `${label}: review.surface`)
    assert.equal((await h.page.fetch(new Request(`http://dsh.local/api/review.page?surface=${encodeURIComponent(s)}`))).status, 403, `${label}: review.page`)
    assert.equal((await h.asset.fetch(new Request(`http://dsh.local/api/review.asset?surface=${encodeURIComponent(s)}&rel=secret.txt`))).status, 403, `${label}: review.asset`)
    assert.equal((await post(h.write, s)).status, 403, `${label}: review.write`)
    assert.equal((await post(h.draft, s)).status, 403, `${label}: review.draft POST`)
    assert.equal((await h.draft.fetch(new Request(`http://dsh.local/api/review.draft?surface=${encodeURIComponent(s)}`))).status, 403, `${label}: review.draft GET`)
    assert.equal((await h.wake.fetch(new Request('http://dsh.local/api/review.wake', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ surface: s, unit: 'p1', sessionId: 's1' }),
    }))).status, 403, `${label}: review.wake`)
    assert.equal((await h.upload.fetch(new Request(`http://dsh.local/api/review.upload?surface=${encodeURIComponent(s)}&rel=a.bin`, {
      method: 'POST',
      body: new Uint8Array([1]),
    }))).status, 403, `${label}: review.upload`)
    const openRes = await h.tools[0].execute({ surface: s }, { agent: { session: { id: 's1' } } })
    assert.equal(openRes.ok, false, `${label}: review_open must refuse escaping dir`)
  }
})

test('Gap 5: watch 条目越界软链在打开时告警忽略，且打开后被偷换成越界软链也不泄露外部元数据变化', async (t) => {
  const core = await mkdtemp(join(tmpdir(), 'review-watch-core-'))
  t.after(() => rm(core, { recursive: true, force: true }))
  await mkdir(join(core, 'assets'), { recursive: true })
  await writeFile(
    join(core, 'assets', 'review-bridge.js'),
    [...requiredBridgeApi(), ...optionalBridgeApi()].map((n) => `// ${n}`).join('\n'),
  )

  const { root, dir, surface } = await project(t, {
    project_root: '.',
    dir: '.',
    watch: ['escape-link.txt', 'dangling-link.txt', '../outside/secret.txt', 'future.json'],
  })
  const outside = join(root, 'outside')
  await mkdir(outside, { recursive: true })
  const secret = join(outside, 'secret.txt')
  await writeFile(secret, 'v1')
  await symlink(secret, join(dir, 'escape-link.txt'))
  await symlink(join(outside, 'never-there.txt'), join(dir, 'dangling-link.txt'))

  const h = writers({ coreDir: core })
  const opened = await h.tools[0].execute({ surface }, { agent: { session: { id: 's1' } } })
  assert.equal(opened.ok, true)
  assert.deepEqual(opened.watching, ['future.json'], '只有合法范围内的 watch 项可被监视')
  assert.ok(opened.warnings.some((w) => w.includes('escape-link.txt')), '越界软链 watch 必须告警')
  assert.ok(opened.warnings.some((w) => w.includes('dangling-link.txt')), '悬空软链 watch 必须告警')
  assert.ok(opened.warnings.some((w) => w.includes('../outside/secret.txt')), '字面越界 watch 必须告警')

  const poll = async () => (await h.current.fetch(new Request('http://dsh.local/api/review.current?sessionId=s1'))).json()
  const baseline = await poll()
  assert.equal(baseline.changedSeq, 0)

  // TOCTOU: plant an escaping symlink at `future.json` AFTER review_open, then mutate external target
  await symlink(secret, join(dir, 'future.json'))
  await writeFile(secret, 'v2-changed-external-secret')
  const afterAttack = await poll()
  assert.equal(afterAttack.changedSeq, 0, 'watchToken 必须复核真实路径包含性，绝不跟踪越界软链变化')
})

test('canonical surface.file: dot-segment and symlinked-parent aliases share one tab, increment revision, and match lastSubmission', async (t) => {
  const core = await realpath(await mkdtemp(join(tmpdir(), 'review-canon-core-')))
  t.after(() => rm(core, { recursive: true, force: true }))
  await mkdir(join(core, 'assets'), { recursive: true })
  await writeFile(
    join(core, 'assets', 'review-bridge.js'),
    [...requiredBridgeApi(), ...optionalBridgeApi()].map((n) => `// ${n}`).join('\n'),
  )

  const { root, dir, surface } = await project(t, {
    project_root: '.',
    dir: '.',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
  })
  const canonicalSurface = await realpath(surface)
  const subDir = join(dir, 'sub')
  await mkdir(subDir, { recursive: true })
  const dotAlias = `${dir}/./sub/../surface.json`
  const symlinkParent = join(root, 'project-alias')
  await symlink(dir, symlinkParent, 'dir')
  const symlinkAlias = join(symlinkParent, 'surface.json')

  const events = []
  let seq = 0
  const seenRequests = new Set()
  const sessionController = {
    async prompt(req) {
      if (!seenRequests.has(req.requestId)) {
        seenRequests.add(req.requestId)
        seq += 1
        events.push({
          seq,
          type: 'user/message',
          data: {
            source: { kind: 'user', rpcId: req.requestId },
            content: req.content,
          },
        })
      }
      return { accepted: true }
    },
    async state() {
      return { cursor: seq, active: true, running: false, queue: [], pendingInput: [] }
    },
    async events() {
      return { cursor: seq, records: events.map((event) => ({ type: 'event', event })), hasMore: false }
    },
  }

  const h = writers({ sessionController, coreDir: core })
  const open1 = await h.tools[0].execute({ surface: canonicalSurface }, { agent: { session: { id: 's-canon' } } })
  assert.equal(open1.ok, true)
  assert.equal(open1.surface, canonicalSurface)
  assert.equal(open1.revision, 1)

  const open2 = await h.tools[0].execute({ surface: dotAlias }, { agent: { session: { id: 's-canon' } } })
  assert.equal(open2.ok, true)
  assert.equal(open2.surface, canonicalSurface)
  assert.equal(open2.revision, 2, 'dot-segment alias must refresh the same tab instead of opening a duplicate')

  const open3 = await h.tools[0].execute({ surface: symlinkAlias }, { agent: { session: { id: 's-canon' } } })
  assert.equal(open3.ok, true)
  assert.equal(open3.surface, canonicalSurface)
  assert.equal(open3.revision, 3, 'symlinked parent alias must refresh the same tab instead of opening a duplicate')

  const current = await (await h.current.fetch(new Request('http://dsh.local/api/review.current?sessionId=s-canon'))).json()
  assert.equal(current.surfaces.length, 1, 'all path aliases must collapse into a single tab')
  assert.equal(current.surfaces[0].surface, canonicalSurface)
  assert.equal(current.surfaces[0].revision, 3)

  // Write via symlink alias (legacy 1-arg write without explicit submissionId), then wake via dot alias & canonical path:
  // both wakes must resolve the SAME lastSubmission key so the second wake deduplicates as 409 duplicate.
  const writeRes = await h.write.fetch(new Request('http://dsh.local/api/review.write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ surface: symlinkAlias, sessionId: 's-canon', payload: { decision: 'approve' } }),
  }))
  assert.equal(writeRes.status, 200)

  const wake1 = await h.wake.fetch(new Request('http://dsh.local/api/review.wake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ surface: dotAlias, sessionId: 's-canon', unit: 'p1' }),
  }))
  assert.equal(wake1.status, 200)
  const wake1Body = await wake1.json()
  assert.equal(wake1Body.ok, true)

  const wake2 = await h.wake.fetch(new Request('http://dsh.local/api/review.wake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ surface: canonicalSurface, sessionId: 's-canon', unit: 'p1' }),
  }))
  assert.equal(wake2.status, 409, 'waking again via another path alias for the same write must hit lastSubmission dedup')
  const wake2Body = await wake2.json()
  assert.equal(wake2Body.state, 'duplicate')
  assert.equal(wake2Body.requestId, wake1Body.requestId)
})
