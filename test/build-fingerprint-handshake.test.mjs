/**
 * Build fingerprint handshake & stale-host save block across Dock Host, Bridge,
 * and Local Host (same-fixture dual-host parity).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ACTIONS } from '../lib/action-table.js'
import { apply } from '../lib/index.js'
import { STALE_HOST_CODE, STALE_HOST_REASON } from '../lib/seam-core.js'
import { loadClient } from './support/panel-harness.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCK_ROOT = resolve(HERE, '..')

function resolveSiblingCoreDir() {
  const envDir = process.env.DSH_REVIEW_CORE_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') {
    return resolve(envDir.trim())
  }
  const candidates = [
    resolve(DOCK_ROOT, '../skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../../02-skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../02-skills-library/00-system/planners-review-core'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'scripts', 'serve-review.mjs'))) {
      return dir
    }
  }
  return null
}

const CANONICAL_CORE = resolveSiblingCoreDir()
const parityTest = (name, fn) => test(
  name,
  { skip: CANONICAL_CORE === null && 'standalone offline mode: no sibling planners-review-core checkout found' },
  fn,
)

function createRecordingController() {
  let cursor = 0
  const events = []
  return {
    prompts: [],
    async prompt(request) {
      this.prompts.push(request)
      events.push({
        type: 'user/message',
        seq: (cursor += 1),
        data: { source: { kind: 'user', rpcId: request.requestId }, content: request.content },
      })
      return { accepted: true }
    },
    async state() {
      return { cursor, active: true, running: false, queue: [], pendingInput: [] }
    },
    async events() {
      return { cursor, records: events.map((event) => ({ type: 'event', event })), hasMore: false }
    },
  }
}

function mountDockHost(t, { coreDir, sessionController = createRecordingController() }) {
  const routes = []
  const tools = []
  const disposers = []
  const services = {
    sessionController,
    agents: { get: () => undefined },
    tools: { register(def) { tools.push(def); return () => {} } },
  }
  const get = (name) => services[name]
  const bridgeCtx = {
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose ?? (() => {})
    },
    logger: {},
    get,
  }
  const ctx = {
    inject(_names, fn) { fn(bridgeCtx) },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose ?? (() => {})
    },
    get,
    logger: {},
  }
  apply(ctx, { reviewCoreDir: coreDir })
  t.after(() => {
    for (const dispose of disposers) {
      try { dispose() } catch { /* ignore */ }
    }
  })
  const routeOf = (path) => routes.find((entry) => entry.path === path)
  return {
    sessionController,
    current: routeOf('/api/review.current'),
    surface: routeOf('/api/review.surface'),
    page: routeOf('/api/review.page'),
    write: routeOf('/api/review.write'),
    draft: routeOf('/api/review.draft'),
    wake: routeOf('/api/review.wake'),
    upload: routeOf('/api/review.upload'),
    command: routeOf('/api/review.command'),
    reviewOpen: tools[0],
  }
}

async function startLocalHost(t, coreDir, surfacePath, env = {}) {
  const serveScript = join(coreDir, 'scripts', 'serve-review.mjs')
  const child = spawn(process.execPath, [serveScript, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }
    await exited.catch(() => {})
  })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`local host timeout:\n${stdout}\n${stderr}`)), 10000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`local host exited ${code}:\n${stdout}\n${stderr}`))
    })
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout)
      if (m) {
        try {
          const info = JSON.parse(m[0])
          clearTimeout(timer)
          done({ child, exited, info, origin: new URL(info.url).origin })
        } catch { /* wait for full JSON */ }
      }
    })
  })
}

