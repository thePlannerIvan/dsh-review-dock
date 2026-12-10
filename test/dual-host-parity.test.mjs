/**
 * P8 Dual-Host Same-Fixture Parity Suite:
 *
 * Drives BOTH the real Local Host (`planners-review-core/scripts/serve-review.mjs`)
 * AND the mounted Dock Host (`dsh-review-dock`) against identical fixture surfaces
 * and randomized payloads (via `./support/prop.mjs`), asserting strict behavioral
 * and byte-level parity across:
 *   1. `page` HTML injection (no residual placeholders, bridge + optional annotate)
 *   2. `write` opaque payload persistence (byte-identical `feedback.json`, zero envelope leakage)
 *   3. `draft` persistence, `GET` round-trip, and `draft === feedback` collision (409)
 *   4. `wake` template `{unit}` substitution and full-sentence `text` override
 *   5. `upload` capability gating, path traversal/dangling symlink fences, 16 MiB cap, byte parity
 *   6. `command` discovered `worker_stdio` structured receipts & strict non-replay (`count === 1`)
 *
 * Gracefully skips ONLY in standalone offline mode when no sibling `planners-review-core`
 * checkout is present.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { forAllAsync, gen } from './support/prop.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCK_ROOT = resolve(HERE, '..')

function resolveSiblingCoreDir() {
  const envDir = process.env.DSH_REVIEW_CORE_DIR
  if (typeof envDir === 'string' && envDir.trim() !== '') {
    return { dir: resolve(envDir.trim()), explicit: true }
  }
  const candidates = [
    resolve(DOCK_ROOT, '../skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../../02-skills-library/00-system/planners-review-core'),
    resolve(DOCK_ROOT, '../02-skills-library/00-system/planners-review-core'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'scripts', 'serve-review.mjs'))) {
      return { dir, explicit: false }
    }
  }
  return { dir: null, explicit: false }
}

const siblingCore = resolveSiblingCoreDir()
const CORE_DIR = siblingCore.dir
const SERVE_REVIEW = CORE_DIR ? join(CORE_DIR, 'scripts', 'serve-review.mjs') : null
const parityTest = (name, fn) => test(
  name,
  { skip: CORE_DIR === null && 'standalone offline mode: no sibling planners-review-core checkout found' },
  fn,
)

function createRecordingController() {
  let cursor = 0
  const events = []
  const seen = new Set()
  return {
    prompts: [],
    async prompt(request) {
      this.prompts.push(request)
      if (seen.has(request.requestId)) return { accepted: true }
      seen.add(request.requestId)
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

function mountDockHost(t, { coreDir = CORE_DIR, sessionController = createRecordingController() } = {}) {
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
    page: routeOf('/api/review.page'),
    write: routeOf('/api/review.write'),
    draft: routeOf('/api/review.draft'),
    wake: routeOf('/api/review.wake'),
    upload: routeOf('/api/review.upload'),
    command: routeOf('/api/review.command'),
    surface: routeOf('/api/review.surface'),
    reviewOpen: tools[0],
  }
}

async function startLocalHost(t, surfacePath, { env = {} } = {}) {
  const child = spawn(process.execPath, [SERVE_REVIEW, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const exited = once(child, 'exit')
  t.after(async () => {
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    await exited.catch(() => {})
  })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`local host startup timeout: ${stdout}\n${stderr}`)), 10000)
    child.on('exit', (code) => {
      clearTimeout(timer)
      fail(new Error(`local host exited ${code}: ${stdout}\n${stderr}`))
    })
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      const match = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout)
      if (match) {
        try {
          const info = JSON.parse(match[0])
          clearTimeout(timer)
          done({
            info,
            base: info.url.replace(/\/[^/]+$/, ''),
            child,
          })
        } catch { /* wait for complete JSON */ }
      }
    })
  })
}

