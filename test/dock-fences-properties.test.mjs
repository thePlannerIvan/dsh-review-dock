/**
 * P5 Property Tests for `dsh-review-dock`:
 *   1. Full path-fence coverage across write, draft, upload, wake, asset, watch,
 *      and surface.dir containment (including dangling symlinks, symlinked
 *      wake-log.jsonl, case/symlink draft===feedback collisions, and directory/root targets).
 *   2. Opaque business payload preservation + outer envelope `submissionId`
 *      deduplication + fast duplicate wake return (<250ms, zero 1s sleep).
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { optionalBridgeApi, requiredBridgeApi } from '../lib/action-table.js'
import { apply } from '../lib/index.js'
import { forAllAsync, gen } from './support/prop.mjs'

function createDedupController() {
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

async function createFakeCore(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dock-p5-core-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'assets'), { recursive: true })
  await writeFile(
    join(root, 'assets', 'review-bridge.js'),
    [...requiredBridgeApi(), ...optionalBridgeApi()].map((name) => `// ${name}`).join('\n'),
  )
  return root
}

function mountDock({ coreDir, sessionController }) {
  const routes = []
  const tools = []
  const services = {
    sessionController,
    agents: { get: () => undefined },
    tools: { register(def) { tools.push(def); return () => {} } },
  }
  const get = (name) => services[name]
  const bridgeCtx = {
    connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    effect: (fn) => (fn() ?? (() => {})),
    logger: {},
    get,
  }
  const ctx = {
    inject(_names, fn) { fn(bridgeCtx) },
    effect: (fn) => (fn() ?? (() => {})),
    get,
    logger: {},
  }
  apply(ctx, coreDir ? { reviewCoreDir: coreDir } : {})
  const routeOf = (path) => routes.find((entry) => entry.path === path)
  return {
    write: routeOf('/api/review.write'),
    draft: routeOf('/api/review.draft'),
    upload: routeOf('/api/review.upload'),
    wake: routeOf('/api/review.wake'),
    asset: routeOf('/api/review.asset'),
    page: routeOf('/api/review.page'),
    surface: routeOf('/api/review.surface'),
    current: routeOf('/api/review.current'),
    reviewOpen: tools[0],
  }
}

const postJson = (route, body) => route.fetch(new Request(`http://dsh.local${route.path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
}))

test('P5 (fences): randomized fence attacks across write, draft, upload, wake, asset, surface.dir, and watch are deterministically blocked', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'dock-p5-fence-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const coreDir = await createFakeCore(t)

  const projectDir = join(base, 'project')
  const reviewDir = join(projectDir, 'review')
  const outsideDir = join(base, 'outside')
  const existingSub = join(reviewDir, 'existing-sub')
  const realOut = join(reviewDir, 'real-out')
  await mkdir(existingSub, { recursive: true })
  await mkdir(realOut, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(reviewDir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n')
  const secretFile = join(outsideDir, 'secret.txt')
  await writeFile(secretFile, 'ORIGINAL_SECRET\n')

  // Plant adversarial symlinks inside reviewDir
  await symlink(outsideDir, join(reviewDir, 'escape-dir'), 'dir')
  await symlink(join(outsideDir, 'future-outside'), join(reviewDir, 'dangling-out'), 'dir')
  await symlink(join(reviewDir, 'future-inside'), join(reviewDir, 'dangling-in'), 'dir')
  await symlink(join(reviewDir, 'loop-b'), join(reviewDir, 'loop-a'), 'dir')
  await symlink(join(reviewDir, 'loop-a'), join(reviewDir, 'loop-b'), 'dir')
  await symlink(realOut, join(reviewDir, 'alias-out'), 'dir')
  await symlink(secretFile, join(reviewDir, 'escape-file.txt'))

  // Dedicated directory with symlinked wake-log.jsonl
  const poisonedLogDir = join(reviewDir, 'poisoned-log')
  await mkdir(poisonedLogDir, { recursive: true })
  await symlink(secretFile, join(poisonedLogDir, 'wake-log.jsonl'))

  const controller = createDedupController()
  const dock = mountDock({ coreDir, sessionController: controller })

  const surfaceFile = join(reviewDir, 'surface.json')
  const writeSurface = (overrides) => writeFile(surfaceFile, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'p5/fence',
    title: 'P5 Fence',
    project_root: '.',
    dir: '.',
    entry: 'index.html',
    feedback: 'real-out/feedback.json',
    draft: 'real-out/draft.json',
    wake: { mode: 'queue', text: '{unit} ready' },
    capabilities: ['draft', 'asset-upload'],
    ...overrides,
  }))

  const attackPathGen = gen.record({
    kind: gen.oneOf([
      'dangling-out',
      'dangling-in',
      'escape-dir',
      'loop-a',
      'lexical-escape',
      'existing-dir',
      'root-dot',
    ]),
    tail: gen.relativePath({ minDepth: 1, maxDepth: 3 }),
  })

  await forAllAsync(
    attackPathGen,
    async ({ kind, tail }) => {
      const target = kind === 'lexical-escape'
        ? `../../outside/${tail}`
        : kind === 'existing-dir'
          ? 'existing-sub'
          : kind === 'root-dot'
            ? '.'
            : `${kind}/${tail}`

      await writeSurface({ feedback: target, draft: target })

      // 1) write must return 403
      const wRes = await postJson(dock.write, { surface: surfaceFile, sessionId: 's1', payload: { attack: kind } })
      assert.equal(wRes.status, 403, `write must reject ${target} (${kind})`)

      // 2) draft POST must return 403
      const dRes = await postJson(dock.draft, { surface: surfaceFile, payload: { attack: kind } })
      assert.equal(dRes.status, 403, `draft POST must reject ${target} (${kind})`)

      // 3) upload must return 403
      const upUrl = new URL('http://dsh.local/api/review.upload')
      upUrl.searchParams.set('surface', surfaceFile)
      upUrl.searchParams.set('rel', target)
      const upRes = await dock.upload.fetch(new Request(upUrl, { method: 'POST', body: new Uint8Array([1, 2, 3]) }))
      assert.equal(upRes.status, 403, `upload must reject ${target} (${kind})`)

      // 4) asset GET must reject escapes/symlinks with 403 (and directories/missing with 404)
      const assetUrl = new URL('http://dsh.local/api/review.asset')
      assetUrl.searchParams.set('surface', surfaceFile)
      assetUrl.searchParams.set('rel', target)
      const assetRes = await dock.asset.fetch(new Request(assetUrl))
      const expectedAssetStatuses = (kind === 'existing-dir' || kind === 'root-dot') ? [403, 404] : [403]
      assert.ok(
        expectedAssetStatuses.includes(assetRes.status),
        `asset must reject ${target} (${kind}), got ${assetRes.status}`,
      )

      // 5) wake when feedback lives under an escaping/dangling path must return 403
      if (kind !== 'existing-dir' && kind !== 'root-dot') {
        const wakeRes = await postJson(dock.wake, { surface: surfaceFile, sessionId: 's1', unit: 'u1' })
        assert.equal(wakeRes.status, 403, `wake must reject wake-log under ${target} (${kind})`)
      }

      // External directory must remain untouched
      assert.equal(await readFile(secretFile, 'utf8'), 'ORIGINAL_SECRET\n')
      assert.equal(existsSync(join(outsideDir, 'future-outside')), false)
    },
    { runs: 45, name: 'dock-p5-route-fences' },
  )

  // Symlinked wake-log.jsonl + case/symlink draft===feedback + escaping surface.dir + escaping watch
  const filenameGen = gen.string({ minLength: 3, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' })
  await forAllAsync(
    gen.record({
      stem: filenameGen,
      badDir: gen.oneOf(['..', 'escape-dir', 'dangling-out', 'loop-a']),
      badWatch: gen.oneOf(['escape-file.txt', 'escape-dir/secret.txt', 'dangling-out/x.json', '../../outside/secret.txt']),
    }),
    async ({ stem, badDir, badWatch }) => {
      // A) Symlinked wake-log.jsonl blocks both write and wake
      await writeSurface({ feedback: `poisoned-log/${stem}.json` })
      assert.equal((await postJson(dock.write, { surface: surfaceFile, sessionId: 's1', payload: { stem } })).status, 403)
      assert.equal((await postJson(dock.wake, { surface: surfaceFile, sessionId: 's1', unit: stem })).status, 403)
      assert.equal(await readFile(secretFile, 'utf8'), 'ORIGINAL_SECRET\n')

      // B) draft === feedback via symlinked directory alias -> 409
      await writeSurface({
        feedback: `real-out/${stem}.json`,
        draft: `alias-out/${stem}.json`,
      })
      assert.equal((await postJson(dock.draft, { surface: surfaceFile, payload: { steal: true } })).status, 409)

      // C) draft === feedback via case variant on darwin/win32 -> 409
      if (process.platform === 'darwin' || process.platform === 'win32') {
        await writeSurface({
          feedback: `real-out/${stem}.json`,
          draft: `real-out/${stem.toUpperCase()}.JSON`,
        })
        assert.equal((await postJson(dock.draft, { surface: surfaceFile, payload: { steal: true } })).status, 409)
      }

      // D) Escaping surface.dir -> 403 across routes & refused by review_open
      await writeSurface({ dir: badDir, entry: 'index.html' })
      assert.equal((await dock.surface.fetch(new Request(`http://dsh.local/api/review.surface?surface=${encodeURIComponent(surfaceFile)}`))).status, 403)
      assert.equal((await dock.page.fetch(new Request(`http://dsh.local/api/review.page?surface=${encodeURIComponent(surfaceFile)}`))).status, 403)
      assert.equal((await dock.reviewOpen.execute({ surface: surfaceFile }, { agent: { session: { id: 's1' } } })).ok, false)

      // E) Escaping watch warned & ignored at review_open, and post-open TOCTOU symlink ignored by watchToken
      const toctouName = `toctou-${stem}.json`
      const toctouPath = join(reviewDir, toctouName)
      await writeSurface({ watch: [badWatch, toctouName] })
      const opened = await dock.reviewOpen.execute({ surface: surfaceFile }, { agent: { session: { id: `watch-${stem}` } } })
      assert.equal(opened.ok, true)
      assert.deepEqual(opened.watching, [toctouName])
      assert.ok(opened.warnings.some((w) => w.includes(badWatch)))

      const poll = async () => (await dock.current.fetch(new Request(`http://dsh.local/api/review.current?sessionId=${encodeURIComponent(`watch-${stem}`)}`))).json()
      const before = await poll()
      await symlink(secretFile, toctouPath)
      await writeFile(secretFile, `MUTATED_SECRET_${stem}\n`)
      const after = await poll()
      await writeFile(secretFile, 'ORIGINAL_SECRET\n')
      assert.equal(after.changedSeq, before.changedSeq, 'post-open escaping watch symlink must never bump changedSeq')
      await unlink(toctouPath)
    },
    { runs: 25, name: 'dock-p5-alias-dir-watch-fences' },
  )
})

test('P5 (envelope & opacity): arbitrary business payloads persist byte-identically, outer submissionId dedups fast (<250ms), and legacy writes hash opaque bytes', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'dock-p5-payload-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const reviewDir = join(base, 'review')
  await mkdir(reviewDir, { recursive: true })
  await writeFile(join(reviewDir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n')
  const surfaceFile = join(reviewDir, 'surface.json')
  const feedbackFile = join(reviewDir, 'feedback.json')
  await writeFile(surfaceFile, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'p5/payload',
    title: 'P5 Payload',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'feedback.json',
    wake: { mode: 'queue', text: '{unit} ready' },
    capabilities: [],
  }))

  const controller = createDedupController()
  const dock = mountDock({ sessionController: controller })

  const keyGen = gen.oneOf(['verdict', 'note', 'score', 'created_at', 'submitted_at', 'submissionId', 'submission_id', '中文键'])
  const scalarGen = gen.choice(
    gen.string({ minLength: 0, maxLength: 16, alphabet: 'abcXYZ0123-_中文 ' }),
    gen.integer(-1000, 1000),
    gen.boolean(),
    gen.constant(null),
  )
  const itemGen = gen.record({
    id: gen.string({ minLength: 2, maxLength: 8 }),
    text: scalarGen,
    tags: gen.array(gen.string({ minLength: 1, maxLength: 6 }), { minLength: 0, maxLength: 3 }),
  })
  const payloadGen = gen.record({
    extraKey: keyGen,
    extraVal: scalarGen,
    items: gen.array(itemGen, { minLength: 1, maxLength: 3 }),
    provenance: gen.record({
      submitted_at: gen.string({ minLength: 6, maxLength: 16 }),
      transport: gen.oneOf(['dsh', 'local']),
    }),
    nested: gen.record({
      flag: gen.boolean(),
      submissionId: gen.string({ minLength: 2, maxLength: 10 }),
    }),
  }).map(({ extraKey, extraVal, items, provenance, nested }) => ({
    [extraKey]: extraVal,
    items,
    provenance,
    nested,
  }))

  let seq = 0
  await forAllAsync(
    gen.tuple(payloadGen, payloadGen, gen.string({ minLength: 4, maxLength: 12 })),
    async ([payload1, payload2, rawBatchId]) => {
      seq += 1
      const sessionId = `sess-${seq}`
      const batchA = `${rawBatchId}-A-${seq}`
      const batchB = `${rawBatchId}-B-${seq}`
      const snap1 = structuredClone(payload1)
      const snap2 = structuredClone(payload2)

      // 1) Explicit outer submissionId: first write + wake delivers
      const w1 = await postJson(dock.write, { surface: surfaceFile, sessionId, payload: payload1, submissionId: batchA })
      assert.equal(w1.status, 200)
      assert.deepEqual(payload1, snap1, 'payload object must not be mutated')
      assert.equal(
        await readFile(feedbackFile, 'utf8'),
        `${JSON.stringify(snap1, null, 2)}\n`,
        'persisted feedback must be byte-identical with zero envelope pollution',
      )
      const k1 = await postJson(dock.wake, { surface: surfaceFile, sessionId, unit: 'all', submissionId: batchA })
      assert.equal(k1.status, 200)

      // 2) Retry with SAME explicit submissionId and COMPLETELY DIFFERENT arbitrary payload -> 409 duplicate in <250ms
      const w2 = await postJson(dock.write, { surface: surfaceFile, sessionId, payload: payload2, submissionId: batchA })
      assert.equal(w2.status, 200)
      assert.equal(
        await readFile(feedbackFile, 'utf8'),
        `${JSON.stringify(snap2, null, 2)}\n`,
        'retry persistence must still be byte-identical without envelope keys',
      )
      const t0 = Date.now()
      const k2 = await postJson(dock.wake, { surface: surfaceFile, sessionId, unit: 'all', submissionId: batchA })
      const dupElapsed = Date.now() - t0
      assert.equal(k2.status, 409, 'same explicit submissionId must deduplicate even across changed payloads')
      assert.equal((await k2.json()).state, 'duplicate')
      assert.ok(dupElapsed < 250, `duplicate wake must not sleep 1s (took ${dupElapsed}ms)`)

      // 3) New explicit submissionId with identical payload bytes -> wakes again (200)
      const w3 = await postJson(dock.write, { surface: surfaceFile, sessionId, payload: payload2, submissionId: batchB })
      assert.equal(w3.status, 200)
      const k3 = await postJson(dock.wake, { surface: surfaceFile, sessionId, unit: 'all', submissionId: batchB })
      assert.equal(k3.status, 200, 'new explicit submissionId must wake again')

      // 4) Legacy write(payload) without submissionId: same bytes -> fast 409 duplicate; mutated timestamp -> 200
      const legacySession = `legacy-${seq}`
      assert.equal((await postJson(dock.write, { surface: surfaceFile, sessionId: legacySession, payload: snap1 })).status, 200)
      assert.equal((await postJson(dock.wake, { surface: surfaceFile, sessionId: legacySession, unit: 'u1' })).status, 200)

      assert.equal((await postJson(dock.write, { surface: surfaceFile, sessionId: legacySession, payload: snap1 })).status, 200)
      const lt0 = Date.now()
      const lkDup = await postJson(dock.wake, { surface: surfaceFile, sessionId: legacySession, unit: 'u1' })
      const lDupElapsed = Date.now() - lt0
      assert.equal(lkDup.status, 409, 'legacy identical bytes must dedup')
      assert.ok(lDupElapsed < 250, `legacy duplicate wake must not sleep 1s (took ${lDupElapsed}ms)`)

      const mutatedTimestamp = structuredClone(snap1)
      mutatedTimestamp.provenance.submitted_at = `${mutatedTimestamp.provenance.submitted_at}-mutated`
      assert.equal((await postJson(dock.write, { surface: surfaceFile, sessionId: legacySession, payload: mutatedTimestamp })).status, 200)
      const lkFresh = await postJson(dock.wake, { surface: surfaceFile, sessionId: legacySession, unit: 'u1' })
      assert.equal(lkFresh.status, 200, 'legacy write without submissionId must hash raw bytes without stripping provenance.submitted_at')
    },
    { runs: 30, name: 'dock-p5-envelope-opacity' },
  )
})