const dockPostJson = (route, body) => route.fetch(new Request(`http://dsh.local${route.path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
}))

parityTest('Dock Host & Local Host same-fixture parity: healthy 0-overhead handshake, then staleHost:true + HTTP 409 STALE_HOST_RESTART_REQUIRED across all write endpoints when backend or core drifts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dock-build-fp-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const coreCopy = join(base, '00-system', 'planners-review-core')
  cpSync(CANONICAL_CORE, coreCopy, { recursive: true })

  const skillRoot = join(base, 'trusted-skills')
  const backendDir = join(skillRoot, 'stale-workbench')
  mkdirSync(join(backendDir, 'scripts', 'lib'), { recursive: true })
  const helperFile = join(backendDir, 'scripts', 'lib', 'store-core.mjs')
  const entryFile = join(backendDir, 'scripts', 'worker.mjs')
  const execLog = join(base, 'backend-exec.jsonl')

  writeFileSync(helperFile, 'export const BUILD = "v1";\n', 'utf8')
  writeFileSync(entryFile, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { BUILD } from './lib/store-core.mjs'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  appendFileSync(${JSON.stringify(execLog)}, JSON.stringify({ host: req.env.PLANNERS_REVIEW_HOST, payload: req.payload }) + '\\n')
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: { ok: true, build: BUILD, route: req.payload.route ?? req.payload.op },
  }) + '\\n')
})
`, 'utf8')
  writeFileSync(join(backendDir, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'stale-workbench/1',
    runner: 'node',
    entry: 'scripts/worker.mjs',
    worker_stdio: true,
    model_only_routes: ['claim'],
    read_only_commands: {
      keys: ['route'],
      values: ['peek_only'],
    },
  }, null, 2), 'utf8')

  const prevSkillRoots = Object.hasOwn(process.env, 'PLANNERS_REVIEW_SKILL_ROOTS')
    ? process.env.PLANNERS_REVIEW_SKILL_ROOTS
    : undefined
  process.env.PLANNERS_REVIEW_SKILL_ROOTS = skillRoot
  t.after(() => {
    if (prevSkillRoots === undefined) delete process.env.PLANNERS_REVIEW_SKILL_ROOTS
    else process.env.PLANNERS_REVIEW_SKILL_ROOTS = prevSkillRoots
  })

  const makeTree = (name) => {
    const projectRoot = join(base, name)
    const reviewDir = join(projectRoot, 'review')
    mkdirSync(reviewDir, { recursive: true })
    writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8')
    const surfacePath = join(reviewDir, 'review-surface.json')
    writeFileSync(surfacePath, JSON.stringify({
      contract_version: 'review-surface/2.0.0',
      id: 'parity/build-fp',
      title: 'Build Fingerprint Parity',
      project_root: '..',
      dir: '.',
      entry: 'index.html',
      feedback: 'out/feedback.json',
      draft: 'out/draft.json',
      capabilities: ['draft', 'asset-upload', 'command'],
      command_backend: 'stale-workbench/1',
      wake: { mode: 'queue', text: '{unit} 已完成' },
    }, null, 2), 'utf8')
    return { projectRoot, reviewDir, surfacePath }
  }

  const localTree = makeTree('proj-local')
  const dockTree = makeTree('proj-dock')

  const local = await startLocalHost(t, coreCopy, localTree.surfacePath, {
    PLANNERS_REVIEW_SKILL_ROOTS: skillRoot,
  })
  const dock = mountDockHost(t, { coreDir: coreCopy })

  // 1) Healthy baseline on both hosts: staleHost === false, loadedBuildHash === diskBuildHash
  const opened1 = await dock.reviewOpen.execute({ surface: dockTree.surfacePath }, { agent: { session: { id: 'sess-1' } } })
  assert.equal(opened1.ok, true)
  assert.equal(opened1.staleHost, false)
  assert.match(opened1.loadedBuildHash, /^[0-9a-f]{64}$/)
  assert.equal(opened1.diskBuildHash, opened1.loadedBuildHash)

  const [localCaps1, dockMeta1] = await Promise.all([
    (await fetch(`${local.origin}/__review/capabilities`)).json(),
    (await dock.surface.fetch(new Request(`http://dsh.local/api/review.surface?surface=${encodeURIComponent(dockTree.surfacePath)}`))).json(),
  ])
  assert.equal(localCaps1.staleHost, false)
  assert.equal(dockMeta1.staleHost, false)
  assert.equal(dockMeta1.surface.staleHost, false)
  assert.deepEqual(localCaps1.readOnlyCommands, { keys: ['route'], values: ['peek_only'] })
  assert.deepEqual(dockMeta1.surface.readOnlyCommands, { keys: ['route'], values: ['peek_only'] })

  // Baseline writes succeed on both hosts
  assert.equal((await dockPostJson(dock.command, { surface: dockTree.surfacePath, payload: { route: 'sync', body: { ok: 1 } } })).status, 200)
  assert.equal((await dockPostJson(dock.draft, { surface: dockTree.surfacePath, payload: { draft: 'v1' } })).status, 200)
  assert.equal((await dockPostJson(dock.write, { surface: dockTree.surfacePath, sessionId: 'sess-1', payload: { decision: 'v1' } })).status, 200)

  assert.equal((await fetch(`${local.origin}/__review/command`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'sync', body: { ok: 1 } }),
  })).status, 200)
  assert.equal((await fetch(`${local.origin}/__review/draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: 'v1' }),
  })).status, 200)
  assert.equal((await fetch(`${local.origin}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'v1' }),
  })).status, 200)

  // 2) Modify backend module on disk without restarting either host
  writeFileSync(helperFile, 'export const BUILD = "v2-after-upgrade";\n', 'utf8')

  const opened2 = await dock.reviewOpen.execute({ surface: dockTree.surfacePath }, { agent: { session: { id: 'sess-1' } } })
  assert.equal(opened2.staleHost, true)
  assert.equal(opened2.loadedBuildHash, opened1.loadedBuildHash)
  assert.notEqual(opened2.diskBuildHash, opened2.loadedBuildHash)
  assert.match(opened2.staleReason, /当前宿主仍运行旧版本/)
  assert.equal(opened2.warnings.some((w) => w.includes('当前宿主仍运行旧版本')), true)

  const [localCaps2, dockMeta2] = await Promise.all([
    (await fetch(`${local.origin}/__review/capabilities`)).json(),
    (await dock.surface.fetch(new Request(`http://dsh.local/api/review.surface?surface=${encodeURIComponent(dockTree.surfacePath)}`))).json(),
  ])
  assert.equal(localCaps2.staleHost, true)
  assert.equal(dockMeta2.staleHost, true)
  assert.equal(dockMeta2.surface.staleHost, true)
  assert.equal(localCaps2.staleReason, STALE_HOST_REASON)
  assert.equal(dockMeta2.staleReason, STALE_HOST_REASON)

  // Both hosts block write, draft POST, upload, wake, and write command with HTTP 409 + STALE_HOST_RESTART_REQUIRED
  const execLinesBefore = readFileSync(execLog, 'utf8').trim().split('\n').length

  const [cmdL, cmdD] = await Promise.all([
    fetch(`${local.origin}/__review/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'sync', body: { ok: 2 } }),
    }),
    dockPostJson(dock.command, { surface: dockTree.surfacePath, payload: { route: 'sync', body: { ok: 2 } } }),
  ])
  assert.equal(cmdL.status, 409)
  assert.equal(cmdD.status, 409)
  const [cmdBodyL, cmdBodyD] = await Promise.all([cmdL.json(), cmdD.json()])
  assert.equal(cmdBodyL.code, STALE_HOST_CODE)
  assert.equal(cmdBodyD.code, STALE_HOST_CODE)
  assert.equal(cmdBodyL.staleHost, true)
  assert.equal(cmdBodyD.staleHost, true)
  assert.equal(readFileSync(execLog, 'utf8').trim().split('\n').length, execLinesBefore, 'neither host may execute stale write command')

  // Declared read_only_commands ('peek_only') passes on both stale hosts, while undeclared ('notes') fails 409 on both
  const [roL, roD, unL, unD] = await Promise.all([
    fetch(`${local.origin}/__review/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'peek_only' }),
    }),
    dockPostJson(dock.command, { surface: dockTree.surfacePath, payload: { route: 'peek_only' } }),
    fetch(`${local.origin}/__review/command`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'notes' }),
    }),
    dockPostJson(dock.command, { surface: dockTree.surfacePath, payload: { route: 'notes' } }),
  ])
  assert.equal(roL.status, 200)
  assert.equal(roD.status, 200)
  assert.equal((await roL.json()).staleHost, true)
  assert.equal((await roD.json()).staleHost, true)
  assert.equal(unL.status, 409)
  assert.equal(unD.status, 409)

  const [writeL, writeD] = await Promise.all([
    fetch(`${local.origin}/__review/write`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'stale-blocked' }),
    }),
    dockPostJson(dock.write, { surface: dockTree.surfacePath, sessionId: 'sess-1', payload: { decision: 'stale-blocked' } }),
  ])
  assert.equal(writeL.status, 409)
  assert.equal(writeD.status, 409)
  assert.equal((await writeL.json()).code, STALE_HOST_CODE)
  assert.equal((await writeD.json()).code, STALE_HOST_CODE)
  assert.deepEqual(JSON.parse(readFileSync(join(localTree.reviewDir, 'out', 'feedback.json'), 'utf8')), { decision: 'v1' })
  assert.deepEqual(JSON.parse(readFileSync(join(dockTree.reviewDir, 'out', 'feedback.json'), 'utf8')), { decision: 'v1' })

  const [draftL, draftD] = await Promise.all([
    fetch(`${local.origin}/__review/draft`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: 'stale-blocked' }),
    }),
    dockPostJson(dock.draft, { surface: dockTree.surfacePath, payload: { draft: 'stale-blocked' } }),
  ])
  assert.equal(draftL.status, 409)
  assert.equal(draftD.status, 409)
  assert.equal((await draftL.json()).code, STALE_HOST_CODE)
  assert.equal((await draftD.json()).code, STALE_HOST_CODE)
  assert.deepEqual(JSON.parse(readFileSync(join(localTree.reviewDir, 'out', 'draft.json'), 'utf8')), { draft: 'v1' })
  assert.deepEqual(JSON.parse(readFileSync(join(dockTree.reviewDir, 'out', 'draft.json'), 'utf8')), { draft: 'v1' })

  const [upL, upD] = await Promise.all([
    fetch(`${local.origin}/__review/upload?rel=shots/stale.bin`, {
      method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: Buffer.from([1, 2, 3]),
    }),
    dock.upload.fetch(new Request(
      `http://dsh.local/api/review.upload?surface=${encodeURIComponent(dockTree.surfacePath)}&rel=shots/stale.bin`,
      { method: 'POST', body: new Uint8Array([1, 2, 3]) },
    )),
  ])
  assert.equal(upL.status, 409)
  assert.equal(upD.status, 409)
  assert.equal((await upL.json()).code, STALE_HOST_CODE)
  assert.equal((await upD.json()).code, STALE_HOST_CODE)
  assert.equal(existsSync(join(localTree.reviewDir, 'shots', 'stale.bin')), false)
  assert.equal(existsSync(join(dockTree.reviewDir, 'shots', 'stale.bin')), false)

  const [wakeL, wakeD] = await Promise.all([
    fetch(`${local.origin}/__review/wake`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unit: 'p1' }),
    }),
    dockPostJson(dock.wake, { surface: dockTree.surfacePath, sessionId: 'sess-1', unit: 'p1' }),
  ])
  assert.equal(wakeL.status, 409)
  assert.equal(wakeD.status, 409)
  assert.equal((await wakeL.json()).code, STALE_HOST_CODE)
  assert.equal((await wakeD.json()).code, STALE_HOST_CODE)
  assert.equal(dock.sessionController.prompts.length, 0, 'stale wake must not deliver prompt to DSH conversation')
})