function createSurfaceTree(baseDir, label, {
  html = '<!doctype html><html><body><p>hello</p>\n{{REVIEW_BRIDGE}}\n</body></html>\n',
  surfaceOverrides = {},
} = {}) {
  const root = join(baseDir, label)
  const projectRoot = join(root, 'project')
  const reviewDir = join(projectRoot, 'review')
  const outsideDir = join(root, 'outside')
  mkdirSync(reviewDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(reviewDir, 'index.html'), html, 'utf8')
  const doc = {
    contract_version: 'review-surface/2.0.0',
    id: 'parity/dual-host',
    title: 'Dual Host Parity',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
    capabilities: ['draft', 'asset-upload'],
    wake: { mode: 'queue', text: '{unit} 已定' },
    ...surfaceOverrides,
  }
  const surfacePath = join(reviewDir, 'review-surface.json')
  writeFileSync(surfacePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return {
    root,
    projectRoot,
    reviewDir,
    outsideDir,
    surfacePath,
    feedbackPath: doc.feedback ? join(reviewDir, doc.feedback) : null,
    draftPath: doc.draft ? join(reviewDir, doc.draft) : null,
    wakeLogPath: doc.feedback ? join(dirname(join(reviewDir, doc.feedback)), 'wake-log.jsonl') : join(reviewDir, 'wake-log.jsonl'),
    doc,
  }
}

const dockPostJson = (route, body) => route.fetch(new Request(`http://dsh.local${route.path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
}))

parityTest('P8 (page): local host and dock host inject bridge and optional annotate cleanly with zero residual placeholders', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-page-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const dock = mountDockHost(t)
  const canonicalBridge = readFileSync(join(CORE_DIR, 'assets', 'review-bridge.js'), 'utf8')
  const canonicalAnnotate = readFileSync(join(CORE_DIR, 'assets', 'annotate', 'annotate.js'), 'utf8')
  const expectedAnnotateBlock = `<script>\n${canonicalAnnotate.replaceAll('</script', '<\\/script')}\n</script>`

  // Start two local hosts pointing at two shared surface files: annotate=false and annotate=true
  const plainTree = createSurfaceTree(base, 'plain', {
    surfaceOverrides: { annotate: false },
  })
  const annotateTree = createSurfaceTree(base, 'annotated', {
    surfaceOverrides: { annotate: true },
  })
  const localPlain = await startLocalHost(t, plainTree.surfacePath)
  const localAnnotate = await startLocalHost(t, annotateTree.surfacePath)

  // Local host serves byte-identical review-bridge.js
  const servedBridge = await fetch(`${localPlain.base}/__review/bridge.js`)
  assert.equal(servedBridge.status, 200)
  assert.equal(await servedBridge.text(), canonicalBridge)

  const bodySnippetGen = gen.string({
    minLength: 1,
    maxLength: 24,
    alphabet: 'abcXYZ0123-_中文$&`\' ',
  })

  await forAllAsync(
    gen.record({
      annotate: gen.boolean(),
      bridgeForm: gen.oneOf(['bare', 'absent']),
      annotateForm: gen.oneOf(['bare', 'absent']),
      snippet: bodySnippetGen,
      versionTag: gen.string({ minLength: 1, maxLength: 8 }),
    }),
    async ({ annotate, bridgeForm, annotateForm, snippet, versionTag }) => {
      const tree = annotate ? annotateTree : plainTree
      const local = annotate ? localAnnotate : localPlain
      const bridgeLine = bridgeForm === 'bare' ? '\n{{REVIEW_BRIDGE}}\n' : '\n'
      const annotateLine = (annotate && annotateForm === 'bare') ? '{{REVIEW_ANNOTATE}}\n' : ''
      const rawHtml = [
        '<!doctype html>',
        `<html><head><meta name="artifact-version" content="${versionTag}"></head>`,
        `<body><main data-probe="${versionTag}">${snippet}</main>`,
        `${bridgeLine}${annotateLine}</body></html>`,
      ].join('\n')
      writeFileSync(join(tree.reviewDir, 'index.html'), rawHtml, 'utf8')

      // Drive BOTH hosts on the EXACT SAME surface file
      const [localRes, dockRes] = await Promise.all([
        fetch(`${local.base}/index.html`),
        dock.page.fetch(new Request(`http://dsh.local/api/review.page?surface=${encodeURIComponent(tree.surfacePath)}`)),
      ])
      assert.equal(localRes.status, 200)
      assert.equal(dockRes.status, 200)
      assert.match(localRes.headers.get('content-type') || '', /^text\/html/i)
      assert.match(dockRes.headers.get('content-type') || '', /^text\/html/i)

      const [localHtml, dockHtml] = await Promise.all([localRes.text(), dockRes.text()])

      // Zero residual placeholders on both hosts
      assert.equal(localHtml.includes('{{REVIEW_BRIDGE}}'), false, 'local host left residual {{REVIEW_BRIDGE}}')
      assert.equal(dockHtml.includes('{{REVIEW_BRIDGE}}'), false, 'dock host left residual {{REVIEW_BRIDGE}}')
      assert.equal(localHtml.includes('{{REVIEW_ANNOTATE}}'), false, 'local host left residual {{REVIEW_ANNOTATE}}')
      assert.equal(dockHtml.includes('{{REVIEW_ANNOTATE}}'), false, 'dock host left residual {{REVIEW_ANNOTATE}}')

      // Original HTML content & artifact-version preserved identically on both hosts (zero $& corruption)
      const expectedMain = `<main data-probe="${versionTag}">${snippet}</main>`
      assert.equal(localHtml.includes(expectedMain), true, 'local host corrupted HTML body')
      assert.equal(dockHtml.includes(expectedMain), true, 'dock host corrupted HTML body')
      assert.equal(localHtml.includes(`content="${versionTag}"`), true)
      assert.equal(dockHtml.includes(`content="${versionTag}"`), true)

      // Bridge injected on both hosts
      assert.equal(localHtml.includes('<script src="/__review/bridge.js"></script>'), true)
      assert.equal(dockHtml.includes('window.ReviewBridge ='), true)

      // Annotate parity
      if (annotate) {
        assert.equal(localHtml.includes(expectedAnnotateBlock), true, 'local host must inline canonical annotate.js')
        assert.equal(dockHtml.includes(expectedAnnotateBlock), true, 'dock host must inline canonical annotate.js')
        const localBridgeBeforeAnnotate = localHtml.indexOf('/__review/bridge.js') < localHtml.indexOf('window.ReviewAnnotate =')
        const dockBridgeBeforeAnnotate = dockHtml.indexOf('window.ReviewBridge =') < dockHtml.indexOf('window.ReviewAnnotate =')
        assert.equal(
          localBridgeBeforeAnnotate,
          dockBridgeBeforeAnnotate,
          'bridge vs annotate relative ordering must match across both hosts',
        )
        if (!(bridgeForm === 'absent' && annotateForm === 'bare')) {
          assert.equal(localBridgeBeforeAnnotate, true, 'local host must inject bridge before annotate')
          assert.equal(dockBridgeBeforeAnnotate, true, 'dock host must inject bridge before annotate')
        }
      } else {
        assert.equal(localHtml.includes('window.ReviewAnnotate ='), false)
        assert.equal(dockHtml.includes('window.ReviewAnnotate ='), false)
      }
    },
    { runs: 32, name: 'p8-page-injection-parity' },
  )
})

