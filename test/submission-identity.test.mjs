/**
 * ADR-0001 + ADR-0002: the Host knows ZERO business payload fields.
 *
 * Submission deduplication uses an optional outer transport envelope
 * `submissionId` (never written into the persisted feedback file); when an
 * older page omits `submissionId`, the Host hashes only the opaque serialized
 * bytes of the write without inspecting any payload keys.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { apply, handleReviewCurrent } from '../lib/index.js'
import { createSurfaceRegistry } from '../lib/surfaces.js'

const here = dirname(fileURLToPath(import.meta.url))
const indexSource = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')

function dedupController() {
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

async function mountDock(t) {
  const root = await mkdtemp(join(tmpdir(), 'review-sub-id-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const reviewDir = join(root, 'review')
  await mkdir(reviewDir, { recursive: true })
  await writeFile(join(reviewDir, 'index.html'), '{{REVIEW_BRIDGE}}\n')
  const surface = join(reviewDir, 'surface.json')
  await writeFile(surface, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'probe/sub-id',
    title: 'Submission identity probe',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'feedback.json',
    wake: { mode: 'queue', text: '第 {unit} 页已定' },
    capabilities: [],
  }))
  const controller = dedupController()
  const routes = []
  const services = {
    sessionController: controller,
    agents: { get: () => undefined },
    tools: { register: () => () => {} },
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
  apply(ctx, {})
  const routeOf = (path) => routes.find((entry) => entry.path === path)
  const post = (path, body) => routeOf(path).fetch(new Request('http://dsh.local' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  return {
    root,
    surface,
    feedback: join(reviewDir, 'feedback.json'),
    controller,
    write: (body) => post('/api/review.write', body),
    wake: (body) => post('/api/review.wake', body),
  }
}

test('ADR-0001: lib/index.js deletes submissionIdentity() and contains zero hardcoded business payload field names', () => {
  assert.doesNotMatch(indexSource, /\bfunction\s+submissionIdentity\b/)
  assert.doesNotMatch(indexSource, /\bprovenance\b/)
  assert.doesNotMatch(indexSource, /\bsubmitted_at\b/)
  assert.doesNotMatch(indexSource, /\bitems\b.*\[\s*\]\.id|\bcopy\.items\b/)
})

test('explicit envelope submissionId deduplicates retries across changing payload timestamps without polluting feedback.json', async (t) => {
  const f = await mountDock(t)
  const firstPayload = {
    verdict: 'revise',
    items: [{ id: 'uid-AAA', text: '简化标题' }],
    provenance: { submitted_at: '2026-12-09T10:00:00.000Z' },
  }
  const retryPayload = {
    verdict: 'revise',
    items: [{ id: 'uid-BBB', text: '简化标题' }],
    provenance: { submitted_at: '2026-12-09T10:00:07.123Z', wake: { requested: true } },
    created_at: '2026-12-09T10:00:07.999Z',
  }

  const w1 = await f.write({ surface: f.surface, sessionId: 's1', payload: firstPayload, submissionId: 'batch-1' })
  assert.equal(w1.status, 200)
  assert.equal(await readFile(f.feedback, 'utf8'), `${JSON.stringify(firstPayload, null, 2)}\n`, 'feedback.json must not contain envelope submissionId')

  const k1 = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'all', submissionId: 'batch-1' })
  assert.equal(k1.status, 200)

  // Retry with same outer submissionId even though payload timestamps/ids changed -> 409 duplicate
  const w2 = await f.write({ surface: f.surface, sessionId: 's1', payload: retryPayload, submissionId: 'batch-1' })
  assert.equal(w2.status, 200)
  assert.equal(await readFile(f.feedback, 'utf8'), `${JSON.stringify(retryPayload, null, 2)}\n`, 'persisted bytes remain verbatim without envelope keys')

  const k2 = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'all', submissionId: 'batch-1' })
  assert.equal(k2.status, 409)
  assert.equal((await k2.json()).state, 'duplicate')

  // Also works when wake omits submissionId and inherits from last write's explicit submissionId
  const k3 = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'all' })
  assert.equal(k3.status, 409)
  assert.equal((await k3.json()).state, 'duplicate')
})

test('a different explicit submissionId wakes again even with identical payload bytes', async (t) => {
  const f = await mountDock(t)
  const payload = { decision: 'revise', note: 'same text' }

  assert.equal((await f.write({ surface: f.surface, sessionId: 's1', payload, submissionId: 'batch-A' })).status, 200)
  assert.equal((await f.wake({ surface: f.surface, sessionId: 's1', unit: 'all', submissionId: 'batch-A' })).status, 200)

  assert.equal((await f.write({ surface: f.surface, sessionId: 's1', payload, submissionId: 'batch-B' })).status, 200)
  const second = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'all', submissionId: 'batch-B' })
  assert.equal(second.status, 200, 'different explicit submissionId must trigger a fresh wake')
})

test('legacy write(payload) without submissionId hashes opaque raw bytes: identical bytes dedup, any byte change re-wakes', async (t) => {
  const f = await mountDock(t)
  const payloadA = {
    items: [{ id: 'uid-1', feedback: 'keep' }],
    provenance: { submitted_at: '2026-12-09T10:00:00.000Z' },
  }
  const payloadIdentical = structuredClone(payloadA)
  const payloadByteDiff = {
    items: [{ id: 'uid-2', feedback: 'keep' }],
    provenance: { submitted_at: '2026-12-09T10:00:05.000Z' },
  }

  // First legacy write + wake -> delivered
  assert.equal((await f.write({ surface: f.surface, sessionId: 's1', payload: payloadA })).status, 200)
  assert.equal((await f.wake({ surface: f.surface, sessionId: 's1', unit: 'p1' })).status, 200)

  // Identical raw bytes -> deduplicated (409)
  assert.equal((await f.write({ surface: f.surface, sessionId: 's1', payload: payloadIdentical })).status, 200)
  const dup = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'p1' })
  assert.equal(dup.status, 409)
  assert.equal((await dup.json()).state, 'duplicate')

  // Any byte change (even only submitted_at / items[].id) -> NOT stripped, so re-wakes (200)
  assert.equal((await f.write({ surface: f.surface, sessionId: 's1', payload: payloadByteDiff })).status, 200)
  const fresh = await f.wake({ surface: f.surface, sessionId: 's1', unit: 'p1' })
  assert.equal(fresh.status, 200, 'without explicit submissionId, Host must not peek/strip payload fields')
})

test('a different session never shares an explicit or byte-based submission identity', async (t) => {
  const f = await mountDock(t)
  const payload = { ok: true }
  assert.equal((await f.write({ surface: f.surface, sessionId: 'session-1', payload, submissionId: 'same-id' })).status, 200)
  assert.equal((await f.wake({ surface: f.surface, sessionId: 'session-1', unit: 'all', submissionId: 'same-id' })).status, 200)

  assert.equal((await f.write({ surface: f.surface, sessionId: 'session-2', payload, submissionId: 'same-id' })).status, 200)
  const otherSession = await f.wake({ surface: f.surface, sessionId: 'session-2', unit: 'all', submissionId: 'same-id' })
  assert.equal(otherSession.status, 200, 'different sessions must never dedup against each other')
})

test('opened surfaces stay isolated by DSH session', async () => {
  const registry = createSurfaceRegistry()
  registry.open({ sessionId: 'video-session', surface: '/tmp/video/review-surface.json' })
  registry.open({ sessionId: 'ppt-session', surface: '/tmp/ppt/review-surface.json' })
  const video = await (await handleReviewCurrent(registry, 'video-session')).json()
  const ppt = await (await handleReviewCurrent(registry, 'ppt-session')).json()
  assert.deepEqual(video.surfaces.map((entry) => entry.surface), ['/tmp/video/review-surface.json'])
  assert.deepEqual(ppt.surfaces.map((entry) => entry.surface), ['/tmp/ppt/review-surface.json'])
})