parityTest('Dock Host detects seam-core mirror drift on very first open even before any command runner is imported', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dock-seam-mismatch-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const coreCopy = join(base, '00-system', 'planners-review-core')
  cpSync(CANONICAL_CORE, coreCopy, { recursive: true })
  // Simulate publish_skills updating planners-review-core on disk while DSH still runs older dsh-review-dock in memory
  const coreSeam = join(coreCopy, 'scripts', 'lib', 'review-seam-core.mjs')
  writeFileSync(coreSeam, `${readFileSync(coreSeam, 'utf8')}\n// upgraded-core-seam\n`, 'utf8')

  const projectRoot = join(base, 'project')
  const reviewDir = join(projectRoot, 'review')
  mkdirSync(reviewDir, { recursive: true })
  writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8')
  const surfacePath = join(reviewDir, 'review-surface.json')
  writeFileSync(surfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'probe/seam-drift',
    title: 'Seam Drift Probe',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    capabilities: [],
    wake: { mode: 'queue', text: '{unit} done' },
  }, null, 2), 'utf8')

  const dock = mountDockHost(t, { coreDir: coreCopy })
  const opened = await dock.reviewOpen.execute({ surface: surfacePath }, { agent: { session: { id: 'sess-seam' } } })
  assert.equal(opened.staleHost, true)
  assert.match(opened.staleReason, /当前宿主仍运行旧版本/)

  const writeRes = await dockPostJson(dock.write, {
    surface: surfacePath,
    sessionId: 'sess-seam',
    payload: { verdict: 'blocked' },
  })
  assert.equal(writeRes.status, 409)
  assert.equal((await writeRes.json()).code, STALE_HOST_CODE)
  assert.equal(existsSync(join(reviewDir, 'out', 'feedback.json')), false)
})