parityTest('P8 (write): randomized opaque and video-craft payloads persist byte-identically with zero envelope leakage', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-write-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const localTree = createSurfaceTree(base, 'local')
  const dockTree = createSurfaceTree(base, 'dock')
  const local = await startLocalHost(t, localTree.surfacePath)
  const dock = mountDockHost(t)

  const uniTextGen = gen.string({
    minLength: 0,
    maxLength: 20,
    alphabet: 'abcXYZ0123-_中文标点，。！$&\'" ',
  })
  const isoTimestampGen = gen.integer(0, 59).map(
    (s) => `2026-12-09T15:30:${String(s).padStart(2, '0')}.000Z`,
  )

  const genericOpaqueGen = gen.record({
    review_id: gen.string({ minLength: 2, maxLength: 10 }),
    overall_feedback: uniTextGen,
    submissionId: gen.string({ minLength: 2, maxLength: 10 }),
    provenance: gen.record({
      submitted_at: isoTimestampGen,
      updated_at: isoTimestampGen,
      note: uniTextGen,
    }),
    items: gen.array(
      gen.record({
        id: gen.string({ minLength: 1, maxLength: 8 }),
        text: uniTextGen,
        score: gen.integer(-10, 100),
        keep: gen.boolean(),
        extra: gen.oneOf([null, '中文', 0, true]),
      }),
      { minLength: 0, maxLength: 4 },
    ),
  })

  // video-craft cut-workbench payload: { words, pauses, restore, fixes, dir }
  const videoCutGen = gen.record({
    words: gen.array(
      gen.record({
        src: gen.oneOf(['seg_01.mp4', 'seg_02.mp4']),
        index: gen.integer(0, 500),
        word: uniTextGen,
      }),
      { minLength: 0, maxLength: 4 },
    ),
    pauses: gen.array(
      gen.record({
        src: gen.oneOf(['seg_01.mp4', 'seg_02.mp4']),
        start: gen.integer(0, 10000),
        end: gen.integer(10001, 20000),
        target: gen.integer(100, 800),
      }),
      { minLength: 0, maxLength: 3 },
    ),
    restore: gen.array(
      gen.record({ src: gen.constant('seg_01.mp4'), index: gen.integer(0, 50) }),
      { minLength: 0, maxLength: 2 },
    ),
    fixes: gen.array(
      gen.record({ src: gen.constant('seg_01.mp4'), index: gen.integer(0, 50), text: uniTextGen }),
      { minLength: 0, maxLength: 2 },
    ),
    dir: gen.oneOf(['edit_01', 'cuts/轮次二']),
  })

  // video-craft visual-review payload: { contract_version, surface, updated_at, records }
  const videoVisualGen = gen.record({
    contract_version: gen.constant('video-craft-review-submissions/1.0.0'),
    surface: gen.constant('video-craft/visual'),
    updated_at: isoTimestampGen,
    records: gen.array(
      gen.record({
        id: gen.string({ minLength: 3, maxLength: 10 }),
        type: gen.oneOf(['general', 'step', 'overall']),
        stepId: gen.oneOf(['beat-01', 'beat-02', null]),
        text: uniTextGen,
        at_ms: gen.integer(0, 120000),
      }),
      { minLength: 0, maxLength: 4 },
    ),
  })

  const payloadGen = gen.choice(genericOpaqueGen, videoCutGen, videoVisualGen)

  let seq = 0
  await forAllAsync(
    gen.record({
      payload: payloadGen,
      withEnvelopeSid: gen.boolean(),
      envelopeSid: gen.string({ minLength: 4, maxLength: 16 }),
    }),
    async ({ payload, withEnvelopeSid, envelopeSid }) => {
      seq += 1
      const snap = structuredClone(payload)
      const sid = withEnvelopeSid ? `batch-${seq}-${envelopeSid}` : undefined

      const localHeaders = {
        'content-type': 'application/json',
        ...(sid ? { 'X-Review-Submission-Id': sid } : {}),
      }
      const dockBody = {
        surface: dockTree.surfacePath,
        sessionId: `p8-write-${seq}`,
        payload,
        ...(sid ? { submissionId: sid } : {}),
      }

      const [localRes, dockRes] = await Promise.all([
        fetch(`${local.base}/__review/write`, {
          method: 'POST',
          headers: localHeaders,
          body: JSON.stringify(payload),
        }),
        dockPostJson(dock.write, dockBody),
      ])

      assert.equal(localRes.status, 200)
      assert.equal(dockRes.status, 200)
      assert.deepEqual(payload, snap, 'neither host may mutate payload object')

      const localBytes = readFileSync(localTree.feedbackPath)
      const dockBytes = readFileSync(dockTree.feedbackPath)
      assert.equal(
        localBytes.equals(dockBytes),
        true,
        `persisted feedback.json must be byte-identical across hosts (local=${localBytes.length}B, dock=${dockBytes.length}B)`,
      )

      const expectedBytes = Buffer.from(`${JSON.stringify(snap, null, 2)}\n`, 'utf8')
      assert.equal(localBytes.equals(expectedBytes), true, 'persisted bytes must match canonical JSON with zero envelope leakage')
      assert.deepEqual(JSON.parse(localBytes.toString('utf8')), snap)
      assert.deepEqual(JSON.parse(dockBytes.toString('utf8')), snap)
    },
    { runs: 45, name: 'p8-write-byte-parity' },
  )
})

