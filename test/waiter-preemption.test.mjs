import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { requiredBridgeApi, optionalBridgeApi } from '../lib/action-table.js'
import { fakeCordis } from './support/fake-cordis.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const CORE = process.env.DSH_REVIEW_CORE_DIR || resolve(here, '../../../02-skills-library/00-system/planners-review-core')
const REVIEW_HOST = join(CORE, 'scripts', 'review-host.mjs')
const BRIDGE = join(CORE, 'assets', 'review-bridge.js')
const hasCore = existsSync(REVIEW_HOST) && existsSync(BRIDGE)
const coreTest = (name, fn) => test(name, { skip: !hasCore && 'requires planners-review-core' }, fn)

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function makeSurfaceFixture(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'review')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><p>hi</p>')
  const surface = join(dir, 'review-surface.json')
  await writeFile(surface, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'probe/preempt',
    title: 'Preempt probe',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'feedback.json',
    wake: { mode: 'steer', text: '{unit}' },
  }))
  return { root, dir, surface, waiterFile: join(dir, 'review_waiter.json') }
}

coreTest('review_open preempts active local wait so background listener exits as superseded', async (t) => {
  const fx = await makeSurfaceFixture(t, 'dock-preempt-live-')
  const waitChild = spawn(
    process.execPath,
    [REVIEW_HOST, 'wait', fx.surface, '--session', 'local-1', '--ttl', '4000', '--fallback', '100', '--timeout', '8000'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  waitChild.stdout.on('data', (chunk) => { stdout += String(chunk) })
  waitChild.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const waitDone = new Promise((done) => {
    waitChild.on('exit', (code) => {
      let json = null
      try { json = stdout.trim() ? JSON.parse(stdout) : null } catch { /* raw verified on failure */ }
      done({ code, stdout, stderr, json })
    })
  })
  t.after(() => {
    if (waitChild.exitCode === null && waitChild.signalCode === null) {
      try { waitChild.kill('SIGKILL') } catch { /* ignore */ }
    }
  })

  const deadline = Date.now() + 4000
  while (!existsSync(fx.waiterFile) && Date.now() < deadline) await sleep(30)
  assert.equal(existsSync(fx.waiterFile), true, 'waiter lease must become active before review_open')

  const plugin = fakeCordis({ tools: true })
  apply(plugin.ctx, { reviewCoreDir: CORE })
  const openTool = plugin.tools.find((tool) => tool.name === 'review_open')
  const receipt = await openTool.execute({ surface: fx.surface }, { agent: { session: { id: 'conv-dsh-1' } } })
  assert.equal(receipt.ok, true)

  const waitRes = await waitDone
  assert.equal(waitRes.code, 0, waitRes.stderr + waitRes.stdout)
  assert.equal(waitRes.json?.event, 'superseded')
  assert.match(String(waitRes.json?.taken_by || ''), /^dsh/)
})

coreTest('review_open does not create review_waiter.json on an untouched surface', async (t) => {
  const fx = await makeSurfaceFixture(t, 'dock-preempt-noop-')
  const plugin = fakeCordis({ tools: true })
  apply(plugin.ctx, { reviewCoreDir: CORE })
  const openTool = plugin.tools.find((tool) => tool.name === 'review_open')
  const receipt = await openTool.execute({ surface: fx.surface }, { agent: { session: { id: 'conv-dsh-2' } } })
  assert.equal(receipt.ok, true)
  assert.equal(existsSync(fx.waiterFile), false, 'must keep zero-write no-op when no waiter exists')
})

test('review_open degrades gracefully when core lacks preemptWaiter export', async (t) => {
  const oldCore = await mkdtemp(join(tmpdir(), 'dock-old-core-'))
  t.after(() => rm(oldCore, { recursive: true, force: true }))
  await mkdir(join(oldCore, 'assets'), { recursive: true })
  await mkdir(join(oldCore, 'scripts'), { recursive: true })
  await writeFile(
    join(oldCore, 'assets', 'review-bridge.js'),
    [...requiredBridgeApi(), ...optionalBridgeApi()].map((n) => `// ${n}`).join('\n'),
  )
  await writeFile(join(oldCore, 'scripts', 'review-host.mjs'), 'export const CONTRACT_VERSION = "review-surface/2.0.0";\n')

  const fx = await makeSurfaceFixture(t, 'dock-preempt-oldcore-')
  const warnings = []
  const plugin = fakeCordis({ tools: true })
  plugin.ctx.logger = { warn: (msg) => warnings.push(String(msg)) }
  apply(plugin.ctx, { reviewCoreDir: oldCore })
  const openTool = plugin.tools.find((tool) => tool.name === 'review_open')
  const receipt = await openTool.execute({ surface: fx.surface }, { agent: { session: { id: 'conv-dsh-3' } } })
  assert.equal(receipt.ok, true)
  assert.equal(warnings.length, 0)
})