test('Dock sidebar client carry() preserves structured 409 STALE_HOST_RESTART_REQUIRED on command and tags thrown errors on write/draft', async () => {
  const client = await loadClient()
  const { carry } = client

  const cmdAction = ACTIONS.find((a) => a.name === 'command')
  const writeAction = ACTIONS.find((a) => a.name === 'write')

  const stalePayload = {
    ok: false,
    code: STALE_HOST_CODE,
    staleHost: true,
    loadedBuildHash: 'aaaa',
    diskBuildHash: 'bbbb',
    error: STALE_HOST_REASON,
  }

  const cmdResult = await carry(cmdAction, {
    surface: '/tmp/s.json',
    sessionId: 's1',
    payload: { route: 'sync' },
    endpoint: (n) => `http://dsh.local/api/${n}`,
    fetch: async () => new Response(JSON.stringify(stalePayload), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    }),
  })
  assert.equal(cmdResult.staleHost, true)
  assert.deepEqual(cmdResult.value, stalePayload)

  await assert.rejects(
    () => carry(writeAction, {
      surface: '/tmp/s.json',
      sessionId: 's1',
      payload: { verdict: 'ok' },
      endpoint: (n) => `http://dsh.local/api/${n}`,
      fetch: async () => new Response(JSON.stringify(stalePayload), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
    }),
    (err) => err.code === STALE_HOST_CODE && err.staleHost === true,
  )
})