parityTest('P8 (draft): randomized drafts persist byte-identically, GET returns deep-equal objects, and symlink/case draft===feedback returns 409 on both hosts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-draft-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const localTree = createSurfaceTree(base, 'local')
  const dockTree = createSurfaceTree(base, 'dock')
  const local = await startLocalHost(t, localTree.surfacePath)
  const dock = mountDockHost(t)

  // Initial GET before any draft file exists -> { draft: null } on both hosts
  const [initLocalRes, initDockRes] = await Promise.all([
    fetch(`${local.base}/__review/draft`),
    dock.draft.fetch(new Request(`http://dsh.local/api/review.draft?surface=${encodeURIComponent(dockTree.surfacePath)}`)),
  ])
  assert.equal(initLocalRes.status, 200)
  assert.equal(initDockRes.status, 200)
  assert.deepEqual((await initLocalRes.json()).draft, null)
  assert.deepEqual((await initDockRes.json()).draft, null)

  const uniTextGen = gen.string({
    minLength: 0,
    maxLength: 20,
    alphabet: 'abcXYZ0123-_中文标点，。！$&\'" ',
  })
  const draftPayloadGen = gen.record({
    contract: gen.oneOf(['artifact-annotations-draft/1', 'custom-draft/1']),
    updated_at: gen.integer(0, 59).map((s) => `2026-12-09T16:00:${String(s).padStart(2, '0')}Z`),
    payload: gen.record({
      base: gen.record({
        version: gen.oneOf(['v1', null]),
        content_fingerprint: gen.string({ minLength: 8, maxLength: 16 }),
      }),
      edits: gen.array(
        gen.record({
          id: gen.string({ minLength: 2, maxLength: 8 }),
          text: uniTextGen,
          resolved: gen.boolean(),
        }),
        { minLength: 0, maxLength: 4 },
      ),
    }),
  })

  await forAllAsync(
    draftPayloadGen,
    async (draftPayload) => {
      const snap = structuredClone(draftPayload)
      const [localWrite, dockWrite] = await Promise.all([
        fetch(`${local.base}/__review/draft`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draftPayload),
        }),
        dockPostJson(dock.draft, { surface: dockTree.surfacePath, payload: draftPayload }),
      ])
      assert.equal(localWrite.status, 200)
      assert.equal(dockWrite.status, 200)

      const localBytes = readFileSync(localTree.draftPath)
      const dockBytes = readFileSync(dockTree.draftPath)
      assert.equal(localBytes.equals(dockBytes), true, 'persisted draft.json must be byte-identical across hosts')

      const [localGet, dockGet] = await Promise.all([
        fetch(`${local.base}/__review/draft`),
        dock.draft.fetch(new Request(`http://dsh.local/api/review.draft?surface=${encodeURIComponent(dockTree.surfacePath)}`)),
      ])
      assert.equal(localGet.status, 200)
      assert.equal(dockGet.status, 200)
      const localObj = await localGet.json()
      const dockObj = await dockGet.json()
      assert.deepEqual(localObj.draft, snap)
      assert.deepEqual(dockObj.draft, snap)
      assert.deepEqual(localObj.draft, dockObj.draft)
    },
    { runs: 35, name: 'p8-draft-byte-parity' },
  )

  // Symlink-aliased draft === feedback planted after startup -> 409 on BOTH hosts
  const aliasLocalTree = createSurfaceTree(base, 'alias-local', {
    surfaceOverrides: { feedback: 'out/shared.json', draft: 'alias/shared.json' },
  })
  const aliasDockTree = createSurfaceTree(base, 'alias-dock', {
    surfaceOverrides: { feedback: 'out/shared.json', draft: 'alias/shared.json' },
  })
  const aliasLocal = await startLocalHost(t, aliasLocalTree.surfacePath)
  for (const tree of [aliasLocalTree, aliasDockTree]) {
    mkdirSync(join(tree.reviewDir, 'out'), { recursive: true })
    symlinkSync(join(tree.reviewDir, 'out'), join(tree.reviewDir, 'alias'))
  }

  const decision = { approved: true, note: 'formal decision' }
  const [fbL, fbD] = await Promise.all([
    fetch(`${aliasLocal.base}/__review/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(decision),
    }),
    dockPostJson(dock.write, { surface: aliasDockTree.surfacePath, sessionId: 'alias-s1', payload: decision }),
  ])
  assert.equal(fbL.status, 200)
  assert.equal(fbD.status, 200)

  const [colL, colD] = await Promise.all([
    fetch(`${aliasLocal.base}/__review/draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draft: 'must-not-overwrite' }),
    }),
    dockPostJson(dock.draft, { surface: aliasDockTree.surfacePath, payload: { draft: 'must-not-overwrite' } }),
  ])
  assert.equal(colL.status, 409, 'local host must return 409 on symlink-aliased draft === feedback')
  assert.equal(colD.status, 409, 'dock host must return 409 on symlink-aliased draft === feedback')
  assert.deepEqual(JSON.parse(readFileSync(aliasLocalTree.feedbackPath, 'utf8')), decision)
  assert.deepEqual(JSON.parse(readFileSync(aliasDockTree.feedbackPath, 'utf8')), decision)

  // Case-variant draft === feedback on case-insensitive platforms (darwin/win32) BEFORE feedback exists:
  // 1) Lexical case variant is rejected upfront by validate-surface (local host refuses startup) and 409 on dock host.
  // 2) Symlink-aliased case variant planted after startup returns 409 at runtime on BOTH hosts.
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const lexCaseLocalTree = createSurfaceTree(base, 'lex-case-local', {
      surfaceOverrides: { feedback: 'out/decision.json', draft: 'out/DECISION.JSON' },
    })
    const lexCaseDockTree = createSurfaceTree(base, 'lex-case-dock', {
      surfaceOverrides: { feedback: 'out/decision.json', draft: 'out/DECISION.JSON' },
    })
    await assert.rejects(
      () => startLocalHost(t, lexCaseLocalTree.surfacePath),
      /draft_same_as_feedback/,
      'local host startup validator must reject lexical case-variant draft === feedback',
    )
    const lexCaseD = await dockPostJson(dock.draft, { surface: lexCaseDockTree.surfacePath, payload: { draft: 'case-collision' } })
    assert.equal(lexCaseD.status, 409, 'dock host must return 409 on lexical case-variant draft === feedback')

    const caseLocalTree = createSurfaceTree(base, 'case-local', {
      surfaceOverrides: { feedback: 'out/decision.json', draft: 'alias/DECISION.JSON' },
    })
    const caseDockTree = createSurfaceTree(base, 'case-dock', {
      surfaceOverrides: { feedback: 'out/decision.json', draft: 'alias/DECISION.JSON' },
    })
    const caseLocal = await startLocalHost(t, caseLocalTree.surfacePath)
    for (const tree of [caseLocalTree, caseDockTree]) {
      mkdirSync(join(tree.reviewDir, 'out'), { recursive: true })
      symlinkSync(join(tree.reviewDir, 'out'), join(tree.reviewDir, 'alias'))
    }
    const [caseL, caseD] = await Promise.all([
      fetch(`${caseLocal.base}/__review/draft`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draft: 'case-collision' }),
      }),
      dockPostJson(dock.draft, { surface: caseDockTree.surfacePath, payload: { draft: 'case-collision' } }),
    ])
    assert.equal(caseL.status, 409, 'local host must return 409 on symlink+case-variant draft === feedback')
    assert.equal(caseD.status, 409, 'dock host must return 409 on symlink+case-variant draft === feedback')
  }
})

parityTest('P8 (wake): template {unit} substitution and full-sentence text override produce identical wake text on both hosts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-wake-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const localTree = createSurfaceTree(base, 'local', {
    surfaceOverrides: { wake: { mode: 'queue', text: '单元 {unit} 已审完，请处理。' } },
  })
  const dockTree = createSurfaceTree(base, 'dock', {
    surfaceOverrides: { wake: { mode: 'queue', text: '单元 {unit} 已审完，请处理。' } },
  })
  const local = await startLocalHost(t, localTree.surfacePath)
  const controller = createRecordingController()
  const dock = mountDockHost(t, { sessionController: controller })

  const readLastWakeRow = (logPath) => {
    const rows = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((row) => row.kind === 'wake')
    return rows.length > 0 ? rows[rows.length - 1] : null
  }

  const unitGen = gen.oneOf([
    'page-01',
    '第 3 页',
    '剪接',
    '整片',
    '',
    'cost $& 100',
    'price $$50',
    'quote $\'tail',
  ])
  const overrideGen = gen.oneOf([
    '整套已定，请进入下一步。',
    '  前后带空格的整句覆盖（{unit}）  ',
    '剪接选择已保存（整份覆盖 selections.json）——附备注：$&',
  ])

  let seq = 0
  await forAllAsync(
    gen.record({
      unit: unitGen,
      useOverride: gen.boolean(),
      overrideText: overrideGen,
      withSubmissionId: gen.boolean(),
      sidSuffix: gen.string({ minLength: 4, maxLength: 10 }),
    }),
    async ({ unit, useOverride, overrideText, withSubmissionId, sidSuffix }) => {
      seq += 1
      const sid = withSubmissionId ? `p8-wake-sid-${seq}-${sidSuffix}` : undefined
      const localBody = {
        unit,
        ...(useOverride ? { text: overrideText } : {}),
        ...(sid ? { submissionId: sid } : {}),
      }
      const dockBody = {
        surface: dockTree.surfacePath,
        sessionId: `p8-wake-${seq}`,
        unit,
        ...(useOverride ? { text: overrideText } : {}),
        ...(sid ? { submissionId: sid } : {}),
      }

      const [localRes, dockRes] = await Promise.all([
        fetch(`${local.base}/__review/wake`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(localBody),
        }),
        dockPostJson(dock.wake, dockBody),
      ])
      assert.equal(localRes.status, 200)
      assert.equal(dockRes.status, 200)
      const dockJson = await dockRes.json()
      const lastPrompt = controller.prompts[controller.prompts.length - 1]
      const deliveredText = lastPrompt.content.map((part) => String(part?.text ?? '')).join('')

      const localRow = readLastWakeRow(localTree.wakeLogPath)
      const dockRow = readLastWakeRow(dockTree.wakeLogPath)
      const localLoggedText = localRow?.text ?? null
      const dockLoggedText = dockRow?.text ?? null

      assert.equal(localLoggedText, dockLoggedText, 'wake-log text must match identically between local and dock hosts')
      assert.equal(localLoggedText, dockJson.text, 'local wake text must match dock API response text')
      assert.equal(localLoggedText, deliveredText, 'local wake text must match dock delivered prompt text')
      assert.equal(
        localRow?.submission_id,
        sid ?? null,
        'local host wake-log must record explicit submission_id or null',
      )
      assert.equal(
        dockRow?.submission_id,
        sid ?? null,
        'dock host wake-log must record explicit submission_id or null matching local host',
      )
      assert.equal(localRow?.submission_id, dockRow?.submission_id)
      // Guard against $& expansion corruption
      if (unit.includes('$&')) {
        assert.equal(localLoggedText.includes('{unit}'), false, 'unit containing $& must not re-insert literal {unit}')
        assert.equal(dockLoggedText.includes('{unit}'), false, 'unit containing $& must not re-insert literal {unit}')
      }
    },
    { runs: 32, name: 'p8-wake-text-parity' },
  )

  // Dock host: when wake omits submissionId after a legacy write, wake-log records the preceding lastSubmission id
  const legacyWriteRes = await dockPostJson(dock.write, {
    surface: dockTree.surfacePath,
    sessionId: 'p8-wake-legacy-inherit',
    payload: { verdict: 'ok' },
  })
  assert.equal(legacyWriteRes.status, 200)
  const legacyWakeRes = await dockPostJson(dock.wake, {
    surface: dockTree.surfacePath,
    sessionId: 'p8-wake-legacy-inherit',
    unit: 'all',
  })
  assert.equal(legacyWakeRes.status, 200)
  const allDockRows = readFileSync(dockTree.wakeLogPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const lastWriteRow = [...allDockRows].reverse().find((r) => r.kind === 'write')
  const lastWakeRow = [...allDockRows].reverse().find((r) => r.kind === 'wake')
  assert.ok(typeof lastWriteRow?.submission_id === 'string' && lastWriteRow.submission_id.length > 0)
  assert.equal(lastWakeRow?.submission_id, lastWriteRow.submission_id)

  // Whitespace-only override text -> 409 on both hosts
  const [blankL, blankD] = await Promise.all([
    fetch(`${local.base}/__review/wake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unit: '', text: '   ' }),
    }),
    dockPostJson(dock.wake, { surface: dockTree.surfacePath, sessionId: 'p8-wake-blank', unit: '', text: '   ' }),
  ])
  assert.equal(blankL.status, 409, 'local host must reject whitespace-only wake text with 409')
  assert.equal(blankD.status, 409, 'dock host must reject whitespace-only wake text with 409')
})

parityTest('P8 (upload): capability gate (403), path traversal & dangling symlink fence (403), >16 MiB cap (413), and byte-identical in-budget writes', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-upload-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const dock = mountDockHost(t)

  // 1) Without asset-upload capability -> 403 on BOTH hosts, nothing written
  const noCapLocalTree = createSurfaceTree(base, 'nocap-local', { surfaceOverrides: { capabilities: ['draft'] } })
  const noCapDockTree = createSurfaceTree(base, 'nocap-dock', { surfaceOverrides: { capabilities: ['draft'] } })
  const noCapLocal = await startLocalHost(t, noCapLocalTree.surfacePath)

  const [noCapL, noCapD] = await Promise.all([
    fetch(`${noCapLocal.base}/__review/upload?rel=shots/blocked.bin`, {
      method: 'POST',
      headers: { 'X-Review-Bridge': '1' },
      body: Buffer.from([1, 2, 3, 4]),
    }),
    dock.upload.fetch(new Request(
      `http://dsh.local/api/review.upload?surface=${encodeURIComponent(noCapDockTree.surfacePath)}&rel=shots/blocked.bin`,
      { method: 'POST', body: new Uint8Array([1, 2, 3, 4]) },
    )),
  ])
  assert.equal(noCapL.status, 403, 'local host must return 403 when asset-upload capability is omitted')
  assert.equal(noCapD.status, 403, 'dock host must return 403 when asset-upload capability is omitted')
  assert.equal(existsSync(join(noCapLocalTree.reviewDir, 'shots', 'blocked.bin')), false)
  assert.equal(existsSync(join(noCapDockTree.reviewDir, 'shots', 'blocked.bin')), false)

  // 2) With asset-upload capability: fence attacks (403), >16 MiB (413), and in-budget byte parity (200)
  const localTree = createSurfaceTree(base, 'cap-local', { surfaceOverrides: { capabilities: ['asset-upload', 'draft'] } })
  const dockTree = createSurfaceTree(base, 'cap-dock', { surfaceOverrides: { capabilities: ['asset-upload', 'draft'] } })
  const local = await startLocalHost(t, localTree.surfacePath)

  for (const tree of [localTree, dockTree]) {
    mkdirSync(join(tree.reviewDir, 'uploads'), { recursive: true })
    symlinkSync(tree.outsideDir, join(tree.reviewDir, 'uploads', 'escape-dir'))
    symlinkSync(join(tree.outsideDir, 'future-outside'), join(tree.reviewDir, 'uploads', 'dangling-dir'))
  }

  // Adversarial upload paths: path traversal, absolute path, symlink dir escape, dangling dir symlink ancestor
  await forAllAsync(
    gen.record({
      kind: gen.oneOf(['traversal', 'deep-traversal', 'absolute', 'escape-dir', 'dangling-dir']),
      tail: gen.relativePath({ minDepth: 1, maxDepth: 3 }),
    }),
    async ({ kind, tail }) => {
      const rel = kind === 'traversal'
        ? `../${tail}`
        : kind === 'deep-traversal'
          ? `../../outside/${tail}`
          : kind === 'absolute'
            ? `/tmp/${tail}`
            : `uploads/${kind}/${tail}`

      const [resL, resD] = await Promise.all([
        fetch(`${local.base}/__review/upload?rel=${encodeURIComponent(rel)}`, {
          method: 'POST',
          headers: { 'X-Review-Bridge': '1' },
          body: Buffer.from([9, 8, 7]),
        }),
        dock.upload.fetch(new Request(
          `http://dsh.local/api/review.upload?surface=${encodeURIComponent(dockTree.surfacePath)}&rel=${encodeURIComponent(rel)}`,
          { method: 'POST', body: new Uint8Array([9, 8, 7]) },
        )),
      ])
      assert.equal(resL.status, 403, `local host must reject upload ${rel} (${kind}) with 403`)
      assert.equal(resD.status, 403, `dock host must reject upload ${rel} (${kind}) with 403`)
      assert.equal(existsSync(join(localTree.outsideDir, 'future-outside')), false)
      assert.equal(existsSync(join(dockTree.outsideDir, 'future-outside')), false)
    },
    { runs: 30, name: 'p8-upload-fence-parity' },
  )

  // >16 MiB payload -> 413 on BOTH hosts, nothing written
  const oversized = Buffer.alloc(16 * 1024 * 1024 + 1, 0x5a)
  const [bigL, bigD] = await Promise.all([
    fetch(`${local.base}/__review/upload?rel=uploads/too-big.bin`, {
      method: 'POST',
      headers: { 'X-Review-Bridge': '1' },
      body: oversized,
    }),
    dock.upload.fetch(new Request(
      `http://dsh.local/api/review.upload?surface=${encodeURIComponent(dockTree.surfacePath)}&rel=uploads/too-big.bin`,
      { method: 'POST', body: oversized },
    )),
  ])
  assert.equal(bigL.status, 413, 'local host must return 413 on >16 MiB upload')
  assert.equal(bigD.status, 413, 'dock host must return 413 on >16 MiB upload')
  assert.equal(existsSync(join(localTree.reviewDir, 'uploads', 'too-big.bin')), false)
  assert.equal(existsSync(join(dockTree.reviewDir, 'uploads', 'too-big.bin')), false)

  // Randomized in-budget binary uploads -> 200 with identical sha256, bytes, and on-disk bytes
  let fileSeq = 0
  await forAllAsync(
    gen.record({
      subdir: gen.oneOf(['uploads', 'uploads/nested', 'assets/shots']),
      ext: gen.oneOf(['.bin', '.png', '.webp']),
      bytes: gen.bytes({ minLength: 1, maxLength: 4096 }),
    }),
    async ({ subdir, ext, bytes }) => {
      fileSeq += 1
      const rel = `${subdir}/item-${fileSeq}${ext}`
      const expectedSha = createHash('sha256').update(bytes).digest('hex')

      const [resL, resD] = await Promise.all([
        fetch(`${local.base}/__review/upload?rel=${encodeURIComponent(rel)}`, {
          method: 'POST',
          headers: { 'X-Review-Bridge': '1' },
          body: bytes,
        }),
        dock.upload.fetch(new Request(
          `http://dsh.local/api/review.upload?surface=${encodeURIComponent(dockTree.surfacePath)}&rel=${encodeURIComponent(rel)}`,
          { method: 'POST', body: bytes },
        )),
      ])
      assert.equal(resL.status, 200)
      assert.equal(resD.status, 200)
      const [jsonL, jsonD] = await Promise.all([resL.json(), resD.json()])
      assert.equal(jsonL.ok, true)
      assert.equal(jsonD.ok, true)
      assert.equal(jsonL.bytes, bytes.length)
      assert.equal(jsonD.bytes, bytes.length)
      assert.equal(jsonL.sha256, expectedSha)
      assert.equal(jsonD.sha256, expectedSha)

      const diskL = readFileSync(join(localTree.reviewDir, rel))
      const diskD = readFileSync(join(dockTree.reviewDir, rel))
      assert.equal(diskL.equals(bytes), true, 'local uploaded bytes must match input verbatim')
      assert.equal(diskD.equals(bytes), true, 'dock uploaded bytes must match input verbatim')
      assert.equal(diskL.equals(diskD), true, 'uploaded files must be byte-identical across hosts')
    },
    { runs: 25, name: 'p8-upload-byte-parity' },
  )
})