parityTest('Dock ReviewFrame -> ReviewBridge postMessage handshake propagates staleHost:true into iframe top banner and blocks saves', async () => {
  await loadClient()
  const registration = globalThis.__reviewRegistration
  const hooks = { states: [], setters: [], refs: [], effects: [] }
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const idx = hooks.states.length
      hooks.states.push(typeof initial === 'function' ? initial() : initial)
      const setter = (val) => {
        hooks.states[idx] = typeof val === 'function' ? val(hooks.states[idx]) : val
      }
      hooks.setters.push(setter)
      return [hooks.states[idx], setter]
    },
    useRef(initial) {
      const ref = { current: initial }
      hooks.refs.push(ref)
      return ref
    },
    useEffect(fn) {
      hooks.effects.push(fn)
    },
  }
  const client = registration.factory((name) => (name === 'react' ? fakeReact : {}))
  const registered = {}
  client.apply({
    effect(runEffect) { return runEffect() ?? (() => {}) },
    slots: {
      inject(_name, fn) { return fn() },
      register(def, comp) { registered[def.name] = comp; return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: { mounted: { getSnapshot: () => 's1' }, tabsIn: () => [] },
    get: () => undefined,
  })
  const ReviewFrame = registered['sidebar.right.pane.tab']

  const findIframe = (node) => {
    if (!node || typeof node !== 'object') return null
    if (node.type === 'iframe') return node
    for (const child of node.children ?? []) {
      const found = findIframe(child)
      if (found) return found
    }
    return null
  }

  // Create fake child iframe window running real review-bridge.js
  const bridgeSrc = readFileSync(join(CANONICAL_CORE, 'assets', 'review-bridge.js'), 'utf8')
  const childById = new Map()
  const makeChildNode = (tag) => {
    const attrs = new Map()
    return {
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      children: [],
      get firstChild() { return this.children[0] || null },
      setAttribute(k, v) {
        const val = String(v ?? '')
        attrs.set(k, val)
        if (k === 'id') { this.id = val; childById.set(val, this) }
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(c) { if (c.id) childById.set(c.id, c); this.children.push(c); return c },
      insertBefore(c, ref) {
        if (c.id) childById.set(c.id, c)
        const i = this.children.indexOf(ref)
        if (i >= 0) this.children.splice(i, 0, c)
        else this.children.push(c)
        return c
      },
    }
  }
  const childDoc = {
    readyState: 'complete',
    head: makeChildNode('head'),
    body: makeChildNode('body'),
    documentElement: makeChildNode('html'),
    createElement: (t) => makeChildNode(t),
    getElementById: (id) => childById.get(id) || null,
    addEventListener: () => {},
  }
  childDoc.body.appendChild(makeChildNode('main'))

  const parentMsgListeners = []
  const childMsgListeners = []
  const childWindow = {
    document: childDoc,
    crypto: globalThis.crypto,
    addEventListener(type, fn) { if (type === 'message') childMsgListeners.push(fn) },
    postMessage(msg) {
      for (const fn of childMsgListeners) fn({ source: globalThis.window, data: msg })
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
  }
  childWindow.window = childWindow

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    MutationObserver: globalThis.MutationObserver,
  }
  globalThis.document = { body: makeChildNode('body'), documentElement: makeChildNode('html'), hidden: false }
  globalThis.window = {
    location: { href: 'http://dsh.local/', origin: 'http://dsh.local' },
    addEventListener(type, fn) { if (type === 'message') parentMsgListeners.push(fn) },
    removeEventListener(type, fn) {
      const i = parentMsgListeners.indexOf(fn)
      if (i >= 0) parentMsgListeners.splice(i, 1)
    },
    postMessage(msg) {
      for (const fn of parentMsgListeners) fn({ source: childWindow, data: msg })
    },
    setTimeout: () => 1,
  }
  childWindow.parent = globalThis.window
  globalThis.MutationObserver = undefined
  globalThis.fetch = async (url) => {
    if (String(url).includes('review.surface')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          host: { name: 'dsh-review-dock', version: '0.4.1' },
          staleHost: true,
          staleReason: STALE_HOST_REASON,
          loadedBuildHash: '1111',
          diskBuildHash: '2222',
          surface: {
            id: 'demo/frame-stale',
            title: 'Stale Frame',
            capabilities: ['draft', 'command'],
            staleHost: true,
            staleReason: STALE_HOST_REASON,
            loadedBuildHash: '1111',
            diskBuildHash: '2222',
          },
        }),
      }
    }
    return { ok: true, json: async () => ({ ok: true, surfaces: [] }) }
  }

  try {
    const tree = ReviewFrame({
      sessionId: 's1',
      useTabInfo: () => ({
        tab: { id: 't1', navigation: { params: { surface: '/tmp/s.json', sessionId: 's1' } } },
      }),
    })
    findIframe(tree).props.ref.current = { contentWindow: childWindow }
    const cleanups = hooks.effects.map((fn) => fn()).filter((c) => typeof c === 'function')

    const Bridge = new Function('window', 'fetch', `${bridgeSrc}\nreturn window.ReviewBridge;`)(
      childWindow,
      () => Promise.reject(new Error('must use postMessage')),
    )
    const review = await Bridge.connect()
    assert.equal(review.staleHost, true)
    const banner = childDoc.getElementById('review-stale-host-banner')
    assert.ok(banner, 'iframe must render top stale-host banner upon ReviewFrame init')
    assert.equal(banner.textContent, STALE_HOST_REASON)

    const cmdRes = await review.command({ route: 'sync', body: { text: 'blocked' } })
    assert.equal(cmdRes.ok, false)
    assert.equal(cmdRes.code, STALE_HOST_CODE)

    for (const cleanup of cleanups) cleanup()
  } finally {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.fetch = saved.fetch
    globalThis.MutationObserver = saved.MutationObserver
  }
})