parityTest('P8 (command): discovered worker_stdio backend produces identical ok/error receipts and strictly count===1 non-replay on post-write crash across both hosts', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'p8-command-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  // Create one trusted mock worker_stdio Skill backend shared by BOTH hosts.
  // It writes execution logs inside each host's PLANNERS_PROJECT_ROOT/exec.jsonl
  // so both hosts run the exact same backend code against isolated per-host counters.
  const skillRoot = join(base, 'trusted-skills')
  const backendDir = join(skillRoot, 'p8-parity-backend')
  mkdirSync(backendDir, { recursive: true })
  const backendId = 'p8-parity/1'
  writeFileSync(join(backendDir, 'worker.mjs'), `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const execLog = join(process.env.PLANNERS_PROJECT_ROOT, 'exec.jsonl');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const p = req.payload || {};
  const opId = String(p.operation_id || 'anon');
  appendFileSync(execLog, JSON.stringify({ opId, kind: p.kind || 'ok' }) + '\\n', 'utf8');
  if (p.kind === 'post_write_crash') {
    process.exit(42);
  }
  if (p.kind === 'conflict') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      receipt: {
        ok: false,
        code: 'conflict',
        error: 'Revision mismatch',
        current_revision: 'r_next',
        operation_id: opId,
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: {
      ok: true,
      operation_id: opId,
      echo: p.data ?? null,
      route: p.route ?? 'save',
    },
  }) + '\\n');
});
`, 'utf8')
  writeFileSync(join(backendDir, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: backendId,
    runner: 'node',
    entry: 'worker.mjs',
    model_only_routes: ['claim'],
    worker_stdio: true,
  }, null, 2), 'utf8')

  const localTree = createSurfaceTree(base, 'cmd-local', {
    surfaceOverrides: { capabilities: ['command'], command_backend: backendId },
  })
  const dockTree = createSurfaceTree(base, 'cmd-dock', {
    surfaceOverrides: { capabilities: ['command'], command_backend: backendId },
  })

  // Isolate PLANNERS_REVIEW_SKILL_ROOTS for dock in-process discovery and restore on teardown
  const prevSkillRoots = Object.hasOwn(process.env, 'PLANNERS_REVIEW_SKILL_ROOTS')
    ? process.env.PLANNERS_REVIEW_SKILL_ROOTS
    : undefined
  process.env.PLANNERS_REVIEW_SKILL_ROOTS = skillRoot
  const { pathToFileURL } = await import('node:url')
  const coreCmdMod = await import(pathToFileURL(join(CORE_DIR, 'scripts', 'lib', 'review-command.mjs')).href)
  coreCmdMod.invalidateBackendManifestCache()
  t.after(async () => {
    await coreCmdMod.shutdownWorkers({ graceMs: 300 }).catch(() => {})
    if (prevSkillRoots === undefined) delete process.env.PLANNERS_REVIEW_SKILL_ROOTS
    else process.env.PLANNERS_REVIEW_SKILL_ROOTS = prevSkillRoots
    coreCmdMod.invalidateBackendManifestCache()
  })

  const local = await startLocalHost(t, localTree.surfacePath, {
    env: { PLANNERS_REVIEW_SKILL_ROOTS: skillRoot },
  })
  const dock = mountDockHost(t)

  const sendCommandBoth = async (payload) => {
    const [resL, resD] = await Promise.all([
      fetch(`${local.base}/__review/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      dockPostJson(dock.command, { surface: dockTree.surfacePath, payload }),
    ])
    assert.equal(resL.status, 200)
    assert.equal(resD.status, 200)
    return Promise.all([resL.json(), resD.json()])
  }

  const countOps = (projectRoot) => {
    const logPath = join(projectRoot, 'exec.jsonl')
    const map = new Map()
    if (!existsSync(logPath)) return map
    for (const line of readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line)
      map.set(row.opId, (map.get(row.opId) || 0) + 1)
    }
    return map
  }

  // Adversarial pre-spawn rejections must be identical and never invoke worker (count === 0)
  for (const [label, payload, expectedCode] of [
    ['nested author spoof', { route: 'save', operation_id: 'bad_author', nested: [{ author: 'model' }] }, 'browser_author'],
    ['nested override key', { route: 'save', operation_id: 'bad_override', deep: { executable: '/bin/sh' } }, 'command_override'],
    ['model_only route', { route: 'claim', operation_id: 'bad_route' }, 'command_operation'],
  ]) {
    const [recL, recD] = await sendCommandBoth(payload)
    assert.equal(recL.ok, false, `local must reject ${label}`)
    assert.equal(recD.ok, false, `dock must reject ${label}`)
    assert.equal(recL.code, expectedCode)
    assert.equal(recD.code, expectedCode)
    assert.deepEqual(recL, recD, `security rejection receipt must match identically for ${label}`)
    assert.equal(countOps(localTree.projectRoot).get(payload.operation_id) || 0, 0)
    assert.equal(countOps(dockTree.projectRoot).get(payload.operation_id) || 0, 0)
  }

  // Randomized command sequences mixing ok, conflict, and post_write_crash
  let opSeq = 0
  await forAllAsync(
    gen.array(
      gen.record({
        kind: gen.oneOf(['ok', 'ok', 'conflict', 'post_write_crash']),
        text: gen.string({ minLength: 0, maxLength: 14, alphabet: 'abc0123中文-_ ' }),
      }),
      { minLength: 2, maxLength: 5 },
    ),
    async (ops) => {
      for (const { kind, text } of ops) {
        opSeq += 1
        const opId = `p8_op_${opSeq}`
        const payload = {
          route: 'save',
          author: 'human',
          operation_id: opId,
          kind,
          data: { text, seq: opSeq },
        }
        const [recL, recD] = await sendCommandBoth(payload)
        assert.deepEqual(recL, recD, `structured command receipt must match identically for ${kind} (${opId})`)

        const localCount = countOps(localTree.projectRoot).get(opId) || 0
        const dockCount = countOps(dockTree.projectRoot).get(opId) || 0
        assert.equal(localCount, 1, `local host MUST execute ${opId} (${kind}) strictly once (no replay), saw ${localCount}`)
        assert.equal(dockCount, 1, `dock host MUST execute ${opId} (${kind}) strictly once (no replay), saw ${dockCount}`)

        if (kind === 'ok') {
          assert.equal(recL.ok, true)
          assert.deepEqual(recL.echo, { text, seq: opSeq })
        } else if (kind === 'conflict') {
          assert.equal(recL.ok, false)
          assert.equal(recL.code, 'conflict')
          assert.equal(recL.current_revision, 'r_next')
        } else if (kind === 'post_write_crash') {
          assert.equal(recL.ok, false)
          assert.equal(recL.code, 'command_invalid_response')
        }
      }
      // Always verify clean recovery after sequence (including post_write_crash)
      opSeq += 1
      const recOpId = `p8_recover_${opSeq}`
      const [recL, recD] = await sendCommandBoth({
        route: 'state',
        author: 'human',
        operation_id: recOpId,
        kind: 'ok',
        data: { recovered: true },
      })
      assert.equal(recL.ok, true)
      assert.deepEqual(recL, recD)
      assert.equal(countOps(localTree.projectRoot).get(recOpId), 1)
      assert.equal(countOps(dockTree.projectRoot).get(recOpId), 1)
    },
    { runs: 10, name: 'p8-command-worker-non-replay-parity' },
  )
})
